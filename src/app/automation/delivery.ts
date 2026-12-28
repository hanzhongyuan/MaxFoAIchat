import type { Store } from '../../kernel/store/index.ts'
import type { Input } from '../../shared/api.ts'
import { ProjectService, type ProjectTask } from '../projects/index.ts'
import { Workspace, safePath, type Delivery } from '../workspace/index.ts'
import { check, hash, requireVersion, text, type AutomationOptions, type Detail, type Version } from './contracts.ts'
import { deliveryGrant } from './delivery-grant.ts'
import { docs } from './transfer.ts'

/** Only expose the relative path and operation bound to the accepted task.
 * A completed write awaiting an application receipt is never a create to abandon. */
export function pendingCreate(ws: Workspace, channel: string, task: ProjectTask, doc: Version,
  pending: NonNullable<Detail['pending']>) {
  const intent = ws.pending().find(row => row.candidateId === pending.candidateId)
  if (!intent || intent.phase !== 'installing' || intent.requestId !== pending.requestId ||
    !intent.object || task.deliveryReceipt || task.accepted?.version !== doc.version) return
  const candidate = ws.candidate(intent.candidateId)
  if (candidate.id !== pending.candidateId || candidate.projectId !== channel || candidate.taskId !== task.id ||
    candidate.version !== doc.digest || candidate.operation !== 'create' || candidate.baseline !== null ||
    candidate.deliveryId || candidate.supersededBy) return
  return { operationId: intent.id, path: candidate.path }
}

/** Reconcile may read an existing decision after a crash between ledgers.
 * Only an explicit, versioned owner command may make a new decision. */
export function checkAbandonment(ws: Workspace, owner: string, channel: string, task: ProjectTask, doc: Version,
  pending: NonNullable<Detail['pending']>, confirmation?: Input) {
  let decision = ws.abandonedRequest(pending.requestId, owner)
  if (confirmation) {
    const fields = ['conversationId', 'taskId', 'version', 'requestId', 'operationId', 'evidence', 'confirmed']
    check(confirmation.confirmed === true && confirmation.version === doc.version &&
      Object.keys(confirmation).every(k => fields.includes(k)), '请明确确认放弃本次新建文件交付，并核对候选版本')
    const operationId = text(confirmation.operationId, '原操作号')
    const evidence = text(confirmation.evidence, '核对依据', 1000)
    const expected = decision ?? pendingCreate(ws, channel, task, doc, pending)
    check(expected && operationId === expected.operationId, '原新建文件交付操作已变化，请重新核对')
    decision = ws.abandonCreate(pending.candidateId, operationId, owner, evidence)
  }
  if (!decision && !confirmation) return false
  check(decision && decision.candidateId === pending.candidateId && decision.requestId === pending.requestId &&
    decision.actorId === owner && decision.projectId === channel && decision.taskId === task.id &&
    decision.version === doc.digest && decision.observedTarget === 'absent' &&
    decision.outcome === 'unknown', '放弃记录与待核对交付不匹配')
  return true
}

/** A manual command can never resume a grant-backed write by repeating its request id. */
export function deliveryFingerprint(input: Input, deliveryGrantId?: string) {
  return hash(deliveryGrantId === undefined ? ['project.deliver', input] : ['project.deliver', input, deliveryGrantId])
}

/** A non-owner review is portable evidence, never a directory permission.
 * Resolve the fixed role and exact accepted bytes from this group's records. */
function reviewedByManager(store: Store, owner: string, channel: string, task: ProjectTask, doc: Version) {
  const projects = new ProjectService(store)
  let group
  try { group = projects.getGroup(channel) } catch { return false }
  const saved = group.tasks.find(t => t.id === task.id)
  const version = saved?.submission && store.get<Version>(docs, saved.submission.result)
  return group.ownerId === owner && group.status === 'active' && task.accepted?.reviewerId === group.adminId &&
    saved?.status === 'accepted' && !saved.blockers.length && !saved.deliveryReceipt &&
    saved.accepted?.reviewerId === group.adminId && saved.accepted.evidence === task.accepted.evidence &&
    saved.accepted.version === doc.version && saved.submission?.result === task.submission?.result &&
    version?.version === doc.version && version.digest === doc.digest && version.text === doc.text
}

