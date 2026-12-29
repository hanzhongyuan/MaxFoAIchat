import type { Task, TaskScheduler } from '../../harness/tasks/index.ts'
import { orderReadyTasks } from '../../harness/tasks/order.ts'
import { inOrder } from '../../harness/parts/order.ts'
import type { Store } from '../../kernel/store/index.ts'
import type { ProjectGroup } from '../projects/index.ts'
import { check, taskKey, type Detail } from './contracts.ts'
import { details, receipts, type Stored } from './transfer.ts'
import { verifyPause } from './waits.ts'

export interface SchedulerComponent {
  implementation: 'scan' | 'priority'
  generation: number
}

// Local activation is deliberately absent from the project handoff packet.
export const schedulers = 'app.automation.schedulers'

export function readScheduler(store: Store, id: string): SchedulerComponent {
  const row = store.get<SchedulerComponent>(schedulers, id)
  if (row === undefined) return { implementation: 'scan', generation: 0 }
  check(row && (row.implementation === 'scan' || row.implementation === 'priority') &&
    Number.isSafeInteger(row.generation) && row.generation > 0, '本机调度组件版本无效，请先核对配置')
  return { implementation: row.implementation, generation: row.generation }
}

/** Both implementations select from the same admitted work. Stable ties keep
 * the published plan order, and the original plan remains unchanged. */
export function readyTasks(group: ProjectGroup, scheduled: Task[], implementation: SchedulerComponent['implementation']) {
  const ready = new Set(scheduled.filter(t => t.admitted && t.status === 'CONFIRMED').map(t => t.id))
  const tasks = group.tasks.filter(t => t.status === 'assigned' && ready.has(t.id))
  const rows = tasks.map(({ id, title, assigneeId, dueAt }) => ({ id, title, assigneeId, dueAt }))
  return inOrder(tasks, orderReadyTasks(rows, implementation))
}

/** Trial the next selector against the public checkpoint in the same writer
 * domain. exportState rejects even a hidden live claim, but permits early
 * evidence that would be unsafe to move to another device. */
export function trialScheduler(store: Store, scheduler: TaskScheduler, group: ProjectGroup,
  previous: SchedulerComponent, next: SchedulerComponent) {
  const { groupId: id, ownerId: owner } = group
  const snapshot = scheduler.exportState(owner)
  check(snapshot.head.contract === 'tasks/1' && snapshot.head.scopeId === id, '无法识别本群的调度记录版本')
  const scheduled = new Map<string, Task>()
  for (const row of snapshot.records) {
    if (row.kind === 'review') check((row.value as { status: string }).status !== 'checking', '请等待任务审查结束')
    if (row.kind === 'work') scheduled.set(row.id, row.value as Task)
  }
  check(scheduled.size === group.tasks.length, '调度清单与项目分工不符')
  for (const task of group.tasks) {
    const current = scheduled.get(task.id)
    check(current && current.id === task.id && current.scopeId === id && current.sourceId === owner &&
      current.assignee === (task.partner ? owner : task.assigneeId) &&
      current.assignmentRev === task.previousAssignees.length + 1, '调度清单与项目分工不符')
    const detail = store.get<Detail>(details, taskKey(id, task.id)) ?? { history: [] }
    check(task.status !== 'running' && current.status !== 'CHECKING' && current.leaseUntil === undefined &&
      !detail.announcement && !detail.pending && !detail.partnerFinish, '请先核实在途工作和交付回执')
    if (task.status === 'paused') {
      verifyPause(current, detail, owner, requestId => store.get<Stored>(receipts, taskKey(id, requestId))?.fingerprint)
    } else check(!detail.pauseId && !detail.waits && current.status !== 'PAUSED', '任务状态与暂停条件不符')
  }
  const tasks = [...scheduled.values()]
  const expected = new Set(readyTasks(group, tasks, previous.implementation).map(task => task.id))
  const candidate = readyTasks(group, tasks, next.implementation)
  check(candidate.every(task => expected.delete(task.id)) && !expected.size, '切换后的就绪任务清单不符')
}
