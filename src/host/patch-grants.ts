import { posix } from 'node:path'
import { digest, safePath, type Candidate, type Workspace } from '../app/workspace/index.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Input } from '../shared/api.ts'
import type { PatchGrant } from '../shared/patches.ts'
import { id, string } from './config.ts'
import { UserError } from './http.ts'

export interface PatchContext {
  ws: Workspace
  owner: string
  directory: string
  bucket: string
}

// This reference belongs only to the local patch workflow. Never adopt a grant
// issued by task delivery, another workspace client or a transferred project.
interface LocalGrant extends Omit<PatchGrant, 'available'> {
  workspace: string
  bindingId: string
  directoryIdentity: string
}

export function patchGrant(store: Store, context: PatchContext): PatchGrant | null {
  const { ws, owner, bucket } = context
  const ref = store.get<LocalGrant>(bucket + '.grant', 'active')
  if (!ref) return null
  const { id, directory, type, operation } = ref
  const live = ws.grants(owner, context.directory).find(grant => grant.id === id)
  const available = !!live?.available && live.requireGrantId === true && live.operation === 'replace' &&
    live.type === type && live.directory === directory && live.directoryIdentity === ref.directoryIdentity &&
    live.bindingId === ref.bindingId && ref.workspace === digest(context.directory)
  return { id, directory, type, operation, available }
}

export function preauthorizePatch(store: Store, context: PatchContext, input: Input): PatchGrant {
  const { ws, owner, bucket } = context
  const request = 'issued.' + id(input.requestId)
  if (input.workspace !== context.directory) throw new UserError('工作区已变化，请重新核对替换目录')
  const directory = safePath(string(input.directory, 1024))
  const type = input.type
  if (input.confirmed !== true || input.operation !== 'replace' || (type !== 'md' && type !== 'txt')) {
    throw new UserError('请群主明确确认仅替换指定子目录的 .md 或 .txt 原件')
  }
  const key = bucket + '.grant'
  return store.transaction(() => {
    const prior = store.get<string>(key, request)
    const current = patchGrant(store, context)
    if (prior) {
      // A delayed retry must never recreate a revoked grant.
      if (current?.id === prior && current.directory === directory && current.type === type) return current
      throw new UserError('原授权请求已处理，请重新核对')
    }
    if (current) throw new UserError('请先撤销本群原有的文本替换授权')
    ws.bind(context.directory, owner)
    const { id, bindingId, directoryIdentity } = ws.preauthorize({
      directory, type, operation: 'replace', requireGrantId: true,
    }, owner)
    store.set<LocalGrant>(key, 'active', { id, directory, type, operation: 'replace',
      bindingId, directoryIdentity, workspace: digest(context.directory) })
    store.set(key, request, id)
    return patchGrant(store, context)!
  })
}

/** Revocation also works while paused or disconnected from the original disk. */
export function revokePatch(store: Store, context: PatchContext, input: Input) {
  const request = 'revoked.' + id(input.requestId)
  const grantId = id(input.grantId)
  const key = context.bucket + '.grant'
  return store.transaction(() => {
    const prior = store.get<string>(key, request)
    const active = store.get<LocalGrant>(key, 'active')
    if (!active && prior === grantId) return null
    if (prior || active?.id !== grantId) throw new UserError('文本替换授权已变化，请重新核对')
    context.ws.revoke(grantId, context.owner)
    store.delete(key, 'active')
    store.set(key, request, grantId)
    return null
  })
}

export function coversPatch(store: Store, context: PatchContext, candidate: Candidate, grantId: string) {
  const grant = patchGrant(store, context)
  return grant?.available === true && grant.id === grantId && candidate.operation === 'replace' &&
    grant.directory === posix.dirname(candidate.path) && grant.type === candidate.type &&
    grant.type === posix.extname(candidate.path).slice(1).toLowerCase()
}
