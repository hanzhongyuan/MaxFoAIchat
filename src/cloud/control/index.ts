import type { Store } from '../../kernel/store/index.ts'
import { findAccount, type Session } from '../auth/index.ts'
import { rebuildManager } from '../chat/manager.ts'
import { projectGrants } from '../chat/project-grants.ts'
import { lease, pause } from './lease.ts'
import { checkGrant, issue, revoke } from './permissions.ts'
import { recovery, removeTemporary } from './recovery.ts'
import { effect, projectClosed, projectReceipts } from './effects.ts'
import { fileTextPurpose } from './file-copy.ts'
import { fileTextOptions, grantFileText, readFileText, requestFileText, reviewFileText, submitFileText } from './file-text.ts'
import { needsControlSignature, verifyControl } from './signature.ts'
export { controlPayload, needsControlSignature } from './signature.ts'
import {
  blocked, bucket, context, id, key, owner, record, reject, revision, status, sum, writer,
  type Context, type Input,
} from './state.ts'

export type { Domain, RecoveryHead, Pause, Subject } from './state.ts'
export type { Grant, Right } from './permissions.ts'
export type { Manifest } from './recovery.ts'
export type ControlStatus = ReturnType<typeof status>

/** Request receipts store no reusable capabilities. A replay reads the current
 * state instead of reviving the previous lease or an obsolete approval. */
function once(ctx: Context, action: string, fn: () => unknown, projectState = false) {
  const { store, input, self } = ctx
  const row = key(self.accountId, self.identityVersion, self.deviceId, id(input.requestId))
  const table = bucket(ctx, 'requests')
  const receipt = store.get<{ fingerprint: string, result?: unknown }>(table, row)
  const fingerprint = sum([action, input])
  if (receipt) {
    if (receipt.fingerprint !== fingerprint) reject('REQUEST_CONFLICT')
    return projectState ? status(ctx) : receipt.result
  }
  const result = fn()
  store.set(table, row, { fingerprint, result: projectState ? undefined : result })
  return projectState ? status(ctx) : result
}

function dispatch(ctx: Context, action: string, session: Session) {
  switch (action) {
    case 'control.rebuildManager':
      owner(ctx)
      return once(ctx, action, () => rebuildManager(ctx, session), true)
    case 'control.projectGrants': return projectGrants(ctx, session, false)
    case 'control.revokeProjectGrants': return projectGrants(ctx, session, true)
    case 'control.status':
      return status(ctx)
    case 'control.check': {
      writer(ctx)
      revision(ctx)
      if (projectClosed(ctx) && ctx.input.closing !== true) reject('PROJECT_CLOSED')
      const view = status(ctx)
      if (view.restricted) reject('BLOCKED')
      if (ctx.domain.parentId && (!('parentRevision' in view) ||
        ctx.input.expectedParentRevision !== view.parentRevision)) reject('REVISION_STALE')
      return view
    }
    case 'control.acquire': case 'control.renew': case 'control.revokeLease':
    case 'control.setBackup': case 'control.cancelTransfer': case 'control.handoff':
    case 'control.confirmRecovery':
      owner(ctx)
      return once(ctx, action, () => lease(ctx, action), true)
    case 'control.pause': case 'control.withdrawPause': case 'control.acceptPause':
    case 'control.ackPause': case 'control.resume':
      return once(ctx, action, () => pause(ctx, action), true)
    case 'control.fileTextOptions': return fileTextOptions(ctx)
    case 'control.fileTextRead': return readFileText(ctx)
    case 'control.fileTextReview': return reviewFileText(ctx)
    case 'control.fileTextRequest': return once(ctx, action, () => requestFileText(ctx))
    case 'control.fileTextSubmit': return once(ctx, action, () => submitFileText(ctx))
    case 'control.grant':
      return once(ctx, action, () => {
        if (blocked(ctx)) reject('BLOCKED')
        if (ctx.input.purpose === fileTextPurpose) return grantFileText(ctx)
        return issue(ctx)
      })
    case 'control.revokeGrant':
      return once(ctx, action, () => revoke(ctx))
    case 'control.checkGrant':
      return checkGrant(ctx)
    case 'control.append': case 'control.stage': case 'control.commit': case 'control.sync':
    case 'control.chunk': case 'control.deletions':
      return recovery(ctx, action)
    case 'control.removeTemporary':
      return once(ctx, action, () => removeTemporary(ctx, session))
    case 'control.tombstone':
      return once(ctx, action, () => recovery(ctx, action))
    case 'control.receiptDetails': case 'control.pendingCount':
      return projectReceipts(ctx, action, session)
    case 'control.approve': case 'control.cancelApproval': case 'control.prepare':
    case 'control.release': case 'control.abort': case 'control.receipt':
    case 'control.decision': case 'control.pending':
      return effect(ctx, action)
    default: reject('UNKNOWN_ACTION')
  }
}

/** Session must come from server-side authentication, never the request body. */
export function handleControl(
  store: Store, action: string, input: Input, session: Session,
  notify?: (accountIds: string[]) => void, clock: () => number = Date.now,
): unknown {
  const { value, changes } = store.transaction(() => {
    const ctx = context(store, record(input), session, clock())
    if (needsControlSignature(action)) {
      const account = findAccount(store, { accountId: ctx.self.accountId }) ?? reject('FORBIDDEN')
      verifyControl(action, input, ctx.self, account.identityPublicKey)
    }
    return { value: dispatch(ctx, action, session), changes: [...ctx.notice] }
  })
  if (changes.length) {
    try { notify?.(changes) } catch { /* The control record is already durable. */ }
  }
  return value
}
