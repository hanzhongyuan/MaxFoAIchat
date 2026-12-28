import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import type { ManagerReviewView } from '../../shared/api.ts'
import type { ProjectGroup, ProjectTask } from '../projects/index.ts'
import { check, taskKey, type Detail } from './contracts.ts'
import { details } from './transfer.ts'

// Two windows sharing the same project must not start two paid reviews. Only
// a live request in this host can finish a claim. A saved marker alone cannot.
const live = new Set<string>()
export interface ReviewRecord extends ManagerReviewView {
  source: string
  reviewId: string
  repairs: number
}

function same(row: ReviewRecord, task: ProjectTask) {
  return task.submission?.result === row.source && task.submission.version === row.version
}

/** Keep questions, reasons and retry state alongside the task for handoff.
 * A successful verdict needs matching project and scheduler evidence. An
 * imported journal entry alone can never mark a task delivered. */
export class CandidateJournal {
  readonly #store: Store
  constructor(store: Store) { this.#store = store }

  #detail(id: string, taskId: string) {
    return this.#store.get<Detail>(details, taskKey(id, taskId)) ?? { history: [] }
  }

  #save(id: string, taskId: string, managerReview: ReviewRecord) {
    this.#store.set(details, taskKey(id, taskId), { ...this.#detail(id, taskId), managerReview })
  }

  view(group: ProjectGroup, task: ProjectTask, managerId: string,
    detail = this.#detail(group.groupId, task.id)): ManagerReviewView | undefined {
    if (task.status === 'cancelled') return
    const row = detail.managerReview
    if (task.status === 'accepted' && task.accepted) {
      if (task.accepted.reviewerId !== group.adminId) return
      const saved = row && same(row, task) && row.state === 'delivered' ? row : undefined
      return { managerId: saved?.managerId ?? group.adminId, version: task.accepted.version, state: 'delivered',
        reason: task.accepted.evidence, attempt: saved?.attempt ?? 1 }
    }
    if (row?.state === 'revising' && task.priorSubmissions.at(-1)?.result === row.source &&
      ['waiting', 'assigned', 'running'].includes(task.status)) {
      return { state: 'revising', reason: row.reason, version: row.version, managerId: row.managerId, attempt: row.attempt }
    }
    if (!task.submission || task.status !== 'submitted') return
    if (!row || !same(row, task) || row.managerId !== managerId || row.state === 'delivered') {
      return { managerId, state: 'pending', version: task.submission.version, attempt: row?.attempt ?? 0 }
    }
    const { state, reason, version, attempt, retryable } = row
    if (state === 'reviewing' && !live.has(row.reviewId)) {
      return { managerId, state: 'blocked', version, attempt, retryable: true,
        reason: '上次审核中断，已保留原成果，可重新请求管理员审核。' }
    }
    return { managerId, state, version, attempt, ...(reason && { reason }), ...(retryable && { retryable }) }
  }

  claim(group: ProjectGroup, task: ProjectTask, managerId: string) {
    const row = this.#store.transaction(() => {
      const detail = this.#detail(group.groupId, task.id)
      const previous = detail.managerReview
      if (!task.submission || this.view(group, task, managerId, detail)?.state !== 'pending') return
      const repairs = previous?.state === 'revising' && task.priorSubmissions.at(-1)?.result === previous.source
        ? previous.repairs : 0
      const row: ReviewRecord = { state: 'reviewing', managerId, reviewId: randomUUID(), source: task.submission.result,
        version: task.submission.version, attempt: (previous?.attempt ?? 0) + 1, repairs }
      this.#save(group.groupId, task.id, row)
      return row
    })
    if (row) live.add(row.reviewId)
    return row
  }

  release(row: ReviewRecord) { live.delete(row.reviewId) }

  owns(id: string, taskId: string, row: ReviewRecord) {
    const current = this.#detail(id, taskId).managerReview
    return current?.reviewId === row.reviewId && current.state === 'reviewing'
  }

  finish(id: string, taskId: string, row: ReviewRecord,
    state: 'revising' | 'blocked' | 'awaitingReply' | 'delivered', reason: string) {
    this.#store.transaction(() => {
      check(this.owns(id, taskId, row), '审核任务已经变更')
      this.#save(id, taskId, { ...row, state, reason, ...(state === 'blocked' && { retryable: true }),
        ...(state === 'revising' && { repairs: row.repairs + 1 }) })
    })
  }

  retry(group: ProjectGroup, task: ProjectTask, managerId: string) {
    const detail = this.#detail(group.groupId, task.id)
    const saved = detail.managerReview
    check(saved && this.view(group, task, managerId, detail)?.retryable, '只能重试当前受阻的管理员审核')
    const { reason: _, retryable: _retry, ...prior } = saved
    this.#save(group.groupId, task.id, { ...prior, state: 'pending', repairs: 0 })
  }
}
