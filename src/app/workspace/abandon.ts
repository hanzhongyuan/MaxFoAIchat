import { lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { assertName, capture, descriptor, locate, sameFile } from './paths.ts'
import { required, type Records } from './records.ts'
import { ensure, WorkspaceError, type AbandonedCreate, type Binding, type Candidate,
  type WriteIntent } from './types.ts'

/** A live publisher may be paused just before linkSync. A timeout cannot revoke that call. */
export function ensureStopped(intent: WriteIntent) {
  if (intent.publisherPid === undefined) return
  try {
    // Signal zero only checks process existence. An inaccessible or reused pid fails closed.
    process.kill(intent.publisherPid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
  }
  throw new WorkspaceError('pending', '原写入进程可能仍在运行，请等待该操作结束')
}

function observe(r: Records, c: Candidate, intent: WriteIntent) {
  const binding = r.root(c.bindingId)
  const dest = locate(binding, c.path)
  ensure(dest.parentIdentity === c.parentIdentity, 'baseline', '目标目录已更换')
  ensure(!lstatSync(dest.full, { throwIfNoEntry: false }), 'conflict', '目标位置已被占用，请先核对写入结果')
  const name = '.maxfo-' + intent.id + '.tmp'
  ensure(assertName(dest.parent, name), 'pending', '缺少原操作的暂存文件，无法核对')
  const temp = join(dest.parent, name)
  const stage = descriptor(capture(temp, r.limit))
  ensure(stage && stage.object === intent.object && stage.version === c.version && stage.bytes === c.bytes &&
    (!intent.staged || sameFile(stage, intent.staged)), 'pending', '暂存文件与原操作不符，请保留现场')
  ensure(!lstatSync(dest.full, { throwIfNoEntry: false }), 'conflict', '目标位置已被占用，请先核对写入结果')
  return { binding, temp, stage }
}

/** Explicitly close one ambiguous create. Never called by commit, batch replay or reconcile. */
export function abandonCreate(r: Records, id: string, operationId: string, actorId: string,
  evidence: string): AbandonedCreate {
  r.outsideTransaction()
  const c = r.candidate(id)
  const intent = r.get<WriteIntent>('intent', id)
  const authorize = () => r.guard({ actorId, action: 'abandon', operationId, operation: c.operation,
    candidateId: id, taskId: c.taskId, path: c.path, version: c.version }, true)
  authorize()
  required(operationId)
  required(evidence)
  const prior = r.get<AbandonedCreate>('abandoned-create', operationId)
  if (prior) {
    ensure(prior.candidateId === id && prior.actorId === actorId && prior.evidence === evidence,
      'request', '原操作已有不同的核对记录')
    return prior
  }
  ensure(c.id === id && c.operation === 'create' && c.baseline === null && !c.deliveryId && !c.supersededBy &&
    intent?.candidateId === id && intent.id === operationId && /^[0-9a-f-]{36}$/.test(intent.id) &&
    intent.phase === 'installing' && intent.object, 'pending', '请核对新建文件的未决操作号')
  ensureStopped(intent)
  const at = r.now()
  authorize()
  const { binding, stage } = observe(r, c, intent)
  const result: AbandonedCreate = {
    operationId, candidateId: id, projectId: c.projectId, taskId: c.taskId, path: c.path, version: c.version,
    bindingId: c.bindingId, parentIdentity: c.parentIdentity, object: stage.object, backup: intent.backup,
    ...(intent.requestId && { requestId: intent.requestId }), ...(intent.grantId && { grantId: intent.grantId }),
    actorId, evidence, at, observedTarget: 'absent', outcome: 'unknown',
  }
  r.store.transaction(() => {
    r.assertCurrent(c, intent)
    ensure(JSON.stringify(r.get<Binding>('settings', 'root')) === JSON.stringify(binding),
      'binding', '工作区绑定已变化')
    ensure(!r.get('delivery', operationId) && !r.get('abandoned-create', operationId),
      'pending', '原操作已有处理记录')
    if (intent.requestId) {
      ensure(r.get('commit-request', intent.requestId) === id && !r.get('abandoned-request', intent.requestId),
        'request', '原交付请求已变化')
      r.set('abandoned-request', intent.requestId, operationId)
    }
    r.set('abandoned-create', operationId, result)
    delete c.acceptance
    delete c.approval
    r.set('candidate', id, c)
    r.remove('intent', id)
  })
  // A rollback must leave the witness intact. Recheck ownership after committing, including
  // directories and content, and leave the file alone if anything changed in the meantime.
  try {
    const after = observe(r, c, intent)
    if (sameFile(stage, after.stage)) unlinkSync(after.temp)
  } catch { /* The recorded decision stands even if the verified staging file cannot be removed. */ }
  return result
}
