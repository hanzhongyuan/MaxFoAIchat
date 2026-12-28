import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempDisposableSync,
  mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../../../src/cloud/index.ts'
import { Session } from '../../../src/host/session.ts'
import { installation } from '../../../src/host/config.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { waitForReply } from '../../wait-for-reply.ts'

delete process.env.MAXFO_VECTORS_FILE
const repository = resolve(import.meta.dirname, '../../..')
const root = join(repository, 'artifacts', 'continuation-journey')
mkdirSync(root, { recursive: true })
const mode = process.argv[2]
assert.ok(mode === 'live' || mode === 'faults', '请选择 live 或 faults')
const dir = mkdtempSync(join(root, mode + '-'))
console.log(relative(repository, dir))
for (const name of ['requests', 'answers', 'wire']) mkdirSync(join(dir, name))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const write = (name, data) => writeFileSync(join(dir, name), data, { flag: 'wx' })
const inputFiles = ['src/host/intelligence.ts', 'src/host/task-model.ts', 'src/host/desk.ts',
  'src/harness/model/index.ts', 'src/harness/model/transport.ts', 'src/harness/model/codec.ts',
  'src/harness/runtime/index.ts', 'scripts/scenarios/continuation-journey/run.mjs']
const digests = () => Object.fromEntries(inputFiles.map(file => [file, hash(readFileSync(join(repository, file)))]))
const code = digests()
const calls = [], events = [], ids = new Set()
let plan, problem
const stamp = (kind, data = {}) => {
  const event = { seq: events.length + 1, at: new Date().toISOString(), kind, stage: plan?.stage,
    count: calls.length, ...data }
  events.push(event)
  appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(event) + '\n')
}
const change = (stage, ...actions) => {
  if (problem) throw problem
  plan = { stage, actions, start: calls.length }
  stamp('stage')
}
const current = () => calls.slice(plan.start)
const aborted = new AbortController()
const line = (model, content, finish_reason) => 'data: ' +
  JSON.stringify({ model, choices: [{ index: 0, delta: { content }, finish_reason }] }) + '\r\n\r\n'
