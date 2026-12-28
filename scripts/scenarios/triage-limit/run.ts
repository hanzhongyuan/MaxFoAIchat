import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultAgent } from '../../../src/app/defaults/index.ts'
import { createCloud } from '../../../src/cloud/index.ts'
import { TaskReviewer } from '../../../src/harness/tasks/index.ts'
import { installation } from '../../../src/host/config.ts'
import { HostDuplicates } from '../../../src/host/duplicates.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import type { AppState, Input } from '../../../src/shared/api.ts'
import { fingerprint, InProcessModel, localAnswers, writeNew } from '../../review/bridge.ts'

const root = resolve('artifacts/triage-limit')
const manual = process.argv[2] === '--manual'
const command = 'project.reviewDuplicates'
const roleControl = manual || process.argv[2] === '--role-control'
assert.ok(process.argv.length === 2 || roleControl && process.argv.length === 3)
if (manual && !['src/host/desk.ts', 'src/app/automation/index.ts'].some(p => readFileSync(p, 'utf8').includes(command))) {
  console.log(JSON.stringify({ command, skipped: true, reason: '本版本未提供选中项目的单次任务核查入口' }))
  process.exit(0)
}
mkdirSync(root, { recursive: true })
assert.equal(realpathSync.native(root), root)
const dir = mkdtempSync(join(root, manual ? 'manual-' : roleControl ? 'roles-' : 'run-'))
console.log(dir)
for (const name of ['traffic', 'receipts', 'steps']) mkdirSync(join(dir, name))
const save = (name: string, value: unknown) => writeNew(join(dir, name + '.json'), value)
const bridge = new InProcessModel(['auxiliary'], localAnswers(dir))
const privateHome = mkdtempDisposableSync(join(root, 'private-'))
const install = installation(privateHome.path, 'embedded')
const db = new SqliteStore()
const audit = defaultAgent('audit')!
const assistant = defaultAgent('assistant')!
const budget = 1_800_000
type Packet = {
  messages: { role: string, content: string }[], tools?: unknown[], reasoning_effort: string,
}
const packets: Packet[] = []
const reviews = () => packets.filter(p => p.reasoning_effort === 'high')
const system = (p: Packet) => p.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
const issued = new Set<string>()
let transportError: unknown
install.modelPort = {
  timeoutMs: budget,
  fetch: async (url, init) => {
    try {
      assert.equal(typeof init?.body, 'string')
      const body = String(init!.body)
      const transmission = new Headers(init!.headers).get('X-Client-Request-Id')!
      assert.ok(transmission && !issued.has(transmission))
      issued.add(transmission)
      const packet = JSON.parse(body) as Packet
      const number = String(packets.push(packet)).padStart(2, '0')
      const issuedAt = new Date().toISOString()
      writeNew(join(dir, 'traffic', number + '.json'), body)
      console.log(number, packet.reasoning_effort, '→')
      const response = await bridge.fetch(url, init)
      const receipt = bridge.receipts.find(r => bridge.transmissionId(r.ref) === transmission)
      assert.ok(response.ok && receipt)
      const answer = receipt.role + '-' + receipt.ref.slice(0, 16) + '.md'
      save('receipts/' + number, {
        transmission, issuedAt, receivedAt: new Date().toISOString(), requestDigest: fingerprint(body),
        answer, answerDigest: bridge.captureHash(receipt.ref), receipt, response: await response.clone().json(),
      })
      return response
    } catch (error) {
      transportError = error
      throw error
    }
  },
}

