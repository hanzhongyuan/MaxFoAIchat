import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../../../src/cloud/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { installation } from '../../../src/host/config.ts'
import { Session } from '../../../src/host/session.ts'
import type { AppState, Input, TaskView } from '../../../src/shared/api.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { LiveDeskBridge } from '../live-desk/bridge.ts'
import { adjusted, appendix, assignment, csv, draft, edit, file, final, hashes, ids, initial, material, source } from './case.ts'

delete process.env.MAXFO_VECTORS_FILE
const root = resolve('artifacts/weekly-replay')
mkdirSync(root, { recursive: true })
const dir = realpathSync.native(mkdtempSync(join(root, 'round-')))
const write = (name: string, content: unknown) => writeNew(join(dir, name + '.json'), content)
const frozen = { node: process.version, start: new Date().toISOString(), material, hashes: hashes() }
write('frozen', frozen)
// The unchanged desktop adapter creates its files relative to cwd. Scope this
// one synchronous constructor to the run directory before starting the host.
function channel() {
  const cwd = process.cwd()
  process.chdir(dir)
  try { return new LiveDeskBridge() } finally { process.chdir(cwd) }
}
const bridge = channel()
const inbox = relative(dir, bridge.outputDir).replaceAll('\\', '/')
write('channel', { inbox })
console.log('本轮', dir, '模型目录', bridge.outputDir)
const workspace = join(dir, 'official')
mkdirSync(workspace)
const names = () => readdirSync(workspace)
let phase = 'draft', stage = 'register', projectId = '', draftId = '', paused = ''
const calls: { name: string, phase: string, digest: string, transmitted: string, aborted?: string, received?: string }[] = []
const denials: { operation: string, reason: string }[] = []
const stamp = () => new Date().toISOString()
const now = () => Date.now()
let bridgeError: unknown
const fetch: typeof globalThis.fetch = async (url, init) => {
  assert.equal(typeof init?.body, 'string')
  const body = String(init?.body)
  const packet = JSON.parse(body)
  const name = String(calls.length + 1).padStart(2, '0') + '.json'
  const row: (typeof calls)[number] = { name, phase, digest: fingerprint(body), transmitted: stamp() }
  calls.push(row)
  try {
    const response = bridge.fetch(url, init)
    if (phase === 'old' && packet.messages.some((m: { role: string, content: string }) =>
      m.role === 'tool' && JSON.parse(m.content).output?.bytes !== undefined)) {
      paused = name
      console.log('旧要求的工具回执已到，准备调整目标，勿答', name)
    }
    const result = await response
    row.received = stamp()
    return result
  } catch (e) {
    if (init?.signal?.aborted) row.aborted = stamp()
    else bridgeError = e
    throw e
  }
}
function project(state: AppState) {
  const value = state.projects.find(g => g.conversationId === projectId)
  assert.ok(value)
  return value
}
function item(state: AppState, id: string): TaskView {
  const value = project(state).tasks.find(t => t.id === id)
  assert.ok(value)
  return value
}
function save(name: string, state: AppState, extra: Record<string, unknown> = {}) {
  write(name, { at: stamp(), project: project(state), messages: state.messages, records: state.records,
    outbox: state.outbox, files: names(), ...extra })
}
async function run() {
  using privateHome = mkdtempDisposableSync(join(dir, 'private-'))
  await using resources = new AsyncDisposableStack()
  const cloud = createCloud(resources.adopt(new SqliteStore(), d => d.close()))
  const config = installation(privateHome.path, 'embedded')
  config.modelPort = { timeoutMs: bridge.timeoutMs, fetch }
  let session = new Session(config, cloud)
  resources.defer(() => { config.master.fill(0) })
  resources.defer(() => session.close())
  resources.defer(() => bridge.close())
  const login = { username: '岑江书屋核稿员', password: randomUUID() }
  const invoke = async (action: string, data: Input = {}) => {
    const response = await session.call(action, { requestId: randomUUID(), ...data })
    if (bridgeError) throw bridgeError
    return response
  }
  const state = async () => (await invoke('state')).data
  const action = (key: string, input: Input) => invoke('project.' + key, { conversationId: projectId, ...input })
  async function deny(operation: string, attempt: Promise<unknown>) {
    await assert.rejects(attempt, (error: Error) => {
      denials.push({ operation, reason: error.message })
      return true
    })
    assert.deepEqual(names(), [])
  }
  async function until(id: string, condition: (task: TaskView) => boolean) {
    const end = now() + bridge.timeoutMs
    for (;;) {
      const data = await state()
      const t = item(data, id)
      if (condition(t)) return data
      if (t.status === 'failed' || t.status === 'cancelled' || t.status === 'paused' || now() >= end)
        throw new Error(t.reason ?? data.notice ?? stage + ' ' + t.status)
      await delay(250)
    }
  }
  try {
    const registered = (await invoke('register', login)).data
    const settings = registered.settings
    assert.ok(settings && registered.session)
    await invoke('settings.save', { settings: { ...settings, workspace, retryCount: 0,
      model: { ...settings.model, provider: 'local', endpoint: bridge.endpoint, model: bridge.model, roles: ['chat'] } } })
    const agent = async (name: string, role: string) => {
      const a = (await invoke('agent.create', { name, role })).data.agents.find(a => a.name === name)
      assert.ok(a)
      return a.id
    }
    const author = await agent('小岑', '周报底稿编制')
    const editor = await agent('小江', '周报主稿核校')
    const created = (await invoke('create', { kind: 'project', title: '书屋第35周周报',
      goal: initial, agentIds: [author, editor] })).data
    assert.ok(created.activeId)
    projectId = created.activeId
    stage = 'first'
    const attachment = { name: source, base64: Buffer.from(csv).toString('base64') }
    const sent = (await invoke('send', { conversationId: projectId, agentId: author, text: assignment, attachment })).data
    const message = sent.messages.find(m => m.text === assignment && m.assigneeId === author)
    assert.ok(message?.attachment && message.status === 'sent')
    draftId = project(sent).tasks[0].id
    assert.equal(item(sent, draftId).sourceMessageId, message.id)
    const first = await until(draftId, t => t.status === 'submitted')
    save('01-draft', first)
    const initialTask = item(first, draftId)
    assert.equal(initialTask.text, draft)
    assert.ok(initialTask.version)
    const selected = { taskId: draftId, version: initialTask.version }
    const accepted = (await action('accept', selected)).data
    save('02-accepted', accepted)
    assert.equal(item(accepted, draftId).status, 'accepted')
    stage = 'dispatch'
    phase = 'old'
    const plan = { steps: [
      { id: ids.editor, title: edit, assigneeId: editor, dependsOn: [draftId] },
      { id: ids.appendix, title: appendix, assigneeId: author, dependsOn: [ids.editor] },
    ] }
    const assigned = await action('plan', plan)
    save('03-assigned', assigned.data, { plan })
    const active = await until(ids.editor, t => !!paused || t.status === 'submitted')
    save('04-interrupt', active, { paused })
    assert.ok(paused && item(active, ids.editor).status === 'running', '未在实际工具回执后进入调整窗口')
    stage = 'propose'
    const change = { goal: adjusted, baseVersion: 1 }
    const proposed = await action('proposeGoal', change)
    const { proposalId } = proposed.result as { proposalId: string }
    save('05-proposed', proposed.data, { change, receipt: proposed.result })
    assert.ok(proposalId)
    assert.equal(item(proposed.data, ids.editor).status, 'paused')
    assert.ok(calls.find(row => row.name === paused)?.aborted, '产品未取消旧模型请求')
    assert.ok(!existsSync(join(bridge.outputDir, 'answers', paused)))
    await deny('held-delivery', action('deliver', { ...selected, filename: file, backup: false }))
    const decision = { ids: [proposalId], goal: adjusted, expectedVersion: 1, keep: [draftId, ids.editor] }
    await deny('stale-version', action('decideGoal', { ...decision, expectedVersion: 2 }))
    await deny('missing-dependency', action('decideGoal', { ...decision, keep: [ids.editor] }))
    stage = 'decide'
    phase = 'new'
    const resolved = await action('decideGoal', decision)
    save('06-decided', resolved.data, { decision, receipt: resolved.result })
    assert.equal(project(resolved.data).goal, adjusted)
    assert.equal(project(resolved.data).goalVersion, 2)
    assert.equal(item(resolved.data, ids.appendix).status, 'cancelled')
    stage = 'resumed'
    const latest = await until(ids.editor, t => t.status === 'submitted')
    save('07-candidate', latest)
    const chosen = item(latest, ids.editor)
    assert.equal(chosen.text, final)
    assert.ok(chosen.version && chosen.assigneeId === editor)
    const key = { taskId: chosen.id, version: chosen.version }
    const delivery = { ...key, filename: file, backup: false }
    await deny('not-accepted', action('deliver', delivery))
    stage = 'approve'
    const approval = await action('accept', key)
    save('08-approved', approval.data)
    assert.equal(item(approval.data, ids.editor).status, 'accepted')
    assert.deepEqual(names(), [])
    stage = 'deliver'
    const delivered = await action('deliver', delivery)
    save('09-delivered', delivered.data, { receipt: delivered.result })
    stage = 'reopen'
    await session.close()
    session = new Session(config, cloud)
    assert.equal((await invoke('login', login)).data.session?.accountId, registered.session.accountId)
    const reopened = (await invoke('open', { conversationId: projectId })).data
    const downloaded = (await invoke('attachment.download', { conversationId: projectId, id: message.attachment.id })).result
    const backups = (await invoke('backup.list')).result
    const outbound = (await invoke('outbound.list')).result as { items: unknown[] }
    save('10-reopened', reopened, { downloaded, backups, outbound: outbound.items })
    assert.deepEqual(downloaded, attachment)
    for (const queue of [reopened.outbox, backups, outbound.items]) assert.deepEqual(queue, [])
    assert.deepEqual(names(), [file])
    assert.equal(readFileSync(join(workspace, file), 'utf8'), final)
    assert.equal(item(reopened, ids.editor).status, 'delivered')
    assert.equal(item(reopened, draftId).text, draft)
    assert.equal(item(reopened, draftId).version, selected.version)
    stage = 'completed'
  } catch (error) {
    try { save('failure', await state()) } catch { /* keep the original error */ }
    throw error
  }
}
let reason: string | undefined
try { await run() } catch (error) {
  reason = error instanceof Error ? error.message : String(error)
  throw error
} finally {
  const drift = Object.entries(hashes()).filter(([name, hash]) => frozen.hashes[name] !== hash).map(([name]) => name)
  write('run', { stage, reason, draftId, projectId, paused, denials, calls, drift, end: stamp() })
  console.log('完成阶段', stage, '请求数', calls.length, '旧请求中止', paused, '本轮源码变更', drift)
}
