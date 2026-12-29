import type { Store } from '../../kernel/store/index.ts'
import type { TaskFlowKind, TaskFlowStatus } from '../../shared/task-flow.ts'
import type { AutomationOptions } from './contracts.ts'

// Never forward chat text, the manager's verdict, a tool error or a private pause reason.
const milestones = {
  approval: ['wait', '等待计划审批', 'waiting'],
  denied: ['assignment', '计划未通过，撤销分工', 'cancelled'],
  direct: ['assignment', '已按点名派工'],
  managed: ['assignment', '管理员已派工'],
  assigned: ['assignment', '已按计划派工'],
  reassigned: ['assignment', '已收回原执行资格并改派'],
  pendingPlan: ['wait', '计划发布未确认，已暂停', 'blocked'],
  pendingGoal: ['wait', '等待目标裁定', 'waiting'],
  pendingSource: ['wait', '前置成果已变化，等待重新核对', 'waiting'],
  question: ['wait', '执行者等待补充信息', 'waiting'],
  supplement: ['request', '已收到补充信息'],
  paused: ['wait', '任务已暂停', 'waiting'],
  resumed: ['run', '任务已恢复'],
  interrupted: ['run', '本次执行中断', 'interrupted'],
  stopped: ['run', '任务已停止', 'cancelled'],
  blocked: ['result', '执行受阻，已暂停', 'blocked'],
  failed: ['result', '未能生成候选稿', 'failed'],
  generated: ['result', '已生成候选稿'],
  edited: ['result', '已保存修订稿'],
  external: ['result', '已收到外部协作候选稿'],
  accepted: ['review', '候选稿已验收'],
  approved: ['review', '管理员审核通过'],
  published: ['delivery', '成果已交付到任务详情'],
  saved: ['delivery', '已保存到工作区'],
  verified: ['delivery', '已核对工作区写入回执'],
  clarification: ['review', '管理员等待补充信息', 'waiting'],
  changes: ['review', '管理员退回补做', 'revising'],
  rework: ['retry', '原执行者开始补做'],
  reworkAgain: ['retry', '原执行者再次补做'],
  limit: ['review', '已连续补做两次，暂停自动补做', 'blocked'],
  reviewBlocked: ['review', '审核受阻，已保留候选稿', 'blocked'],
  reviewInterrupted: ['review', '本次审核已中断', 'interrupted'],
  retryReview: ['retry', '已重新提交审核'],
} satisfies Record<string, [TaskFlowKind, string, TaskFlowStatus?]>

/** Only a committed transition may leave a milestone. In particular, a failed
 * command cannot publish an apparent approval or dispatch to a second store. */
export class TaskMilestones {
  readonly #store: Store
  readonly #notify: AutomationOptions['onFlow']
  #pending?: (() => void)[]

  constructor(store: Store, notify: AutomationOptions['onFlow']) {
    this.#store = store
    this.#notify = notify
  }

  transaction<T>(action: () => T): T {
    if (!this.#notify) return this.#store.transaction(action)
    const parent = this.#pending
    const events: (() => void)[] = []
    this.#pending = events
    let result: T
    try { result = this.#store.transaction(action) }
    finally { this.#pending = parent }
    if (parent) parent.push(...events)
    else if (!this.#store.inTransaction) for (const emit of events) emit()
    return result
  }

  record(id: string, taskId: string, name: keyof typeof milestones, version?: string) {
    const notify = this.#notify
    if (!notify) return
    const emit = () => {
      try {
        const [kind, title, status = 'succeeded'] = milestones[name]
        const note = version && /^v[1-9]\d{0,8}$/u.test(version) ? '候选稿 ' + version : undefined
        void Promise.resolve(notify(id, taskId, { kind, title, status, ...(note && { note }) })).catch(() => {})
      } catch { /* A local display failure must not affect the task. */ }
    }
    if (this.#pending) this.#pending.push(emit)
    else if (!this.#store.inTransaction) emit()
  }
}
