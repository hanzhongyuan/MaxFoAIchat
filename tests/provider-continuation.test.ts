import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { ModelManager, type ModelOptions, type ModelRequest, type ModelResponse } from '../src/harness/model/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const request: ModelRequest = {
  requestId: 'report', workId: 'inventory', actorId: 'editor',
  config: {
    provider: 'openai-compatible', model: 'chosen', revision: '1', stream: true,
    baseURL: 'http://127.0.0.1:1/v1', reasoningEffort: 'high', supportedEfforts: ['high'],
  },
  messages: [{ role: 'user', content: '继续核对库存。' }],
}
const alias = 'chosen-2026'
const other = 'other-deployment'
const marker = '异源片段'

type Segment = [model: string | undefined, content: string, finish?: 'length' | 'stop']
function fixture(t: TestContext, segments: Segment[], lookup?: ModelOptions['lookup']) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const sent: { model: string, reasoning_effort: string }[] = []
  const options: ModelOptions = {
    authorize: () => true, lookup,
    fetch: async (_, init) => {
      const index = sent.length
      sent.push(JSON.parse(String(init?.body)))
      if (!segments[index]) return Response.json({ error: 'unexpected request' }, { status: 400 })
      const [model, content, finish_reason] = segments[index]
      const packet = { id: 'job-' + index, model, choices: [{ delta: { content }, finish_reason }] }
      return new Response('data: ' + JSON.stringify(packet) + '\n\n' + (finish_reason ? 'data: [DONE]\n\n' : ''),
        { headers: { 'content-type': 'text/event-stream' } })
    },
  }
  const manager = new ModelManager(store, options)
  const check = async (result: ModelResponse) => {
    assert.equal(sent.length, segments.length, '不应多发或少发一次请求')
    assert.ok(sent.every(c => c.model === 'chosen' && c.reasoning_effort === 'high'))
    assert.deepEqual(await new ModelManager(store, options).complete(request), result)
    assert.equal(sent.length, segments.length, '重复读取不能再次生成')
  }
  return { manager, check }
}

function blocked(result: ModelResponse) {
  assert.ok(result.kind !== 'answer' && result.kind !== 'tools', '不允许拼接服务自报名冲突的续写')
  assert.doesNotMatch(result.draft ?? '', new RegExp(marker))
}

for (const [title, segments] of [
  ['直接换名且正常结束', [[alias, '甲。', 'length'], [other, marker, 'stop']]],
  ['直接换名且再次截断', [[alias, '甲。', 'length'], [other, marker, 'length']]],
  ['中间一轮未报名', [[alias, '甲。', 'length'], [undefined, '乙。', 'length'], [other, marker, 'stop']]],
  ['首轮未报名', [[undefined, '甲。', 'length'], [alias, '乙。', 'length'], [other, marker, 'stop']]],
] satisfies [string, Segment[]][]) {
  test('续写时服务自报模型变化应停止 · ' + title, async t => {
    const { manager, check } = fixture(t, segments)
    const result = await manager.complete(request)
    blocked(result)
    await check(result)
  })
}

for (const [title, models] of [
  ['稳定部署别名', [alias, alias, alias]],
  ['中间一轮缺名', [alias, undefined, alias]],
  ['仅中间一轮报名', [undefined, alias, undefined]],
  ['全程未报名', [undefined, undefined, undefined]],
] satisfies [string, (string | undefined)[]][]) {
  test('续写无明确模型冲突时保留兼容性 · ' + title, async t => {
    const { manager, check } = fixture(t, [
      [models[0], '甲。', 'length'], [models[1], '乙。', 'length'], [models[2], '丙。', 'stop'],
    ])
    const result = await manager.complete(request)
    assert.equal(result.kind, 'answer')
    assert.equal(result.text, '甲。乙。丙。')
    await check(result)
  })
}

for (const delayed of [false, true]) {
  test('续写回执中服务自报模型冲突也不能拼接 · ' + (delayed ? '稍后核对' : '立即核对'), async t => {
    let ready = !delayed
    const { manager, check } = fixture(t, [[alias, '甲。', 'length'], [undefined, '']], async (_, call) => {
      if (ready) return { transmissionId: call.transmissionId, providerId: 'job-1', providerModel: other, answer: marker }
    })
    let result = await manager.complete(request)
    if (delayed) {
      assert.equal(result.kind, 'unknown')
      ready = true
      result = await manager.reconcile(request, manager.attempts(request.requestId)[1].transmissionId)
    }
    blocked(result)
    await check(result)
  })
}