const done = 'data: [DONE]\r\n\r\n'
async function serve(req, res) {
  assert.equal(req.socket.remoteAddress, '127.0.0.1')
  if (req.method === 'GET') {
    assert.equal(req.url, '/v1/models')
    assert.equal(plan.stage, 'unacknowledged')
    assert.equal(current().length, 1)
    assert.ok(!req.headers.authorization && !req.headers.cookie)
    assert.ok(!events.some(e => e.kind === 'health-check'))
    stamp('health-check')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'editor', object: 'model' }] }))
    return
  }
  assert.equal(req.method, 'POST')
  assert.equal(req.url, '/v1/chat/completions')
  assert.ok(!req.headers.authorization && !req.headers.cookie)
  const transmission = req.headers['x-client-request-id']
  assert.ok(typeof transmission === 'string' && transmission && !ids.has(transmission))
  ids.add(transmission)
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const data = Buffer.concat(chunks)
  const body = JSON.parse(data)
  assert.equal(body.stream, true)
  const number = String(calls.length + 1).padStart(2, '0')
  const { stage, actions } = plan
  const handle = actions.shift()
  const name = number + '.json'
  const path = join(dir, 'answers', name)
  assert.ok(!existsSync(path), '检测到请求之前已有答复')
  write('requests/' + name, data)
  const call = { number, stage, body, transmission }
  calls.push(call)
  stamp('request', { number, transmission, requestHash: hash(data), model: body.model,
    effort: body.reasoning_effort ?? null })
  console.log(number, stage, body.model, body.reasoning_effort ?? 'default')
  assert.ok(handle, '意外追加了模型请求 ' + number + ' ' + stage)
  const bytes = []
  const emit = (value, status = 200) => {
    if (!res.headersSent) res.writeHead(status, {
      'content-type': status === 200 ? 'text/event-stream; charset=utf-8' : 'application/json',
    })
    bytes.push(Buffer.from(value))
    res.write(value)
  }
  const closeWire = (source, result, extra) => {
    const wire = Buffer.concat(bytes)
    write('wire/' + number + '.txt', wire)
    stamp('response', { number, source, result, wireHash: hash(wire), ...extra })
  }
  const finish = (text, reason, model = body.model) => {
    emit(line(model, text))
    if (reason) emit(line(model, '', reason) + done)
    res.end()
  }
  const answer = async () => {
    assert.equal(mode, 'live')
    console.log('等待代答', name)
    stamp('waiting', { number })
    const data = await waitForReply(path, aborted.signal, 100, file => {
      const info = lstatSync(file)
      assert.ok(info.isFile() && info.nlink === 1 && info.size < 16384 && realpathSync.native(file) === file)
      return readFileSync(file)
    }, bytes => bytes)
    const item = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
    assert.deepEqual(Object.keys(item), ['answer'])
    assert.ok(typeof item.answer === 'string' && item.answer.trim())
    stamp('answer', { number, answerHash: hash(data) })
    return item.answer
  }
  await handle({ body, res, emit, finish, closeWire, answer, number })
}
const service = createServer((req, res) => {
  void serve(req, res).catch(error => {
    if (!aborted.signal.aborted) {
      problem ??= error
      console.error(error)
    }
    res.destroy()
  })
})
const drop = ({ closeWire, res }) => {
  closeWire('injection', 'disconnect-before-headers')
  res.destroy()
}
const part = (text, reason, model) => ({ closeWire, finish }) => {
  finish(text, reason, model)
  closeWire('injection', reason ?? 'incomplete-stream', { model })
}
const rejectEffort = ({ emit, closeWire, res }) => {
  emit(JSON.stringify({ error: { code: 'unsupported_value', param: 'reasoning_effort' } }), 422)
  closeWire('injection', 'unsupported-effort')
  res.end()
}
const hold = (text, control) => ({ res, body, emit, closeWire, number }) => {
  emit(line(body.model, text))
  stamp('open-stream', { number })
  res.on('close', () => {
    if (!res.writableEnded) {
      closeWire('injection', 'aborted-by-client')
      control.closed = true
    }
  })
  control.finish = () => {
    assert.ok(!res.destroyed)
    emit(line(body.model, '', 'length') + done)
    closeWire('injection', 'length')
    res.end()
  }
}
const working = mkdtempDisposableSync(join(root, 'profile-'))
const db = new SqliteStore()
let session
try {
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  session = new Session(installation(realpathSync.native(working.path), 'embedded'), createCloud(db))
  const endpoint = 'http://127.0.0.1:' + service.address().port + '/v1'
  const command = async (action, input = {}) => (await session.call(action, input)).data
  const start = await command('register', { username: '清点员', password: randomUUID() })
  const role = (model, effort) => ({ provider: 'local', endpoint, model: 'general', effort: 'low',
    roles: ['chat'], overrides: { chat: { model, effort } } })
  const configure = async (model, effort) => {
    const settings = { ...start.settings, model: role(model, effort) }
    const data = await command('settings.save', { settings })
    assert.deepEqual(data.settings.model, settings.model)
    stamp('configure', { model, effort })
  }
  await configure('editor', 'high')
  const actor = await command('agent.create', { name: '小翎', role: '清点员', requestId: randomUUID() })
  const agentId = actor.agents[0].id
  const room = await command('create', { kind: 'project', title: '会务物品核对', agentIds: [agentId], requestId: randomUUID() })
  const conversationId = room.activeId
  const find = (s, name) => s.projects.find(p => p.conversationId === conversationId)?.tasks.find(t => t.title === name)
  const until = async (ready, ms = 12000) => {
    const limit = Date.now() + ms
    let state
    do {
      if (problem) throw problem
      state = await command('state')
      if (ready(state)) return state
      await delay(mode === 'live' && plan?.stage === 'resume' ? 200 : 35)
    } while (Date.now() < limit)
    assert.fail(JSON.stringify({ stage: plan.stage, calls: calls.length, statuses: state.projects[0].tasks.map(t => t.status) }))
  }
  const send = async text => {
    stamp('send', { text })
    await command('send', { conversationId, agentId, requestId: randomUUID(), text })
  }
  const snapshot = (state, name) => {
    const task = find(state, name)
    assert.ok(task)
    const { id, title, status, text, version, pauseId, modelOverride, modelSelectionRequired, reason } = task
    stamp('state', { id, title, status, text, version, pauseId, modelOverride, modelSelectionRequired, reason,
      notice: state.notice, role: state.settings.model.overrides.chat,
      chargeNotices: JSON.stringify(state).match(/[^"\\]{0,60}重复(?:收费|计费)[^"\\]{0,60}/gu) ?? [] })
    return task
  }
  const title = '陶瓷杯原有 46 只，新增 18 只，借出 7 只。纸杯原有 29 只，已用 11 只。只写三句短句，依次写陶瓷杯剩余、纸杯剩余、合计，每句以句号结尾。'
  const result = async (name = title, ms) => {
    const state = await until(s => ['failed', 'submitted'].includes(find(s, name)?.status), ms)
    return snapshot(state, name)
  }
  const failed = async (name = title) => {
    const task = await result(name)
    assert.equal(task.status, 'failed')
    assert.ok(task.pauseId && !task.text && !task.version)
    return task
  }
  const target = task => ({ conversationId, taskId: task.id })
  const retry = async (task, action = 'project.retry') => {
    stamp(action, { id: task.id, pauseId: task.pauseId })
    await command(action, { ...target(task), pauseId: task.pauseId, requestId: randomUUID() })
  }
  const choose = async (task, model, effort, rejection) => {
    const count = calls.length
    const input = { ...target(task), confirmed: true, model, ...(effort ? { effort } : {}) }
    if (rejection) {
      await assert.rejects(command('task.model', input), rejection)
      stamp('selection-rejected', { model, effort })
    } else {
      await command('task.model', input)
      stamp('selected', { model, effort })
    }
    const after = snapshot(await command('state'), task.title)
    assert.deepEqual(after.modelOverride, rejection ? task.modelOverride : { model, effort })
    assert.equal(after.status, task.status)
    assert.equal(calls.length, count)
  }
  change('unacknowledged', drop, drop)
  await send(title)
  let task = await failed()
  const unacknowledged = current().length
  assert.equal(unacknowledged, 2)
  assert.equal(events.filter(e => e.kind === 'health-check').length, 1)
  assert.ok(events.some(e => e.chargeNotices?.length))
  if (unacknowledged === 2) assert.deepEqual(current()[1].body, current()[0].body)
  change('partial-eof', part('半稿沙鸥'))
  await retry(task)
  task = await failed()
  assert.equal(current().length, 1)
  change('lost-continuation', part('旧稿珠贝', 'length'), drop, drop)
  await retry(task)
  task = await failed()
  const lostContinuation = current().length
  assert.equal(lostContinuation, 2)
  assert.equal(current()[1].body.messages.at(-2).content, '旧稿珠贝')
  if (lostContinuation === 3) assert.deepEqual(current()[2].body, current()[1].body)
  const inFlight = {}
  change('change-role', part('原岗位青竹', 'length'), hold('目标改变琥珀', inFlight))
  await retry(task)
  await until(s => inFlight.finish && find(s, title)?.status === 'running')
  await configure('revised-role', 'medium')
  inFlight.finish()
  task = await failed()
  assert.equal(current().length, 2)
  assert.ok(current().every(item => item.body.model === 'editor' && item.body.reasoning_effort === 'high'))
  change('unsupported-effort', rejectEffort)
  await choose(task, 'special', undefined, /选项无效/)
  await choose(task, 'special', 'high')
  await retry(task)
  task = await failed()
  assert.match(task.reason, /推理强度/)
  assert.equal(current().length, 1)
  await choose(task, 'special-next', undefined, /选项无效/)
  await choose(task, 'special-next', 'high')
  const pending = {}
  change('pause', part('暂停前紫藤', 'length'), hold('停止时云雀', pending))
  await retry(task)
  const running = snapshot(await until(s => pending.finish && find(s, title)?.status === 'running'), title)
  await choose(running, 'forbidden', 'low', /正在运行/)
  stamp('project.pause', { id: task.id })
  task = snapshot(await command('project.pause', { ...target(task), requestId: randomUUID() }), title)
  assert.ok(task.status === 'paused' && task.pauseId && !task.text)
  await until(() => pending.closed)
  await delay(100)
  assert.equal(current().length, 2)
  assert.ok(current().every(item => item.body.model === 'special-next' && item.body.reasoning_effort === 'high'))
  if (mode === 'live') {
    await choose(task, 'selected-final', 'high')
    change('resume', async ({ answer, finish, closeWire }) => {
      const original = await answer()
      const first = original.match(/^[^。]+。/u)?.[0]
      assert.ok(first && first.length < original.length)
      finish(first, 'length')
      closeWire('live', 'length', { injected: 'first-sentence-only' })
    }, async ({ answer, finish, closeWire }) => {
      finish(await answer(), 'stop')
      closeWire('live', 'stop')
    })
    await retry(task, 'project.resume')
    const complete = await result(title, 176000)
    assert.equal(complete.status, 'submitted')
    assert.equal(complete.version, 'v1')
    assert.ok(current().every(item => item.body.model === 'selected-final' && item.body.reasoning_effort === 'high'))
    const [first, second] = current()
    assert.deepEqual(second.body.messages.slice(0, -2), first.body.messages)
    assert.equal(complete.text, JSON.parse(readFileSync(join(dir, 'answers', first.number + '.json'))).answer)
  }
  const anomaly = '仅检查库房标签错配时能否中止。'
  change('reported-model-change', part('测试标签甲。', 'length', 'revised-role-2026'),
    part('测试标签乙。', 'stop', 'unrelated-deployment'))
  await send(anomaly)
  const different = await result(anomaly)
  assert.ok(current().every(item => item.body.model === 'revised-role' && item.body.reasoning_effort === 'medium'))
  assert.equal(different.status, 'failed')
  assert.ok(different.pauseId && !different.text && !different.version)
  assert.equal(different.modelOverride, undefined)
  assert.deepEqual((await command('state')).settings.model, role('revised-role', 'medium'))
  for (const item of calls) {
    const serialized = JSON.stringify(item.body)
    const ownContinuation = item !== calls.find(c => c.stage === item.stage)
    if (!ownContinuation || !['lost-continuation', 'change-role', 'pause'].includes(item.stage)) {
      assert.doesNotMatch(serialized, /半稿沙鸥|旧稿珠贝|原岗位青竹|目标改变琥珀|暂停前紫藤|停止时云雀/)
    }
  }
  assert.doesNotMatch(JSON.stringify(await command('state')), /半稿沙鸥|旧稿珠贝|原岗位青竹|目标改变琥珀|暂停前紫藤|停止时云雀/)
  if (problem) throw problem
  const summary = { mode, calls: calls.length, unacknowledged, lostContinuation,
    changedProviderReportedModel: different.status, chargeNotices: events.flatMap(e => e.chargeNotices ?? []),
    code, changedDuringRun: Object.entries(digests()).filter(([file, value]) => code[file] !== value).map(([file]) => file) }
  console.log(JSON.stringify(summary))
  write('summary.json', JSON.stringify(summary, null, 2) + '\n')
} finally {
  aborted.abort()
  service.closeAllConnections()
  await new Promise(resolve => service.close(resolve))
  await session?.close()
  db.close()
  working.remove()
}
