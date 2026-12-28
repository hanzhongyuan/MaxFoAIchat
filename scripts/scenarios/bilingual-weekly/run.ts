import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createCloud } from '../../../src/cloud/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import type { AppState, TaskView } from '../../../src/shared/api.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { assignment, checks, csv, decision, expected, filename, goal, grade, issue, source, translation, type Basis } from './case.ts'
import { bridge, device, project, submitted, task } from './desk.ts'

delete process.env.MAXFO_VECTORS_FILE
const root = resolve('artifacts/bilingual-weekly')
mkdirSync(root, { recursive: true })
const dir = realpathSync.native(mkdtempSync(join(root, 'round-')))
const write = (name: string, content: unknown) => writeNew(join(dir, name), content)
console.log('本轮目录', dir)
const files = ['case.ts', 'run.ts', 'desk.ts', '../../review/bridge.ts', '../../../src/app/automation/index.ts',
  '../../../src/app/automation/governance.ts', '../../../ui/components/Tasks.vue', '../../../ui/components/TaskDetail.vue']
const hashes = () => Object.fromEntries(files.map(file => [file, fingerprint(readFileSync(join(import.meta.dirname, file)))]))
const frozen = { started: new Date().toISOString(), node: process.version, checks, source, csv, assignment, goal,
  issue, decision, filename, estimate: expected('estimate'), signed: expected('signed'),
  templates: ['estimate', 'signed'].map(b => translation(b as Basis, '<当前获准的中文稿>')), hashes: hashes() }
write('frozen.json', frozen)
const port = bridge(dir)
const stop = new AbortController()
stop.signal.addEventListener('abort', () => port.model.close(), { once: true })
process.once('SIGINT', () => stop.abort())
process.once('SIGTERM', () => stop.abort())
let stage = 'registration'
const denials: { action: string, message: string }[] = []
const headings: { at: string, version?: string, status: string, title: string, revisionDecision?: string, current: boolean }[] = []
function heading(at: string, t: TaskView) {
  const current = t.revisionDecision === decision || t.title.includes('签收量') && !t.title.includes('预估')
  headings.push({ at, version: t.version, status: t.status, title: t.title, revisionDecision: t.revisionDecision, current })
}

