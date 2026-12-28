import type { Task, TaskScheduler, Wait } from '../../harness/tasks/index.ts'
import type { Input } from '../../shared/api.ts'
import { check, hash, type Detail, type Requirement, type WaitView } from './contracts.ts'

export type Kind = Requirement['kind']
const step = 'project.execute'
export const waitNames: Record<Kind, string> = { manual: '人工恢复', material: '材料', approval: '批准' }

export function waitBasis(scope: string, basis: string | undefined) {
  return basis === undefined ? undefined : hash([scope, basis])
}

/** The scheduler checkpoint stays fixed. The UI also identifies the exact
 * memory version, including two edits made before either view was confirmed. */
export function confirmationId(detail: Detail) {
  const { waitBasis, initialWaitBasis, pauseId } = detail
  return pauseId && waitBasis !== initialWaitBasis ? hash([pauseId, waitBasis]) : pauseId
}

/** Reading a frozen device's view must never alter its acknowledged handoff.
 * Persist the same revisions only within the next authorized command. */
export function previewWaits(detail: Detail, scope: string, basis: string | undefined, workChanged = false) {
  if (!detail.waits) return detail
  const current = waitBasis(scope, basis)
  // A corrected input can arrive after a memory change was shown but before
  // any response persisted that change. The preview must also become stale.
  const advances = Number(workChanged) + Number(current !== detail.waitBasis)
  return !advances ? detail : {
    ...detail, waitBasis: current,
    waits: detail.waits.map(({ kind, revision }) => ({ kind, revision: revision + advances })),
  }
}

export function requestedWaits(value: unknown): Kind[] {
  if (value === undefined) return []
  check(Array.isArray(value) && value.length <= 2 &&
    value.every(kind => kind === 'material' || kind === 'approval'), '请选择等待材料或批准')
  return [...new Set<Kind>(value)]
}

function condition(pauseId: string, { kind, revision }: Requirement) {
  return { id: kind, step, operationId: pauseId, revision }
}

function matches(wait: Wait, pauseId: string, expected: Requirement) {
  return wait.operationId === pauseId && wait.step === step &&
    wait.id === expected.kind && wait.revision === expected.revision
}

/** Register each requirement in the existing task scope. A fresh request for
 * an already satisfied cause starts a new revision of that cause alone. */
export function hold(scheduler: TaskScheduler, owner: string, taskId: string, detail: Detail, kinds: Kind[]) {
  const { pauseId, waits } = detail
  check(pauseId, '暂停记录不完整')
  const current = scheduler.get(taskId, owner)
  const required = waits ?? []
  for (const kind of new Set<Kind>(waits ? kinds : ['manual', ...kinds])) {
    const prior = required.find(row => row.kind === kind)
    if (prior && current.waits.some(wait => matches(wait, pauseId, prior))) continue
    const next = { kind, revision: (prior?.revision ?? 0) + 1 }
    scheduler.pause(taskId, owner, condition(pauseId, next), pauseId)
    if (prior) prior.revision = next.revision
    else required.push(next)
  }
  // A pre-existing simple pause has a single bare checkpoint. Install the
  // scoped manual wait before removing that older fence in the same commit.
  if (!waits && current.waits.some(w => w.id === pauseId)) {
    scheduler.resume(taskId, owner, { id: pauseId, revision: 1 })
  }
  detail.waits = required
}

function proof(task: Task, requestId: string, pauseId: string, { kind, revision }: Requirement) {
  return hash(['project.satisfy', {
    conversationId: task.scopeId, taskId: task.id, requestId, pauseId, kind, revision,
  }])
}

/** Two deliveries of the last confirmation may use different transport ids.
 * Only the exact checkpoint just released qualifies for a read-only replay. */
export function alreadyReleased(task: Task, input: Input) {
  const { pauseId } = input
  if (typeof pauseId !== 'string' || !task.checkpoint) return false
  const released = task.released.find(wait => wait.step === step && wait.operationId === task.checkpoint &&
    wait.id === input.kind && wait.revision === input.revision)
  if (!released) return false
  const row = { kind: released.id as Kind, revision: released.revision }
  return task.conditions.some(f => matches(f.wait, released.operationId!, row) &&
    f.proof === proof(task, f.id, pauseId, row))
}

