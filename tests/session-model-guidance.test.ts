import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { TaskView } from '../src/shared/api.ts'

delete process.env.MAXFO_VECTORS_FILE
const hidden = '服务内部日志不应显示'
const denied = (status: number, error: unknown) => Response.json({ error, trace: hidden }, { status })
const reply = (content: string, finish_reason?: string) => new Response('data: ' +
  JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + '\n\n',
  { headers: { 'content-type': 'text/event-stream' } })

async function project(t: TestContext, responses: Response[]) {
  const root = join(process.cwd(), '.cache')
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'task-guidance-'))
  const db = new SqliteStore()
  const config = installation(dir.path, 'embedded')
  const calls: [string, string | undefined][] = []
  config.modelPort = { fetch: async (_, init) => {
    const body = JSON.parse(String(init?.body))
    calls.push([body.model, body.reasoning_effort])
    return responses[calls.length - 1] ?? denied(500, 'unexpected')
  } }
  const session = new Session(config, createCloud(db))
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const { data } = await session.call('register', { username: '核对员', password: randomUUID() })
  await session.call('settings.save', { settings: { ...data.settings, model: {
    provider: 'local', endpoint: 'http://127.0.0.1:1/v1', model: 'stock', effort: 'low', roles: ['chat'],
  } } })
  const agent = await session.call('agent.create', { name: '小林', role: '核对员', requestId: randomUUID() })
  const agentId = agent.data.agents[0].id
  const room = await session.call('create', { kind: 'project', title: '库存', agentIds: [agentId], requestId: randomUUID() })
  const conversationId = room.data.activeId!
  await session.call('send', { conversationId, agentId, requestId: randomUUID(), text: '核对本周领用' })
  const result = async (count: number) => {
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      const state = (await session.call('state', {})).data
      const task = state.projects[0].tasks[0]
      if (task && ['failed', 'submitted'].includes(task.status)) {
        assert.equal(calls.length, count)
        assert.doesNotMatch(JSON.stringify(state), /服务内部日志不应显示|断流残稿|重复残稿/)
        if (task.status === 'failed') assert.ok(task.pauseId && !task.text)
        return task
      }
      await delay(20)
    }
    assert.fail('未收到项目结果')
  }
  const retry = async (task: TaskView, model?: string, effort?: string) => {
    const target = { conversationId, taskId: task.id }
    if (model) {
      const count = calls.length
      await session.call('task.model', { ...target, confirmed: true, model, effort })
      assert.equal(calls.length, count)
    }
    await session.call('project.retry', { ...target, pauseId: task.pauseId, requestId: randomUUID() })
  }
  return { calls, result, retry }
}

test('项目模型故障 · 只显示可核实的操作建议，换模后仍由本人重试', async t => {
  const { calls, result, retry } = await project(t, [
    denied(404, { message: 'model_not_found' }), denied(400, { message: 'unsupported reasoning_effort' }),
    reply('断流残稿开头', 'length'), reply('断流残稿后文'),
    reply('重复残稿', 'length'), reply('重复残稿', 'stop'), reply('完整候选', 'stop'),
  ])
  const missing = await result(1)
  await retry(missing, 'compact', 'high')
  const effort = await result(2)
  await retry(effort, 'compact', 'default')
  const partial = await result(4)
  await retry(partial, 'editor', 'high')
  const repeated = await result(6)
  await retry(repeated)
  assert.equal((await result(7)).text, '完整候选')
  assert.deepEqual(calls, [
    ['stock', 'low'], ['compact', 'high'], ['compact', undefined], ['compact', undefined],
    ['editor', 'high'], ['editor', 'high'], ['editor', 'high'],
  ])
  assert.match(missing.reason!, /未找到.*模型.*更换本任务模型/)
  assert.match(effort.reason!, /不支持.*推理强度.*服务默认值/)
  assert.match(partial.reason!, /结束标记.*核对原请求/)
  assert.match(repeated.reason!, /续写.*未增加.*分段/)
})

test('项目模型故障 · 状态码、冲突字段、空答及旧断点不能单独证明具体原因', async t => {
  const { result, retry } = await project(t, [
    denied(404, { message: hidden }), denied(400, { message: 'notes: unsupported reasoning_effort' }),
    denied(403, { message: 'model_not_found' }),
    denied(400, { message: 'unsupported reasoning_effort', param: 'tools' }),
    denied(400, { code: 'invalid_api_key', message: 'unsupported reasoning_effort' }),
    reply(' ', 'stop'), reply('断流残稿旧断点', 'length'), denied(502, hidden),
    denied(400, { code: 'unsupported_parameter', param: 'reasoning_effort', message: hidden }),
    denied(422, { code: 'unsupported_value', param: 'reasoning_effort', message: hidden }),
    denied(404, { code: 'model_not_found', message: hidden }),
  ])
  for (const count of [1, 2, 3, 4, 5, 6, 8, 9]) {
    const task = await result(count)
    assert.equal(task.status, 'failed')
    assert.doesNotMatch(task.reason!, /未找到.*模型|不支持.*推理强度|结束标记|续写.*未增加|没有权限/)
    if (count === 8) await retry(task, 'compact', 'default')
    else if (count === 9) await retry(task, 'compact', 'high')
    else await retry(task)
  }
  const effort = await result(10)
  assert.match(effort.reason!, /不支持.*推理强度/)
  await retry(effort)
  assert.match((await result(11)).reason!, /未找到.*模型/)
})