/** Only the internal transition from acceptance can name a grant. A manual
 * approval applies to the exact bytes and destination of this one new file. */
export function deliver(
  store: Store, options: AutomationOptions, channel: string, task: ProjectTask, doc: Version,
  detail: Detail, input: Input, save: (detail: Detail) => void, deliveryGrantId?: string,
) {
  const requestId = text(input.requestId, '请求编号')
  const fingerprint = deliveryFingerprint(input, deliveryGrantId)
  check(detail.pending === undefined || (detail.pending.requestId === requestId &&
    detail.pending.fingerprint === fingerprint), '已有交付待核对，请按原请求查询')
  check(!task.deliveryReceipt, '该版本已交付，修改请创建修订')
  check(doc.version === requireVersion(task, input) && task.accepted?.version === doc.version,
    '请先验收当前候选版本')
  check(input.deliveryGrantId === undefined, '手动交付不能使用目录授权')
  check(input.backup === undefined || typeof input.backup === 'boolean', '请明确是否备份')
  const owner = options.accountId
  const { reviewerId, evidence } = task.accepted
  check(reviewerId === owner || reviewedByManager(store, owner, channel, task, doc), '请核对本群的验收人及候选版本')
  const ws = new Workspace(store, { ownerId: owner, projectId: channel })
  check(!ws.abandonedRequest(requestId, owner), '原交付已放弃，写入结果未知，请使用新请求')
  const filename = '报告-' + hash([channel, task.id, doc.version]).slice(0, 12)
  let path: string
  if (deliveryGrantId !== undefined) {
    const fields = ['conversationId', 'requestId', 'taskId', 'version']
    check(input.conversationId === channel && input.taskId === task.id && input.version === doc.version &&
      Object.keys(input).every(key => fields.includes(key)), '自动交付仅允许按已确认的目录规则新建文件')
    check(task.status === 'accepted' && !task.blockers.length &&
      !detail.pending && !detail.successor && !ws.deliveries().some(d => d.taskId === task.id && d.version === doc.digest),
      '请先核对原验收和交付记录')
    const grant = deliveryGrant(store, options, channel)
    check(grant?.available && grant.id === deliveryGrantId, '交付目录或授权已变化，请核对后手动交付')
    path = safePath((grant.directory === '.' ? '' : grant.directory + '/') + filename + '.' + grant.type)
  } else {
    path = safePath(input.filename === undefined ? filename + '.md' : text(input.filename, '交付文件名', 1024))
  }
  ws.bind(options.workspace, owner)
  check(/\.(?:md|txt)$/i.test(path), '文本成果支持 .md 或 .txt 文件')
  // An imported delivery reference is not proof the files exist on this machine.
  // The application lineage is preserved even when the workspace is new.
  const prior = detail.history.at(-1)
  const local = prior && ws.deliveries().some(d => d.id === prior.receipt)
  const candidate = ws.propose({
    requestId, taskId: task.id, authorId: owner, path, content: doc.text,
    expectedVersion: null,
    ...(local && { revisionOf: prior.receipt, reason: '原交付修订，保留旧版' }),
  })
  check(candidate.version === doc.digest && candidate.operation === 'create' && candidate.baseline === null,
    '已验收内容与交付候选不一致')
  if (!detail.pending) {
    store.transaction(() => {
      // The manager can attest only to this exact candidate. Proposal,
      // approval and installation retain the owner's separate authority.
      const review = reviewerId === owner ? ws : new Workspace(store, {
        ownerId: owner, projectId: channel,
        authorize: r => r.action === 'accept' && r.actorId === reviewerId && r.candidateId === candidate.id &&
          r.taskId === task.id && r.operation === 'create' && r.version === doc.digest && r.path === path,
      })
      review.accept(candidate.id, reviewerId, evidence)
      if (deliveryGrantId === undefined) ws.approve(candidate.id, owner)
      detail.pending = { requestId, fingerprint, candidateId: candidate.id }
      save(detail)
    })
  } else check(candidate.acceptance?.actorId === reviewerId && candidate.acceptance.evidence === evidence,
    '原验收人或依据已变化')
  // The workspace journals the write independently. Replaying a pending
  // operation reconciles the original witness rather than rewriting the bytes.
  try {
    const delivery = ws.commit(candidate.id, owner, { requestId, grantId: deliveryGrantId,
      backup: deliveryGrantId === undefined && input.backup === true })
    check(delivery.version === doc.digest && delivery.path === path && delivery.taskId === task.id &&
      delivery.acceptedBy === reviewerId && delivery.evidence === evidence && delivery.approvedBy === owner &&
      delivery.candidateId === candidate.id && delivery.operation === 'create' &&
      (deliveryGrantId === undefined || delivery.grantId === deliveryGrantId && delivery.backup === 'local'),
      '交付回执不匹配，请核对原记录')
    return delivery
  } catch (error) {
    if (!ws.candidate(candidate.id).deliveryId && !ws.pending().some(x => x.candidateId === candidate.id) &&
      !ws.abandonedRequest(requestId, owner)) {
      delete detail.pending
      save(detail)
    }
    throw error
  }
}

