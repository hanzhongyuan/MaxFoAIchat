import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Session } from '../../../src/host/session.ts'
import type { AppState, Input } from '../../../src/shared/api.ts'
import type { AnnualModels } from './models.ts'

export function desk(session: Session, models: AnnualModels, signal?: AbortSignal) {
  async function call(action: string, input: Input = {}) {
    signal?.throwIfAborted()
    models.check()
    const response = await session.call(action, { requestId: randomUUID(), ...input })
    signal?.throwIfAborted()
    models.check()
    return response
  }
  return {
    call,
    state: async () => (await call('state')).data,
    async result<T>(action: string, input?: Input) {
      return (await call(action, input)).result as T
    },
    async submitted(conversationId: string, partner?: { state(): Promise<AppState> }) {
      const deadline = Date.now() + (partner ? 220_000 : 1_200_000)
      for (;;) {
        const other = await partner?.state()
        const state = (await call('state')).data
        const task = soleTask(state, conversationId, false)
        if (task?.status === 'submitted') {
          assert.ok(task.text && task.version)
          return { ...task, text: task.text, version: task.version }
        }
        const latest = other?.records.find(r => r.action === '受托智能体' && r.scopeId === conversationId)
        const relaying = latest?.status === '等待获准的付款设备代发，本次回执待核对'
        if (task && ['failed', 'cancelled', 'paused'].includes(task.status) ||
          (latest && !relaying && !latest.status.includes('已提交')) || Date.now() > deadline) {
          assert.fail(task?.reason ?? latest?.status ?? state.notice ?? '未在时限内收到候选')
        }
        await delay(150, undefined, { signal })
      }
    },
  }
}

export type Desk = ReturnType<typeof desk>

export function soleTask(state: AppState, conversationId: string, required = true) {
  const project = state.projects.find(p => p.conversationId === conversationId)
  assert.ok(project)
  if (required || project.tasks.length) assert.equal(project.tasks.length, 1, '一次指派只应有一条任务记录')
  return project.tasks[0]
}

export function file(name: string, text: string) {
  return { name, base64: Buffer.from(text).toString('base64') }
}
