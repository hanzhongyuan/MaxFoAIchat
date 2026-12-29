import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { createRenderer } from 'vue'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { initialState, installation } from '../src/host/config.ts'
import { Desk } from '../src/host/desk.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'
import type { TaskFlowDetail, TaskFlowView } from '../src/shared/task-flow.ts'
import { useHost } from '../ui/host.ts'

const task = { conversationId: 'project', taskId: 'report' }
const detail = { ...task, id: 'row' }
const calls = [['task.flow', task], ['task.flow.detail', detail]] as const

async function immediate<T>(work: Promise<T>) {
  const reply = await Promise.race([work.then(value => ({ value })), turn()])
  assert.ok(reply, '任务流程读取被其他请求阻塞')
  return reply.value
}

test('任务流程与详情绕过挂起的轮询，仅转交业务字段，退出时丢弃迟到结果', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'local-flow-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  let hold = false, notify!: () => void
  const requests: string[] = []
  const local: CloudClient = {
    authenticate: cloud.authenticate,
    watch(_token, changed) { notify = changed; return () => {} },
    async call(action, input, token) {
      requests.push(action)
      if (hold && action === 'chat.state') {
        entered.resolve()
        await resume.promise
      }
      return cloud.call(action, input, token)
    },
  }
  const setup = installation(realpathSync.native(dir.path), 'embedded')
  const answer = '明细核对完成，总计 5 万元。'
  setup.modelPort = { fetch: async () => Response.json({
    choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
  }) }
  const host = new Session(setup, local)
  t.after(async () => {
    resume.resolve()
    try { await host.close() } finally { db.close(); dir.remove() }
  })
  for (const [action, input] of calls) await assert.rejects(host.call(action, input), /登录/)
  const { data: { settings } } = await host.call('register', { username: '任务查看', password: randomUUID() })
  const model = { ...settings!.model, provider: 'local', model: 'embedded-test', roles: ['chat'] }
  await host.call('settings.save', { settings: { ...settings, model } })
  const agent = await host.call('agent.create', { name: '校对员', role: '核对金额', requestId: randomUUID() })
  const assigneeId = agent.data.agents[0].id
  const { data } = await host.call('create', { kind: 'project', title: '本机月报', agentIds: [assigneeId], requestId: randomUUID() })
  const target = { conversationId: data.activeId!, taskId: 'sum' }
  await host.call('project.plan', { conversationId: target.conversationId, requestId: randomUUID(),
    steps: [{ id: target.taskId, title: '核算月报金额 3 加 2 万元', assigneeId }] })
  const view = (await host.call('task.flow', target)).result as TaskFlowView
  const node = view.nodes.find(row => row.kind === 'model' && row.detail)
  assert.ok(node)
  const item = { ...target, id: node.id }
  const receipt = (await host.call('task.flow.detail', item)).result as TaskFlowDetail
  assert.equal(receipt.id, node.id)
  assert.ok(receipt.response?.includes(answer))
  await assert.rejects(host.call('task.flow.detail', { ...target, id: 'missing' }), /无法查看/)
  hold = true
  notify()
  const poll = host.call('state', {})
  await immediate(entered.promise)
  requests.length = 0
  const projections = t.mock.method(Desk.prototype, 'projectLocal')
  const original = Desk.prototype.localView
  const seen: [string, Input][] = []
  const pending = Promise.withResolvers<string>()
  let delayed = false
  // Preserve real reads. Delay just the last one to simulate a result arriving after logout.
  t.mock.method(Desk.prototype, 'localView', function (this: Desk, action: string, input: Input) {
    if (action !== 'task.flow' && action !== 'task.flow.detail') return original.call(this, action, input)
    seen.push([action, input])
    if (delayed) return pending.promise
    return original.call(this, action, input)
  })
  for (const [action, input, result] of [['task.flow', target, view], ['task.flow.detail', item, receipt]] as const) {
    for (const flags of [{}, { interactive: true, localOnly: true, resultOnly: false }]) {
      const response = await immediate(host.call(action, { ...input, ...flags }))
      assert.deepEqual(seen.at(-1), [action, input])
      assert.deepEqual(response, { data: initialState('embedded'), result })
      assert.equal(host.call('state', {}), poll)
    }
  }
  assert.equal(projections.mock.callCount(), 0)
  assert.deepEqual(requests, [])
  const current = await immediate(host.call('directory.view', { localOnly: true }))
  assert.equal(current.data.activeId, data.activeId)
  delayed = true
  const stale = host.call('task.flow.detail', item)
  const quit = host.call('logout', {})
  for (const [action, input] of calls) await assert.rejects(immediate(host.call(action, input)), /登录/)
  assert.deepEqual(requests, [])
  resume.resolve()
  await Promise.all([assert.rejects(poll, /会话已结束/), quit])
  for (const [action, input] of calls) await assert.rejects(host.call(action, input), /登录/)
  pending.resolve('已退出账号的内容')
  await assert.rejects(immediate(stale), /会话已切换/)
  assert.equal(seen.length, 5)
})