/** A revision of the underlying work supersedes even outstanding requests.
 * Old confirmations remain part of the audit history under their old revision. */
export function reviseWaits(scheduler: TaskScheduler, owner: string, taskId: string, detail: Detail) {
  const { pauseId, waits } = detail
  check(pauseId && waits, '暂停记录不完整')
  for (const row of waits) {
    scheduler.pause(taskId, owner, condition(pauseId, row), pauseId)
  }
}

/** Original assignments, not displayed labels or array positions, identify
 * the evidence. A second command acknowledging the same revision is a no-op. */
export function satisfy(scheduler: TaskScheduler, owner: string, taskId: string, detail: Detail,
  input: Input, requestId: string, fingerprint: string) {
  const { pauseId, waits } = detail
  const expectedId = confirmationId(detail)
  check(pauseId && expectedId && input.pauseId === expectedId && waits, '暂停记录已变化，请重新核对版本')
  const expected = waits.find(row => row.kind === input.kind)
  check(expected && expected.revision === input.revision, '等待条件或版本已变化，请重新核对')
  const task = scheduler.get(taskId, owner)
  check(fingerprint === proof(task, requestId, expectedId, expected), '请只提交本次暂停条件和版本')
  const wait = condition(pauseId, expected)
  if (!task.waits.some(w => matches(w, pauseId, expected))) {
    check(task.released.some(w => matches(w, pauseId, expected)), '暂停记录不完整')
    return { duplicate: true, pending: true, kind: expected.kind }
  }
  const result = scheduler.recordCondition(taskId, owner, {
    id: requestId, proof: fingerprint, wait,
    revision: task.revision, assignmentRev: task.assignmentRev, inputRevision: task.inputRevision,
  })
  check(result.released.some(w => matches(w, pauseId, expected)), '本次确认未通过授权检查')
  return { duplicate: false, pending: result.waits.length > 0, kind: expected.kind }
}

export function waitView(task: Task, detail: Detail): WaitView[] {
  const { pauseId, waits } = detail
  check(pauseId && waits, '暂停记录不完整')
  return waits.map(row => ({ kind: row.kind, revision: row.revision,
    satisfied: task.released.some(w => matches(w, pauseId, row)) }))
}

/** A paused transfer must agree across the application, scheduler and command
 * receipts. Consumed evidence travels as history, never as a new permission. */
export function verifyPause(task: Task, detail: Detail, owner: string, receipt: (id: string) => string | undefined) {
  const { pauseId, waits } = detail
  check(pauseId && task.status === 'PAUSED' && task.checkpoint === pauseId, '暂停条件已变化')
  if (waits === undefined) {
    const [guard] = task.waits
    check(task.waits.length === 1 && guard.id === pauseId && guard.revision === 1 &&
      !guard.operationId && !guard.step, '暂停条件已变化')
    return
  }
  check(!detail.goalHold && Array.isArray(waits) && waits.length >= 2 && waits.length <= 3 &&
    new Set(waits.map(w => w.kind)).size === waits.length && waits.some(w => w.kind === 'manual') &&
    waits.every(w => Object.hasOwn(waitNames, w.kind) && Number.isSafeInteger(w.revision) && w.revision > 0),
  '暂停条件清单不完整')
  const rows = waitView(task, detail)
  check(task.waits.length > 0 && task.waits.length === rows.filter(row => !row.satisfied).length, '暂停条件数量不符')
  check(task.released.filter(w => w.operationId === pauseId).every(w =>
    w.step === step && rows.some(row => row.kind === w.id && row.revision >= w.revision)),
  '暂停条件与已确认的修订不符')
  for (const row of rows) {
    if (!row.satisfied) {
      check(task.waits.some(w => matches(w, pauseId, row)), '缺少未完成的暂停条件')
      continue
    }
    const evidence = task.conditions.find(f => matches(f.wait, pauseId, row))
    check(evidence && evidence.actorId === owner && evidence.revision === task.revision &&
      evidence.inputRevision === task.inputRevision && evidence.assignmentRev === task.assignmentRev &&
      receipt(evidence.id) === evidence.proof && evidence.proof === proof(task, evidence.id, confirmationId(detail)!, row),
    '暂停确认与命令回执不符')
  }
}
