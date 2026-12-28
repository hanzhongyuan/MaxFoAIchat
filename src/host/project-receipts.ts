import type { Decision } from '../cloud/control/effects.ts'
import type { Input, ProjectReceiptView } from '../shared/api.ts'
import { digest, string } from './config.ts'
import { UserError } from './http.ts'
import type { Rooms } from './rooms.ts'

type Detail = ProjectReceiptView & { effectId: string }
const originalFields = [
  'conversationId', 'decisionId', 'operationId', 'attemptId', 'recipientId', 'endpointId',
  'inputVersion', 'contentHash', 'releaseRevision', 'releasedAt',
] as const
const conflict = '原操作或回执与当前记录不一致，请停止确认，重新核对原服务记录。'
const forbidden = '仅本群群主本人可在已认可的设备核对外部操作回执。'
const unknown = '尚未核实原操作的回执，请重新查看待核对清单，切勿重发。'

function review(row: ProjectReceiptView): ProjectReceiptView {
  if (!row || !Number.isSafeInteger(row.releasedAt) || row.releasedAt < 0 ||
      !/^[a-f0-9]{64}$/.test(row.contentHash) || !/^[a-f0-9]{64}$/.test(row.releaseRevision) ||
      originalFields.some(key => key !== 'releasedAt' &&
        (typeof row[key] !== 'string' || !row[key] || row[key].length > 160 ||
          /[\p{Cc}\p{Cf}\p{Cs}]/u.test(row[key])))) throw new UserError(conflict)
  // Never forward other fields, even if a newer authority returns extra data.
  const { conversationId, decisionId, operationId, attemptId, recipientId, endpointId,
    inputVersion, contentHash, releaseRevision, releasedAt } = row
  return { conversationId, decisionId, operationId, attemptId, recipientId, endpointId,
    inputVersion, contentHash, releaseRevision, releasedAt }
}

/** Deliberately no scheduling, model, tool or outbound port. A trusted owner
 * can reconcile a lost receipt even after handover, suspension or closure. */
export async function projectReceipt(rooms: Rooms, action: string, input: Input, live: () => boolean) {
  const { client, accountId } = rooms
  const store = client.store
  const { deviceId, identityVersion } = client.session
  const room = rooms.room(input.conversationId)
  const projectId = room.id
  const root = room.parentId ?? projectId
  const authorized = (group: typeof room) => group.ownerId === accountId && !group.asAgentId &&
    group.memberIds.includes(accountId) && !group.staleMemberIds?.length &&
    (group.kind === 'project' ? group.id === root : group.kind === 'task' && group.parentId === root)
  const check = () => {
    const session = client.session
    const current = rooms.room(projectId)
    if (!live() || client.store !== store || !session.trusted || session.locked ||
        session.accountId !== accountId || session.deviceId !== deviceId || session.identityVersion !== identityVersion ||
        current.membershipId !== room.membershipId || !authorized(current) || !authorized(rooms.room(root))) {
      throw new UserError(forbidden)
    }
  }
  check()
  const list = action === 'projectReceipt.list'
  const allowed = list ? ['conversationId'] : [...originalFields, 'confirmed', 'result', 'keyClosed', 'evidence']
  if ((!list && action !== 'projectReceipt.confirm') ||
      Object.keys(input).some(key => key !== 'requestId' && !allowed.includes(key))) throw new UserError(conflict)
  try {
    if (list) {
      const rows = await client.call<ProjectReceiptView[]>('control.receiptDetails', { projectId })
      check()
      if (!Array.isArray(rows)) throw new UserError(unknown)
      const scope = new Set(rooms.state.conversations.filter(authorized).map(group => group.id))
      return rows.map(review).map(row => {
        if (!scope.has(row.conversationId)) throw new UserError(conflict)
        return row
      }).sort((a, b) => a.releasedAt - b.releasedAt)
    }
    const { result, evidence } = input
    if (input.confirmed !== true || (result !== 'completed' && result !== 'rejected')) {
      throw new UserError('请群主本人核对原操作的结果并明确确认。')
    }
    if (result === 'rejected' && input.keyClosed !== true) {
      throw new UserError('须确认原服务已拒绝并关闭该操作号，否则请保留待核对状态。')
    }
    if (typeof evidence !== 'string' || evidence.length > 2000 || /[\0\p{Cs}]/u.test(evidence) ||
        !/[^\s\p{C}]/u.test(evidence)) throw new UserError('请填写原服务的核对证据或回单编号，最多 2000 字。')
    const evidenceHash = digest(evidence.trim())
    const decisionId = string(input.decisionId, 160)
    const detail = await client.call<Detail>('control.receiptDetails', { projectId, decisionId })
    check()
    const original = review(detail)
    if (original.conversationId !== projectId || typeof detail.effectId !== 'string' || !detail.effectId ||
        originalFields.some(key => input[key] !== original[key])) throw new UserError(conflict)
    const { conversationId: _, ...release } = original
    const saved = await client.call<Decision & { maySend: false }>('control.receipt', {
      projectId, ...release, effectId: detail.effectId, result, evidenceHash,
      verifiedByUser: true, confirmed: true, ...(result === 'rejected' && { keyClosed: true }),
    })
    check()
    const receipt = saved?.receipt
    if (saved?.status !== 'RELEASED_TO_SEND' || saved.maySend !== false || saved.decisionId !== decisionId ||
        saved.operationId !== original.operationId || saved.attemptId !== original.attemptId ||
        saved.effectId !== detail.effectId || saved.releasedAt !== original.releasedAt ||
        receipt?.source !== 'owner' || receipt.by?.accountId !== accountId || receipt.result !== result ||
        receipt.evidenceHash !== evidenceHash || receipt.recipientId !== original.recipientId ||
        receipt.endpointId !== original.endpointId || receipt.contentHash !== original.contentHash) throw new UserError(conflict)
    return { decisionId, result }
  } catch (error) {
    if (error instanceof UserError) throw error
    const code = error instanceof Error ? error.message : ''
    if (/^(CONTROL_FORBIDDEN|AUTH_DEVICE_FORBIDDEN|AUTH_DEVICE_REVOKED)$/.test(code)) throw new UserError(forbidden)
    if (code.startsWith('CONTROL_')) throw new UserError(conflict)
    throw new UserError(unknown)
  }
}