test('模型试跑与发送回执等待期间，流程读取不改变会话、轮询、发送或全局提醒', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const document = Object.assign(new EventTarget(), { hidden: false })
  const window = Object.assign(new EventTarget(), { setTimeout, clearTimeout })
  Object.assign(globalThis, { window, document })
  const active = { mode: 'embedded', session: { accountId: 'alice', deviceId: 'desktop' }, interactiveDirectory: true,
    activeId: 'other', conversations: [], sendingIds: ['pending'] }
  const model = Promise.withResolvers<Response>(), wait = Promise.withResolvers<Response>()
  const late = Promise.withResolvers<Response>()
  const requests: string[] = []
  let mode = 'ok', sendSignal: AbortSignal | null | undefined
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { action, input } = JSON.parse(String(init.body))
    requests.push(action)
    if (action === 'state') return Response.json({ data: active })
    if (action === 'logout') return Response.json({ data: {} })
    if (action === 'skill.trial') return model.promise
    if (action === 'send.wait') { sendSignal = init.signal; return wait.promise }
    assert.deepEqual([action, input], calls.find(([id]) => id === action))
    if (mode === 'late') return late.promise
    if (mode === 'offline') throw new Error('本机请求失败')
    if (mode === 'denied') return Response.json({ error: '任务已变化' }, { status: 400 })
    return Response.json({ data: { ...active, activeId: 'project', sendingIds: ['wrong'] }, result: action })
  })
  const renderer = createRenderer({
    patchProp() {}, insert() {}, remove() {}, setText() {}, setElementText() {},
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    parentNode: () => null, nextSibling: () => null,
  })
  let host!: ReturnType<typeof useHost>
  const app = renderer.createApp({ setup() { host = useHost(); return () => null } })
  t.after(() => {
    app.unmount()
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
  })
  app.mount({})
  await turn()
  const prior = host.state.value
  assert.ok(prior?.session)
  host.state.value = { ...prior, session: { ...prior.session, locked: true } }
  for (const [action, input] of calls) await assert.rejects(host.command(action, input), /登录/)
  host.state.value = prior
  const trial = host.command('skill.trial', {})
  host.notify('保留原提示')
  host.failure.value = '保留当前连接提示'
  for (const [action, input] of calls) {
    mode = 'ok'
    assert.equal(await immediate(host.command(action, input)), action)
    mode = 'denied'
    await assert.rejects(immediate(host.command(action, input)), /任务已变化/)
    mode = 'offline'
    await assert.rejects(immediate(host.command(action, input)), /连接不到本机服务/)
    assert.equal(host.state.value, prior)
    assert.equal(host.toast.value?.text, '保留原提示')
    assert.equal(host.failure.value, '保留当前连接提示')
    assert.equal(sendSignal?.aborted, false)
  }
  assert.deepEqual(requests.slice(0, 3), ['state', 'send.wait', 'skill.trial'])
  assert.equal(requests.length, 9)
  mode = 'late'
  const stale = host.command('task.flow.detail', detail)
  await host.command('logout')
  late.resolve(Response.json({ data: active, result: '过期详情' }))
  model.resolve(Response.json({ data: active }))
  wait.resolve(Response.json({ data: active }))
  await Promise.all([assert.rejects(stale, /会话已切换/), assert.rejects(trial, /会话已切换/)])
  await assert.rejects(host.command('task.flow', task), /登录/)
  assert.equal(host.state.value?.session, undefined)
  assert.equal(requests.length, 11)
})
