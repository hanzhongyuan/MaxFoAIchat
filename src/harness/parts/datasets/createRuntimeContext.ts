import assert from 'node:assert/strict'
import { ContextBuilder, createRuntimeContext, type ContextScope } from '../../context/index.ts'
import type { RunState, RuntimeMessage } from '../../runtime/types.ts'
import { withContext } from './helpers/context.ts'

function run(ctx: ContextScope): RunState {
  return {
    workId: ctx.workId, runId: ctx.runId, actorId: ctx.actorId, taskId: ctx.taskId, modelId: ctx.model,
    id: 'run', batchId: 'batch', main: true, purpose: 'answer', path: [ctx.actorId], status: 'running',
    requestDigest: 'digest', requestedRevision: '1', inputVersions: {}, grantRevisions: {},
    text: '', draft: '', reason: '', messages: [{ role: 'user', content: '核对总数' }],
    waits: [], operations: [], inputs: [], step: 1, revision: 1, deadline: Date.now() + 60_000,
    modelRequests: [], phase: 'model', fingerprints: [],
  }
}

function input(state: RunState, messages: RuntimeMessage[]) {
  return { ...state, messages, requestId: 'request', signal: new AbortController().signal,
    beforeAttempt: (id: string) => id === 'approved' }
}

export const cases = {
  '已准备请求沿用原放行检查并拒绝重复取用': () => withContext(async (store, ctx) => {
    const runtime = createRuntimeContext(new ContextBuilder(store, { authorize: () => true }), ctx)
    const state = run(ctx)
    const request = input(state, await runtime.context(state))
    const prepared = runtime.prepare(request)
    assert.ok(prepared.messages.some(m => m.role === 'user' && m.content.includes('核对总数')))
    assert.equal(prepared.beforeAttempt('approved'), true)
    assert.equal(prepared.beforeAttempt('denied'), false)
    assert.throws(() => runtime.prepare(request))
  }),
  '材料在准备后变更时撤销发送资格': () => withContext(async (store, ctx) => {
    let version = '1'
    const runtime = createRuntimeContext(new ContextBuilder(store, { authorize: () => true }), {
      ...ctx, materials: () => [{ id: 'table', version, kind: 'evidence', text: '总数为十' }],
    })
    const state = run(ctx)
    const request = input(state, await runtime.context(state))
    version = '2'
    assert.throws(() => runtime.prepare(request))
  }),
}
