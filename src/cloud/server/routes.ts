import type { Store } from '../../kernel/store/index.ts'
import { authenticate, handleAuth, type AuthOptions } from '../auth/index.ts'
import { handleChat, identityAudience } from '../chat/index.ts'
import { handleFiles } from '../files/index.ts'
import { ChangeFeed, isRecord, parseRequest, validToken, type Cloud, type Notify } from './protocol.ts'

export interface CloudOptions {
  auth?: AuthOptions
  files?: Parameters<typeof handleFiles>[4]
  /** For isolated fixtures only. Never set this in the server CLI. */
  allowTestMessages?: boolean
}

/** The caller owns the database. No network or global user state is required. */
export function createCloud(store: Store, options: CloudOptions = {}): Cloud {
  const feed = new ChangeFeed()
  const sessionFor = (token?: string) => {
    if (!validToken(token)) throw new Error('CLOUD_UNAUTHORIZED')
    return authenticate(store, token, options.auth)
  }
  return {
    subscribe: feed.subscribe,
    authenticate: async token => sessionFor(token),
    async call(action, input, token) {
      parseRequest({action, input})
      if (action.startsWith('auth.')) {
        const affectsDevices = ['auth.trustDevice', 'auth.revokeDevice', 'auth.changePassword',
          'auth.logout', 'auth.unlockHistory', 'auth.rebuildIdentity', 'auth.bindEmail'].includes(action)
        const source = affectsDevices ? sessionFor(token) : undefined
        const result = await handleAuth(store, action, input, token, options.auth)
        // Reset is intentionally unauthenticated. Only the reset transaction
        // knows which account's sessions must be rechecked, never the caller.
        if (action === 'auth.resetByEmail') {
          if (!isRecord(result) || result.ok !== true || typeof result.accountId !== 'string') {
            throw new Error('CLOUD_FAILURE')
          }
          feed.publish([result.accountId])
          return {ok: true}
        }
        if (source) {
          const audience = action === 'auth.rebuildIdentity'
            ? identityAudience(store, source.accountId) : [source.accountId]
          feed.publish(audience)
        }
        return result
      }
      // A feedback receipt has no audience or read path. Load this optional
      // handler only on submission and check the live session after the import.
      if (action === 'feedback.submit') {
        const { submitFeedback } = await import('./feedback.ts')
        return submitFeedback(store, sessionFor(token), input, options.auth?.now)
      }
      // Load optional control features before validating the current session,
      // so that a revocation during the import is immediately observed.
      const control = action.startsWith('control.') ? await import('../control/index.ts') : undefined
      const session = sessionFor(token)
      const changes: string[] = []
      const notify: Notify = ids => { changes.push(...ids) }
      let result: unknown
      if (action.startsWith('chat.')) {
        if (!session.publicKey && options.allowTestMessages !== true &&
          ['chat.send', 'chat.forward', 'chat.archiveHistory', 'chat.claimPartner'].includes(action)) {
          throw new Error('CHAT_IDENTITY_REQUIRED')
        }
        result = await handleChat(store, action, input, session, notify, options.auth?.now)
      } else if (control) {
        if (!session.trusted) throw new Error('AUTH_DEVICE_FORBIDDEN')
        if (!session.publicKey && options.allowTestMessages !== true && control.needsControlSignature(action)) {
          throw new Error('CONTROL_SIGNATURE_INVALID')
        }
        result = await control.handleControl(store, action, input, session, notify, options.auth?.now)
      } else if (action.startsWith('files.')) {
        if (!session.trusted) throw new Error('AUTH_DEVICE_FORBIDDEN')
        result = await handleFiles(store, action, input, session, options.files)
      } else {
        throw new Error('CLOUD_UNKNOWN_ACTION')
      }
      // These three actions share the message append path in chat/messages.ts.
      const message = action === 'chat.send' || action === 'chat.forward' || action === 'chat.archiveHistory'
      feed.publish(changes, message ? 'message' : undefined)
      return result
    },
  }
}