// No replacement methods. Observe the instances and promises reached by Desk.
const host = mock.method(HostDuplicates.prototype, 'review')
const reviewer = mock.method(TaskReviewer.prototype, 'review')
const session = new Session(install, createCloud(db))
let conversationId = ''
let actor = ''
const steps: unknown[] = []
const tasks = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)!.tasks
const records = (s: AppState) => s.records.filter(r => r.action === '任务审查' && r.project === conversationId)
async function state() {
  if (transportError) throw transportError
  return (await session.call('state', {})).data
}
async function until(test: (s: AppState) => boolean) {
  const end = Date.now() + budget
  while (Date.now() < end) {
    const current = await state()
    const bad = tasks(current).find(t => ['paused', 'failed', 'cancelled'].includes(t.status))
    assert.ok(!bad, JSON.stringify(bad))
    if (test(current)) return current
    await delay(180)
  }
  assert.fail('等待工作台状态变化超时')
}
const wake = () => host.mock.calls.at(-1)!
async function drain() {
  assert.ok(wake()?.result)
  await wake().result
  if (transportError) throw transportError
}
function snapshot(name: string, s: AppState) {
  const check = reviewer.mock.calls.at(-1)!
  const actual = check.this as TaskReviewer
  assert.equal(check.arguments[0], actor)
  assert.equal(check.arguments[1], conversationId)
  const scheduler = host.mock.calls.findLast(c => c.arguments[0].scopeId === conversationId)!.arguments[0]
  const groups = actual.groups(actor, conversationId)
  const reports = actual.reports(actor, conversationId)
  const scheduled = scheduler.list(actor, conversationId)
  const counts = groups.map(g => g.items.length).sort((a, b) => a - b)
  const summary = { name, tasks: tasks(s).length, threshold: actual.threshold, counts,
    wakes: host.mock.callCount(), inspections: reviewer.mock.callCount(),
    calls: packets.length, reviewCalls: reviews().length, reports: reports.length, records: records(s).length }
  save('steps/' + name, { ...summary, observedAt: new Date().toISOString(), groups, reports, records: records(s),
    tasks: tasks(s), scheduled: scheduled.map(({ id, status, comparison, attempt, revision, assignee }) =>
      ({ id, status, comparison, attempt, revision, assignee })), stats: scheduler.stats(actor),
    batches: scheduler.batches(actor), messages: s.messages.map(m => ({ id: m.id, text: m.text })) })
  steps.push(summary)
  console.log(summary)
  assert.equal(actual.threshold, 10)
  return { groups, reports, counts, scheduled }
}
function checkRequest(ids: string[]) {
  const p = reviews().at(-1)!
  assert.deepEqual(p.messages.map(m => m.role), ['system', 'user'])
  assert.equal(p.tools, undefined)
  const items = JSON.parse(p.messages[1].content).items as { id: string }[]
  assert.deepEqual(items.map(i => i.id).sort(), ids.toSorted())
  assert.doesNotMatch(p.messages[1].content, /assignee|candidate|小满|小禾/)
}
async function run() {
  const { data: initial } = await session.call('register', { username: 'deskoffice', password: randomUUID() })
  actor = initial.session!.accountId
  const settings = initial.settings!
  const setModel = (review: boolean) => session.call('settings.save', { settings: { ...settings, retryCount: 0,
    model: { provider: 'local', model: bridge.name, endpoint: bridge.endpoint, effort: 'low',
      roles: roleControl ? [...settings.model.roles, ...(review ? ['review'] : [])] : ['chat', 'review'],
      ...(review && { overrides: { review: { model: bridge.name, effort: 'high' } } }) } } })
  const { data: configured } = await setModel(!roleControl)
  async function createAgent(template: typeof audit) {
    const { data } = await session.call('agent.create', {
      requestId: randomUUID(), templateId: template.id, name: template.name, role: template.role,
    })
    const agent = data.agents.find(a => a.templateId === template.id)
    assert.ok(agent)
    return agent
  }
  const auditor = await createAgent(audit)
  const writer = await createAgent(assistant)
  const { data: room } = await session.call('create', { kind: 'project', title: '文具领用单复核',
    agentIds: [auditor.id, writer.id], requestId: randomUUID() })
  conversationId = room.activeId!
  save('setup', { conversationId, original: settings.model, [roleControl ? 'initialLocal' : 'enabled']: configured.settings!.model,
    templates: [audit, assistant], agents: [auditor, writer], node: process.version })
  const plan = (steps: Input[]) => ({ conversationId, requestId: randomUUID(), steps })
  const submit = async (key: string, input: Input) => {
    save('steps/' + key + '-plan', input)
    return session.call('project.plan', input)
  }
  if (roleControl) {
    assert.deepEqual(configured.settings!.model.roles, settings.model.roles)
    const gate = { id: 'allocation', assigneeId: auditor.id,
      title: '审查文具盘点的分工。A 项清点文具柜第 1 至 10 层，B 项清点第 11 至 20 层，分别交本段清单。请用一句话说明两项是否重复，并给出依据。' }
    const follow = (id: string, title: string) => ({ id, title, assigneeId: auditor.id, dependsOn: [gate.id] })
    const repeated = Array.from({ length: 11 }, (_, i) =>
      follow('stock-' + (i + 1), '核对第 1 至 10 层的文具库存，汇总蓝笔数量并提交一份明细。'))
    const margin = manual ? Array.from({ length: 10 }, (_, i) =>
      follow('clip-' + (i + 1), '核对第 1 至 10 层的文具库存，汇总回形针盒数并提交一份明细。')) : []
    await submit('01-off', plan([gate, ...repeated, ...margin]))
    await drain()
    const off = await until(s => tasks(s).find(t => t.id === gate.id)?.status === 'submitted')
    const hostsBefore = host.mock.callCount()
    const before = { tasks: tasks(off), records: records(off), issued: packets.length, wakes: hostsBefore,
      inspections: reviewer.mock.callCount(), observedAt: new Date().toISOString() }
    save('steps/01-off', before)
    assert.equal(before.tasks.length, 12 + margin.length)
    assert.equal(before.wakes, 1)
    assert.equal(before.inspections, 0)
    assert.equal(before.records.length, 0)
    assert.equal(before.issued, 1)
    assert.ok(system(packets[0]).includes(audit.instructions))
    let otherId = ''
    const other = (s: AppState) => ({
      tasks: s.projects.find(p => p.conversationId === otherId)!.tasks,
      records: s.records.filter(r => r.action === '任务审查' && r.project === otherId),
    })
    if (manual) {
      const { data } = await session.call('create', { kind: 'project', title: '第二项目的采购单',
        agentIds: [writer.id], requestId: randomUUID() })
      otherId = data.activeId!
      const source = { id: 'supply', title: '采购单列出 4 包和 5 包打印纸，请只给合计包数。', assigneeId: writer.id }
      const others = Array.from({ length: 11 }, (_, i) => ({ id: 'paper-' + i,
        title: '按打印纸采购包数整理入库记录。', assigneeId: writer.id, dependsOn: [source.id] }))
      await submit('01-neighbor', { conversationId: otherId, requestId: randomUUID(), steps: [source, ...others] })
      await drain()
      const ready = await until(s => other(s).tasks.find(t => t.id === source.id)?.status === 'submitted')
      save('steps/01-neighbor', { conversationId: otherId, ...other(ready) })
      assert.equal(other(ready).tasks.length, 12)
      assert.equal(reviewer.mock.callCount(), 0)
      assert.equal(other(ready).records.length, 0)
      await session.call('open', { conversationId })
    }
    const beforeEnabled = host.mock.callCount()
    const { data: on } = await setModel(true)
    await drain()
    const saved = await state()
    save('steps/02-on', { settings: on.settings!.model, records: records(saved),
      issued: packets.length, wakes: host.mock.callCount(), inspections: reviewer.mock.callCount() })
    assert.equal(host.mock.callCount(), beforeEnabled)
    assert.equal(reviewer.mock.callCount(), 0)
    assert.equal(packets.length, manual ? 2 : 1)
    const selection = { conversationId, confirmed: true, requestId: randomUUID() }
    let launched: Promise<unknown> | undefined
    let rejected: unknown
    if (manual) {
      save('steps/03-selected', { command, selection })
      const deadline = Date.now() + 30_000
      launched = session.call(command, selection).then(out => out.result, error => { rejected = error })
      while (!reviews().length && !rejected && !transportError && Date.now() < deadline) await delay(100)
      if (rejected || transportError) throw rejected ?? transportError
      assert.equal(reviews().length, 1, '未收到针对选中项目的请求')
    } else {
      await submit('03-other', plan([follow('labels', '列出文具柜需要补印的标签。')]))
      await until(() => reviews().length === 1)
    }
    checkRequest(repeated.map(t => t.id))
    const pending = manual ? saved : await state()
    const active = snapshot('03-pending', pending)
    assert.deepEqual(active.counts, manual ? [1, 10, 11] : [1, 1, 11])
    assert.equal(active.reports.length, 0)
    await drain()
    const accepted = await launched
    if (rejected) throw rejected
    const final = await state()
    const reported = snapshot('04-reported', final)
    assert.deepEqual(reported.scheduled, active.scheduled)
    assert.deepEqual(tasks(final), tasks(pending))
    assert.equal(reported.reports.length, 1)
    assert.equal(records(final).length, 1)
    assert.ok(reported.reports[0].suspects.length > 0)
    assert.ok(records(final)[0].status.includes(reported.reports[0].reason))
    assert.ok(!final.messages.some(m => m.text.includes(reported.reports[0].reason)))
    if (manual) {
      const replay = await session.call(command, selection)
      await drain()
      const after = await state()
      save('steps/05-replayed', { accepted, replay: replay.result, tasks: tasks(after), records: records(after),
        other: other(after), inspectedRounds: reviewer.mock.calls.map(c => c.arguments[1]),
        issued: packets.length, reviewCalls: reviews().length })
      assert.deepEqual(tasks(after), tasks(final))
      assert.deepEqual(records(after), records(final))
      assert.deepEqual(other(after), other(saved))
      assert.ok(reviewer.mock.calls.every(c => c.arguments[1] === conversationId))
    }
    assert.equal(packets.length, manual ? 3 : 2)
    assert.equal(bridge.receipts.length, packets.length)
    const review = reviews()[0]
    save('bindings', { defaultReviewEnabled: settings.model.roles.includes('review'),
      manualHasAuditTemplate: system(packets[0]).includes(audit.instructions),
      automaticHasAuditTemplate: system(review).includes(audit.instructions),
      automaticUsesReadOnlyReview: system(review).includes('只读核查同一轮的任务') })
    return
  }
  const common = { object: '文具领用单 L-17', version: 'V3', period: '三月', operation: '复算领用量', output: '差异说明' }
  const same = (i: number) => ({
    id: 'pen-' + String(i).padStart(2, '0'), assigneeId: i === 1 ? auditor.id : writer.id,
    title: (i % 2 ? '核对' : '复算') + '三月文具领用单 L-17 的 V3 版。蓝笔领用 8 支和 7 支，表尾写 16 支。请用一句话列出实算合计和表尾差异。',
    comparison: common,
  })
  const ten = plan(Array.from({ length: 10 }, (_, i) => same(i + 1)))
  await submit('01-ten', ten)
  await drain()
  await session.call('project.plan', ten)
  const candidates = await until(s => tasks(s).length === 10 && tasks(s).every(t => t.status === 'submitted'))
  assert.deepEqual(snapshot('01-ten', candidates).counts, [10])
  assert.equal(reviews().length, 0)
  assert.equal(records(candidates).length, 0)
  const deliveries = []
  for (const task of tasks(candidates)) {
    assert.match(task.text!, /15/)
    const op = { conversationId, taskId: task.id, version: task.version }
    await session.call('project.accept', { ...op, requestId: randomUUID() })
    const filename = task.id + '.md'
    await session.call('project.deliver', { ...op, filename, backup: false, requestId: randomUUID() })
    const content = readFileSync(join(settings.workspace, filename), 'utf8')
    assert.equal(content, task.text)
    deliveries.push({ ...op, filename, content, digest: fingerprint(content) })
  }
  save('deliveries', deliveries)
  const finished = await state()
  assert.ok(tasks(finished).every(t => t.status === 'delivered'))
  assert.deepEqual(snapshot('02-delivered', finished).counts, [10])
  assert.equal(reviews().length, 0)
  const eleven = plan([same(11)])
  await submit('03-eleven', eleven)
  const pending = await until(s => tasks(s).find(t => t.id === 'pen-11')?.status === 'submitted' && reviews().length > 0)
  const before = snapshot('03-pending', pending)
  assert.deepEqual(before.counts, [11])
  assert.equal(records(pending).length, 0, '先代答普通任务，待 03-pending 留证后再提交审查答复')
  checkRequest([...ten.steps, ...eleven.steps].map(t => String(t.id)))
  await drain()
  const reported = await state()
  const after = snapshot('04-reported', reported)
  assert.deepEqual(after.scheduled, before.scheduled)
  assert.deepEqual(tasks(reported), tasks(pending))
  assert.equal(reviews().length, 1)
  assert.equal(after.reports.length, 1)
  assert.ok(after.reports[0].suspects.length > 0)
  assert.equal(records(reported).length, 1)
  assert.ok(records(reported)[0].status.includes(after.reports[0].reason))
  assert.ok(!reported.messages.some(m => m.text.includes(after.reports[0].reason)))
  await session.call('project.plan', eleven)
  await drain()
  const retransmitted = await state()
  assert.deepEqual(snapshot('05-replayed', retransmitted).scheduled, after.scheduled)
  assert.deepEqual(records(retransmitted), records(reported))

  // These plans await the same, still unaccepted source. They enter the real
  // scheduler and inspector without spawning unrelated execution requests.
  const segment = (id: string, first: number, independentResult?: string) => ({
    id, title: '复核文具出库表中的数量，提交差异清单。', assigneeId: auditor.id, dependsOn: ['pen-11'],
    comparison: { ...common, object: '文具出库明细', range: { first, last: first + 99 },
      ...(independentResult && { division: { independentResult } }) },
  })
  const split = Array.from({ length: 12 }, (_, i) => segment('split-' + i, 301 + i * 100))
  const independent = Array.from({ length: 12 }, (_, i) => segment('check-' + i, 1601, '独立签核底稿 ' + (i + 1)))
  await submit('06-divided', plan([...split, ...independent]))
  await drain()
  const divided = await state()
  const isolated = snapshot('06-divided', divided)
  assert.equal(isolated.scheduled.length, 35)
  assert.deepEqual(isolated.groups, after.groups)
  assert.equal(reviews().length, 1)
  const a = Array.from({ length: 6 }, (_, i) => segment('left-' + i, 1))
  const b = Array.from({ length: 5 }, (_, i) => segment('right-' + i, 100))
  await submit('07-overlap', plan([...a, ...b]))
  await drain()
  const overlap = await state()
  const separate = snapshot('07-overlap', overlap)
  assert.deepEqual(separate.counts, [5, 6, 11])
  for (const set of [a, b]) {
    const group = separate.groups.find(g => g.items.length === set.length)!
    assert.deepEqual(group.items.map(t => t.id).sort(), set.map(t => t.id).sort())
  }
  assert.deepEqual(records(overlap), records(reported))
  assert.equal(reviews().length, 1)
  const extra = Array.from({ length: 5 }, (_, i) => segment('added-' + i, 1))
  await submit('08-matching', plan(extra))
  await until(() => reviews().length === 2)
  checkRequest([...a, ...extra].map(t => t.id))
  const inspecting = await state()
  const next = snapshot('08-matching', inspecting)
  assert.deepEqual(next.counts, [5, 11, 11])
  await drain()
  const final = await state()
  const last = snapshot('09-final', final)
  assert.equal(last.scheduled.length, 51)
  assert.deepEqual(last.scheduled, next.scheduled)
  assert.deepEqual(tasks(final), tasks(inspecting))
  assert.equal(last.reports.length, 2)
  assert.equal(records(final).length, 2)
  assert.equal(reviews().length, 2)
  for (const report of last.reports) {
    assert.equal(report.count, 11)
    assert.ok(report.suspects.length && records(final).some(row => row.status.includes(report.reason)))
    assert.ok(!final.messages.some(m => m.text.includes(report.reason)))
  }
  assert.equal(packets.length, bridge.receipts.length)
  assert.equal(packets.length, readdirSync(join(dir, 'answers')).length)
  for (const receipt of bridge.receipts) {
    const file = receipt.role + '-' + receipt.ref.slice(0, 16) + '.md'
    assert.equal(fingerprint(readFileSync(join(dir, 'answers', file))), bridge.captureHash(receipt.ref))
  }
  const bindings = packets.map((p, i) => ({ number: i + 1, effort: p.reasoning_effort,
    hasAuditTemplate: system(p).includes(audit.instructions),
    hasAssistantTemplate: system(p).includes(assistant.instructions),
    hasReadOnlyReview: system(p).includes('只读核查同一轮的任务'), tools: p.tools?.length ?? 0 }))
  save('bindings', { defaultReviewEnabled: settings.model.roles.includes('review'), bindings })
  assert.ok(bindings.some(b => b.hasAuditTemplate))
  assert.ok(bindings.some(b => b.hasAssistantTemplate))
  assert.ok(bindings.filter(b => b.effort === 'high').every(b => b.hasReadOnlyReview))
}
let passed = false
let failure: string | undefined
try {
  await run()
  passed = true
} catch (error) {
  failure = error instanceof Error ? error.message : String(error)
  throw error
} finally {
  bridge.close()
  await session.close()
  db.close()
  mock.restoreAll()
  privateHome.remove()
  save('summary', { passed, failure, steps, requests: packets.length, receipts: bridge.receipts.length,
    automaticReviewRequests: reviews().length, finishedAt: new Date().toISOString() })
  console.log(dir, { passed, failure })
}