/** A restart may lose the UI request identifier after the actual write. A
 * receipt check may complete the journal, but must never initiate a write. */
export function reconcile(
  store: Store, options: AutomationOptions, channel: string, task: ProjectTask, doc: Version,
  detail: Detail, save: (detail: Detail) => void,
) {
  check(detail.pending, '当前没有待核对的交付')
  const owner = options.accountId
  const ws = new Workspace(store, { ownerId: owner, projectId: channel })
  const candidate = ws.candidate(detail.pending.candidateId)
  check(candidate.version === doc.digest && candidate.taskId === task.id && task.accepted &&
    candidate.acceptance?.actorId === task.accepted.reviewerId && candidate.acceptance.evidence === task.accepted.evidence,
  '原交付候选或验收依据不匹配')
  try {
    const result = ws.reconcile(candidate.id, owner)
    check(result.candidateId === candidate.id && result.version === doc.digest && result.approvedBy === owner &&
      result.acceptedBy === task.accepted.reviewerId && result.evidence === task.accepted.evidence &&
      result.taskId === task.id && result.path === candidate.path, '原交付回执不匹配')
    return result
  } catch (error) {
    if (!ws.candidate(candidate.id).deliveryId && !ws.pending().some(x => x.candidateId === candidate.id) &&
      !ws.abandonedRequest(detail.pending.requestId, owner)) {
      delete detail.pending
      save(detail)
      throw new Error('原交付未开始写入，请重新确认交付')
    }
    throw error
  }
}

export async function backUp(store: Store, options: AutomationOptions, d: Delivery) {
  const ws = new Workspace(store, { ownerId: options.accountId, projectId: d.projectId })
  if (d.backup === 'verified' || d.backup === 'local') return d.backup
  if (options.backupPort) {
    return (await ws.backup(d.id, options.accountId, options.backupPort)).backup
  }
  if (options.backup) {
    await options.backup({ conversationId: d.projectId, taskId: d.taskId,
      version: d.version, filename: d.path, bytes: ws.history(d.id), deliveryId: d.id })
    return 'unverified'
  }
  return 'queued'
}

export function backupLabel(state: string) {
  switch (state) {
    case 'verified': return '备份已核验'
    case 'retry': return '本地已交付，备份需重试'
    case 'local': return '仅本地'
    case 'unverified': return '已上传，备份待核验'
    default: return '等待上传备份'
  }
}
