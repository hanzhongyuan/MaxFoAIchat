import type { Store } from '../../kernel/store/index.ts'
import type { Input, ProjectView } from '../../shared/api.ts'
import { Workspace } from '../workspace/index.ts'
import { check, hash, taskKey, text, type AutomationOptions } from './contracts.ts'

// Neither the directory nor its approval is part of the transferable task state.
const grants = 'app.automation.localDeliveryGrants'
interface LocalGrant { id: string, workspace: string }
type DeliveryGrantView = NonNullable<ProjectView['deliveryGrant']>

export function deliveryGrant(store: Store, options: AutomationOptions, channel: string): DeliveryGrantView | undefined {
  const ownerId = options.accountId
  const ref = store.get<LocalGrant>(grants, taskKey(ownerId, channel))
  if (!ref) return
  const ws = new Workspace(store, { ownerId, projectId: channel })
  const grant = ws.grants(ownerId, options.workspace).find(g => g.id === ref.id)
  if (!grant || !grant.requireGrantId || grant.operation !== 'create' ||
    (grant.type !== 'md' && grant.type !== 'txt')) return
  const available = grant.available && ref.workspace === hash(options.workspace)
  const { id, directory, type, operation } = grant
  return { id, directory, type, operation, available }
}

/** The owner explicitly names an existing, relative directory on the current device. */
export function preauthorizeDelivery(store: Store, options: AutomationOptions, channel: string, input: Input) {
  const fields = ['conversationId', 'requestId', 'workspace', 'directory', 'type', 'operation', 'confirmed']
  check(input.conversationId === channel && input.confirmed === true &&
    Object.keys(input).every(key => fields.includes(key)), '请群主明确确认本群的交付目录和操作范围')
  text(input.requestId, '请求编号')
  check(input.workspace === options.workspace, '工作区已变化，请重新核对交付目录')
  const directory = text(input.directory, '工作区相对目录', 1024)
  const type = input.type
  check((type === 'md' || type === 'txt') && input.operation === 'create', '仅可授权新建 .md 或 .txt 文件')
  const ownerId = options.accountId
  store.transaction(() => {
    check(!deliveryGrant(store, options, channel), '请先撤销本群原有的目录授权')
    const ws = new Workspace(store, { ownerId, projectId: channel })
    ws.bind(options.workspace, ownerId)
    const grant = ws.preauthorize({ directory, type, operation: 'create', requireGrantId: true }, ownerId)
    store.set<LocalGrant>(grants, taskKey(ownerId, channel), { id: grant.id, workspace: hash(options.workspace) })
  })
}

/** Revocation must work even when the original disk is disconnected. */
export function revokeDelivery(store: Store, options: AutomationOptions, channel: string, input: Input) {
  const fields = ['conversationId', 'requestId', 'deliveryGrantId']
  check(input.conversationId === channel && Object.keys(input).every(key => fields.includes(key)),
    '请核对本群的目录授权')
  text(input.requestId, '请求编号')
  const id = text(input.deliveryGrantId, '目录授权编号')
  const ownerId = options.accountId
  const key = taskKey(ownerId, channel)
  store.transaction(() => {
    check(store.get<LocalGrant>(grants, key)?.id === id, '目录授权已变化，请重新核对')
    new Workspace(store, { ownerId, projectId: channel }).revoke(id, ownerId)
    store.delete(grants, key)
  })
}
