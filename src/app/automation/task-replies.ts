import type { Store } from '../../kernel/store/index.ts'
import type { ProjectGroup, ProjectTask } from '../projects/index.ts'
import type { AutomationOptions, Channel, Detail, Version } from './contracts.ts'

type Receipt = {
  scope: string
  ref: string
  worker: string
  source: string
  replyTo?: string
  attempts: number
  nextAt: number
}

// This device's pending replies contain no draft text. An imported project
// cannot authorize a message. A retry must resolve precisely the same document,
// original public request, recipients and agent, using the original send id.
const bucket = (id: string) => 'app.automation.taskReplies.' + id

export class TaskReplies {
  readonly #store: Store
  readonly #options: AutomationOptions
  readonly #now: () => number
  readonly #active = new Map<string, { id: string, job: Promise<void>, stop: AbortController }>()

  constructor(store: Store, options: AutomationOptions, now: () => number) {
    this.#store = store
    this.#options = options
    this.#now = now
  }

  /** Called only for the verified original assignment or a manager-requested
   * fix. A private supplement and a manual edit never inherit publication. */
  stage(id: string, channel: Channel, task: ProjectTask, source: string, replyTo?: string) {
    if (!task.submission || task.status !== 'submitted') return
    const prior = task.priorSubmissions.at(-1)
    if (prior) {
      const old = this.#store.get<Receipt>(bucket(id), task.id)
      if (!old || old.scope !== channel.progressScope || old.ref !== prior.result ||
        old.worker !== task.assigneeId || old.source !== source || old.replyTo !== replyTo) return
    }
    this.#store.set<Receipt>(bucket(id), task.id, { scope: channel.progressScope, ref: task.submission.result,
      worker: task.assigneeId, source, ...(replyTo && { replyTo }), attempts: 0, nextAt: 0 })
  }

  stop(id?: string) {
    for (const item of this.#active.values()) if (id === undefined || item.id === id) item.stop.abort()
  }

  inFlight(id?: string) {
    return [...this.#active.values()].filter(item => id === undefined || item.id === id).map(item => item.job)
  }

  /** Check the existing local outbox on a normal host refresh, not a new
   * background poll. No generation, review, or repeated assignment is needed. */
  flush(group: ProjectGroup, channel: Channel, live: () => boolean, detail: (taskId: string) => Detail,
    currentDoc: (taskId: string) => Version | undefined, note: (text: string) => void) {
    const post = this.#options.postTaskTurn
    if (!post || !this.#options.reviewCandidate || group.status !== 'active') return
    const id = group.groupId
    for (const [taskId, item] of this.#store.entries<Receipt>(bucket(id))) {
      if (item.nextAt > this.#now() || this.#active.has(item.ref)) continue
      const task = group.tasks.find(t => t.id === taskId)
      if (!task || task.status === 'cancelled' || item.scope !== channel.progressScope ||
          task.assigneeId !== item.worker || !channel.agents.includes(item.worker)) {
        this.#store.delete(bucket(id), taskId)
        continue
      }
      if (task.status !== 'accepted') continue
      const remove = () => this.#store.transaction(() => {
        const saved = this.#store.get<Receipt>(bucket(id), taskId)
        if (saved?.ref === item.ref) this.#store.delete(bucket(id), taskId)
      })
      const meta = detail(taskId)
      if (task.submission?.result !== item.ref || task.accepted?.reviewerId !== group.adminId ||
          task.accepted.version !== task.submission.version || meta.sourceMessageId !== item.source ||
          meta.previousTask || meta.successor || meta.replies?.some(t => !t.question?.messageId || !t.replyMessageId)) {
        remove()
        continue
      }
      if (!live()) return
      const stop = new AbortController()
      const job = Promise.resolve().then(async () => {
        if (stop.signal.aborted || !live()) return
        const doc = currentDoc(taskId)
        if (!doc || doc.version !== task.accepted?.version) { remove(); return }
        await post({ conversationId: id, taskId, agentId: item.worker, kind: 'answer',
          sourceMessageId: item.source, ...(item.replyTo && { replyMessageId: item.replyTo }),
          replyChain: meta.replies?.map(reply => reply.replyMessageId!), signal: stop.signal,
          runId: doc.runId, text: doc.text })
        // Undefined means this is a document or the host cannot attest to
        // the audience. It is available in task details only.
        remove()
      }).catch(() => {
        if (stop.signal.aborted || !live()) return
        this.#store.transaction(() => {
          const saved = this.#store.get<Receipt>(bucket(id), taskId)
          if (saved?.ref !== item.ref || saved.attempts !== item.attempts) return
          if (saved.attempts >= (this.#options.settings?.()?.retryCount ?? 3)) {
            remove()
            note('群内答复尚未确认送达，成果保留在任务详情。')
            return
          }
          saved.nextAt = this.#now() + Math.min(60_000, 1000 * 2 ** saved.attempts++)
          this.#store.set(bucket(id), taskId, saved)
          if (saved.attempts === 1) note('正在核对群内答复的发送回执，成果可在任务详情查看。')
        })
      }).finally(() => this.#active.delete(item.ref))
      this.#active.set(item.ref, { id, job, stop })
    }
  }
}