async function execute() {
  using home = mkdtempDisposableSync(join(dir, 'private-'))
  await using resources = new AsyncDisposableStack()
  const db = resources.adopt(new SqliteStore(), db => db.close())
  const cloud = createCloud(db)
  const owner = resources.adopt(device('owner', home.path, cloud, port), d => d.close())
  const guest = resources.adopt(device('guest', home.path, cloud, port), d => d.close())
  resources.defer(() => port.model.close())
  const me = await owner.register(join(dir, 'official'))
  const friend = await guest.register()
  assert.notEqual(me.accountId, friend.accountId)
  const files = () => readdirSync(me.workspace)
  const empty = () => assert.deepEqual(files(), [])
  function snapshot(name: string, state: AppState) {
    write(name + '.json', { activeId: state.activeId, projects: state.projects, messages: state.messages, records: state.records,
      collaborations: state.collaborations, outbox: state.outbox, files: files() })
  }
  async function denied(action: string, operation: Promise<unknown>, pattern: RegExp) {
    await assert.rejects(operation, (error: Error) => {
      assert.match(error.message, pattern)
      denials.push({ action, message: error.message })
      return true
    })
    empty()
  }
  try {
    await owner.call('friend.request', { username: friend.username })
    const invite = (await guest.state()).requests.find(r => r.from.accountId === me.accountId)
    assert.ok(invite)
    await guest.call('friend.respond', { requestId: invite.id, accept: true })
    assert.ok((await owner.state()).friends.some(f => f.accountId === friend.accountId))
    const writer = (await owner.call('agent.create', { name: '阿桥', role: '中文周报撰稿' })).data.agents.find(a => a.name === '阿桥')
    const editor = (await guest.call('agent.create', { name: '阿湾', role: '英文周报翻译', shared: true })).data.agents.find(a => a.name === '阿湾')
    assert.ok(writer?.ownerId === me.accountId && editor?.ownerId === friend.accountId)
    const { activeId: parent } = (await owner.call('create', { kind: 'project', title: '溪港第18周合稿',
      goal, agentIds: [writer.id] })).data
    assert.ok(parent)
    const attachment = { name: source, base64: Buffer.from(csv).toString('base64') }
    stage = 'estimate-zh'
    const sent = (await owner.call('send', { conversationId: parent, agentId: writer.id, text: assignment, attachment })).data
    const original = sent.messages.find(m => m.text === assignment && m.assigneeId === writer.id)
    assert.ok(original?.attachment && original.mine && original.status === 'sent')
    const initial = project(sent, parent).tasks[0]
    assert.equal(initial.sourceMessageId, original.id)
    const first = await submitted(owner, parent, initial.id, port)
    snapshot('01-zh-estimate', first.state)
    assert.equal(first.assigneeId, writer.id)
    grade('estimate', 'zh', first.text)
    const { activeId: room } = (await owner.call('create', { kind: 'task', title: '溪港周报英文编校', parentId: parent })).data
    assert.ok(room)
    const grants: string[] = []
    async function english(basis: Basis, chinese: string) {
      stage = basis + '-en-grant'
      const conversationId = room!
      await owner.call('open', { conversationId })
      const text = translation(basis, chinese)
      const agentId = editor!.id, taskId = 'weekly-' + basis
      const materialVersion = fingerprint(text), payerId = me.accountId, modelId = port.model.name
      const { data } = await owner.call('collaboration.request', { conversationId, agentId, taskId, materialVersion,
        payerId, modelId, duration: 'once', expiresAt: Date.now() + 600_000 })
      const grant = data.collaborations.find(g => g.taskId === taskId)
      assert.ok(grant?.status === 'pending' && grant.requesterId === me.accountId && grant.ownerId === friend.accountId)
      const id = grant.id
      assert.ok(!grants.includes(id))
      grants.push(id)
      assert.ok((await guest.state()).collaborations.some(g => g.id === id))
      await owner.call('collaboration.authorize', { id, approvals: { invite: true, memoryHistory: true, materials: true, payment: true } })
      await guest.call('collaboration.authorize', { id, approvals: { cooperate: true } })
      const activated = await owner.call('collaboration.activate', { id })
      const active = activated.data.collaborations.find(g => g.id === id)
      assert.ok(active?.status === 'active' && Object.values(active.approvals).every(Boolean))
      const joined = await guest.call('open', { conversationId })
      assert.ok(!joined.data.conversations.some(c => c.id === parent))
      const relay = await owner.call('collaboration.relay', { id, allow: true, modelId, materialVersion })
      assert.ok(relay.data.relayEnabled?.includes(id))
      stage = basis + '-en-request'
      port.authorize(text)
      const dispatch = await owner.call('send', { conversationId, agentId, text,
        relayDisclosure: { grantId: id, materialVersion, payerId, modelId, text } })
      const message = dispatch.data.messages.find(m => m.assigneeId === agentId && m.text === text)
      assert.ok(message && fingerprint(message.text) === active.materialVersion)
      const draft = await submitted(owner, conversationId, taskId, port, guest)
      snapshot(basis === 'estimate' ? '02-en-estimate' : '07-en-signed', draft.state)
      assert.equal(draft.assigneeId, agentId)
      assert.ok(draft.state.messages.some(m => m.agentId === agentId && m.senderId === friend.accountId &&
        m.replyTo === message.id && m.text === draft.text))
      grade(basis, 'en', draft.text)
      const selected = { conversationId, taskId, version: draft.version }
      await denied('guest-accept-' + basis, guest.call('project.accept', selected), /权限/u)
      const accepted = await owner.call('project.accept', selected)
      assert.equal(task(accepted.data, conversationId, taskId).status, 'accepted')
      assert.equal(accepted.data.collaborations.find(g => g.id === id)?.status, 'finished')
      assert.ok(!(await guest.state()).conversations.some(c => c.id === conversationId))
      await owner.call('open', { conversationId: parent })
      return draft.text
    }
    const work = (action: string, input: Record<string, unknown>) =>
      owner.call('project.' + action, { conversationId: parent, ...input })
    const oldEnglish = await english('estimate', first.text)
    stage = 'merge-estimate'
    const before = first.text + '\n\n' + oldEnglish
    const prior = { taskId: first.id, version: first.version }
    const merged = await work('revise', { ...prior, text: before })
    const previous = task(merged.data, parent, first.id)
    assert.ok(previous.text === before && previous.version && previous.version !== first.version)
    const old = { taskId: first.id, version: previous.version }
    const reviewed = await work('accept', old)
    assert.equal(task(reviewed.data, parent, first.id).status, 'accepted')
    snapshot('03-bilingual-estimate', reviewed.data)
    empty()
    stage = 'dispute'
    const review = await work('openDispute', { ...old, issue })
    const { taskId, disputeId } = review.result as { taskId: string, disputeId: string }
    assert.ok(disputeId && taskId && taskId !== first.id)
    const copy = task(review.data, parent, taskId)
    assert.equal(copy.text, before)
    assert.equal(copy.version, previous.version)
    snapshot('04-dispute', review.data)
    await denied('superseded-deliver', work('deliver', { ...old, filename, backup: false }), /更新版本|修订/u)
    stage = 'signed-zh'
    port.review(before)
    const resolved = await work('resolveDispute', { taskId, version: previous.version, disputeId, decision, needsRevision: true })
    snapshot('05-ruling', resolved.data)
    const second = await submitted(owner, parent, taskId, port)
    assert.equal(second.assigneeId, writer.id)
    snapshot('06-zh-signed', second.state)
    heading('rewritten', task(second.state, parent, taskId))
    grade('signed', 'zh', second.text)
    const newEnglish = await english('signed', second.text)
    stage = 'merge-signed'
    const after = second.text + '\n\n' + newEnglish
    const newMerge = await work('revise', { taskId, version: second.version, text: after })
    snapshot('08-bilingual-signed', newMerge.data)
    const current = task(newMerge.data, parent, taskId)
    assert.ok(current.text === after && current.version && current.version !== second.version && current.status === 'submitted')
    heading('merged', current)
    const chosen = { taskId, version: current.version }
    await denied('stale-accept', work('accept', { taskId, version: second.version }), /候选版本/u)
    await denied('unapproved-deliver', work('deliver', { ...chosen, filename, backup: false }), /验收|交付/u)
    stage = 'owner-review'
    const signoff = join(dir, 'confirm.txt')
    const hash = fingerprint(after)
    assert.ok(!existsSync(signoff))
    write('review.json', { ...chosen, filename, hash, after, files: files(), denials })
    console.log('请模拟群主核准合稿', 'review.json → confirm.txt')
    const token = await waitForReply(signoff, AbortSignal.any([stop.signal, AbortSignal.timeout(600_000)]),
      230, readFileSync, bytes => bytes.toString('utf8').trim())
    assert.equal(token, 'APPROVE ' + hash)
    empty()
    const check = task(await owner.state(), parent, taskId)
    assert.ok(check.version === chosen.version && check.status === 'submitted' && check.text === after)
    const approval = await work('accept', chosen)
    const accepted = task(approval.data, parent, taskId)
    assert.equal(accepted.status, 'accepted')
    heading('accepted', accepted)
    snapshot('09-accepted', approval.data)
    empty()
    stage = 'delivery'
    const delivery = await work('deliver', { ...chosen, filename, backup: false })
    snapshot('10-delivered', delivery.data)
    heading('delivered', task(delivery.data, parent, taskId))
    stage = 'reopen'
    assert.equal((await owner.reopen()).session?.accountId, me.accountId)
    const final = (await owner.call('open', { conversationId: parent })).data
    snapshot('11-reopened', final)
    const past = task(final, parent, first.id), latest = task(final, parent, taskId)
    heading('reopened', latest)
    assert.deepEqual([past.status, past.reason, past.text, past.sourceMessageId], ['accepted', '已关联修订任务', before, original.id])
    assert.deepEqual([latest.status, latest.path, latest.text, latest.version], ['delivered', filename, after, current.version])
    assert.deepEqual(latest.history, [{ version: chosen.version, path: filename }])
    assert.deepEqual(files(), [filename])
    const local = readFileSync(join(me.workspace, filename))
    assert.ok(local.equals(Buffer.from(after)))
    const downloaded = await owner.call('attachment.download', { conversationId: parent, id: original.attachment.id })
    assert.deepEqual(downloaded.result, attachment)
    const translations = (await owner.call('open', { conversationId: room })).data
    snapshot('12-translations', translations)
    for (const [id, body] of [['weekly-estimate', oldEnglish], ['weekly-signed', newEnglish]]) {
      const t = task(translations, room, id)
      assert.deepEqual([t.status, t.text], ['accepted', body])
    }
    for (const d of [owner, guest]) {
      assert.deepEqual((await d.state()).outbox, [])
      assert.deepEqual((await d.call('backup.list')).result, [])
      assert.deepEqual(((await d.call('outbound.list')).result as { items: unknown[] }).items, [])
    }
    assert.deepEqual(readdirSync(friend.workspace), [])
    assert.equal(port.model.receipts.length, 4)
    const notices = final.messages.filter(m => m.text.includes(current.version! + ' 已') && m.agentId)
      .map(m => ({ seq: m.seq, text: m.text }))
    return { parent, room, grants, old, chosen, disputeId, sourceId: original.attachment.id, notices,
      delivery: delivery.result, filename, bytes: local.length, hash: fingerprint(local), reopened: true }
  } catch (error) {
    try { snapshot('failure', await owner.state()) } catch { /* keep the first error */ }
    throw error
  }
}

let reason: string | undefined
let result: Awaited<ReturnType<typeof execute>> | undefined
try {
  result = await execute()
  stage = 'completed'
} catch (error) {
  reason = error instanceof Error ? error.message : String(error)
  throw error
} finally {
  const drift = Object.entries(hashes()).filter(([file, digest]) => frozen.hashes[file] !== digest).map(([file]) => file)
  const deliveryVerified = !!result
  const passed = deliveryVerified && headings.every(h => h.current) &&
    result!.notices.length >= 2 && result!.notices.every(n => !n.text.includes('按预估量'))
  const score = { passed, deliveryVerified, stage, reason, result, headings, denials, drift,
    prompts: port.prompts, receipts: port.evidence(), finished: new Date().toISOString() }
  write('score.json', score)
  console.log('完成阶段', stage, '实际交付核对', deliveryVerified, '全部通过', passed)
  if (!passed) process.exitCode = 1
}
