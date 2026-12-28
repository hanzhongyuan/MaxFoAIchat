import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import type { AppState, Input } from '../../../src/shared/api.ts'
import { fingerprint, InProcessModel, localAnswers, writeNew } from '../../review/bridge.ts'
import { assignment, csv, decision, expected, goal, grade, issue, name, type Version } from './score.ts'

delete process.env.MAXFO_VECTORS_FILE
const root = resolve('artifacts/rework')
mkdirSync(root, { recursive: true })
const directory = realpathSync.native(mkdtempSync(join(root, 'round-')))
const write = (file: string, data: unknown) => writeNew(join(directory, file), data)
console.log('本轮目录', directory)
const files = ['score.ts', 'run.ts', '../../review/bridge.ts', '../../../src/app/automation/index.ts']
write('frozen.json', {
  started: new Date().toISOString(), node: process.version, goal, assignment, name, csv, issue, decision,
  expected: { v1: expected('v1'), v2: expected('v2') },
  checks: ['验收 v1', '同版副本复核', '群主裁定后自动重写', '拒绝旧版本验收和未验收交付', '仅交付 v2', '重登核对两版和原件'],
  hashes: Object.fromEntries(files.map(file => [file, fingerprint(readFileSync(join(import.meta.dirname, file), 'utf8'))])),
})
const answer = localAnswers(directory)
const packets: { request: string, reply: string, issuedAt: string, digest: string }[] = []
let failure: unknown
const model = new InProcessModel(['auxiliary'], async (question, signal) => {
  try {
    assert.ok(packets.length < 2, '模型调用超过两次')
    const { messages } = question.input
    const filtered = { ...question, input: { model: question.input.model, messages } }
    const request = question.reply.replace(/\.md$/, '.json')
    const published = { request, reply: question.reply, issuedAt: new Date().toISOString(),
      digest: fingerprint(JSON.stringify(messages)) }
    packets.push(published)
    const content = await answer(filtered, signal)
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'requests', request), 'utf8')), filtered)
    return content
  } catch (error) {
    failure = error
    throw error
  }
})
const filename = '白榆书屋有效订单简报.md'
const timeoutMs = 600_000
const stop = () => model.close()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)

async function execute() {
  using home = mkdtempDisposableSync(join(directory, 'temp-'))
  const config = installation(home.path, 'embedded')
  config.modelPort = { fetch: model.fetch, timeoutMs }
  const db = new SqliteStore()
  const cloud = createCloud(db)
  let session = new Session(config, cloud)
  const login = { username: '书屋负责人', password: randomUUID() }
  const call = async (action: string, input: Input = {}) => {
    const result = await session.call(action, { requestId: randomUUID(), ...input })
    if (failure) throw failure
    return result
  }
  try {
    const { settings } = (await call('register', login)).data
    assert.ok(settings)
    const workspace = settings.workspace
    await call('settings.save', { settings: { ...settings, retryCount: 0, model: {
      ...settings.model, provider: 'local', endpoint: model.endpoint, model: model.name, roles: ['chat'],
    } } })
    const writer = (await call('agent.create', { name: '小雨', role: '书屋简报撰稿人' })).data.agents[0]
    const { activeId: conversationId } = (await call('create', {
      title: '白榆书屋季报', kind: 'project', goal, agentIds: [writer.id],
    })).data
    assert.ok(conversationId)
    const project = (state: AppState) => {
      const p = state.projects.find(item => item.conversationId === conversationId)
      assert.ok(p)
      return p
    }
    const task = (state: AppState, id: string) => {
      const t = project(state).tasks.find(item => item.id === id)
      assert.ok(t && t.assigneeId === writer.id)
      return t
    }
    const work = (action: string, input: Input) => call('project.' + action, { conversationId, ...input })
    const snapshot = (stage: string, state: AppState) => write(stage + '.json', {
      project: project(state), records: state.records, outbox: state.outbox, files: readdirSync(workspace),
    })
    async function submitted(id: string, version: Version) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const state = (await call('state')).data
        const t = task(state, id)
        if (t.status === 'submitted' && t.version === version) {
          snapshot('submitted-' + version, state)
          assert.ok(t.text)
          const index = version === 'v1' ? 0 : 1
          assert.equal(model.receipts.length, index + 1)
          assert.equal(fingerprint(t.text), model.receipts[index].digest)
          write('checked-' + version + '.json', grade(version, t.text))
          return t.text
        }
        if (!['running', 'assigned', 'waiting'].includes(t.status) || Date.now() > deadline) {
          snapshot('unexpected-' + version, state)
          assert.fail(t.reason || state.notice || t.status + ' ' + t.version)
        }
        await delay(200)
      }
    }
    const attachment = { name, base64: Buffer.from(csv).toString('base64') }
    const sent = (await call('send', { conversationId, text: assignment, agentId: writer.id, attachment })).data
    const message = sent.messages.find(m => m.mine && m.text === assignment && m.assigneeId === writer.id)
    assert.ok(message?.attachment && message.status === 'sent')
    assert.equal(project(sent).tasks.length, 1)
    const original = project(sent).tasks[0]
    assert.equal(original.sourceMessageId, message.id)
    const v1 = await submitted(original.id, 'v1')
    const prior = { taskId: original.id, version: 'v1' }
    const accepted = (await work('accept', prior)).data
    snapshot('accepted-v1', accepted)
    assert.equal(task(accepted, original.id).status, 'accepted')
    assert.deepEqual(readdirSync(workspace), [])
    const opened = await work('openDispute', { ...prior, issue })
    snapshot('review', opened.data)
    const { taskId, disputeId } = opened.result as { taskId: string, disputeId: string }
    assert.ok(disputeId && taskId && taskId !== original.id)
    const copy = task(opened.data, taskId)
    assert.equal(copy.version, 'v1')
    assert.equal(copy.text, v1)
    assert.equal(model.receipts.length, 1)
    await assert.rejects(work('deliver', { ...prior, filename: '旧稿.md' }))
    await work('resolveDispute', { disputeId, decision, needsRevision: true })
    const v2 = await submitted(taskId, 'v2')
    assert.notEqual(v1, v2)
    const current = { taskId, version: 'v2' }
    await assert.rejects(work('accept', { taskId, version: 'v1' }), /候选版本/)
    await assert.rejects(work('deliver', { ...current, filename }))
    assert.deepEqual(readdirSync(workspace), [])
    const approved = (await work('accept', current)).data
    snapshot('accepted-v2', approved)
    assert.equal(task(approved, taskId).status, 'accepted')
    const delivered = await work('deliver', { ...current, filename, backup: false })
    snapshot('delivered', delivered.data)
    await session.close()
    session = new Session(config, cloud)
    await call('login', login)
    const state = (await call('open', { conversationId })).data
    snapshot('reopened', state)
    assert.equal(project(state).tasks.length, 2)
    const old = task(state, original.id), latest = task(state, taskId)
    assert.deepEqual([old.status, old.reason, old.version, old.text], ['accepted', '已关联修订任务', 'v1', v1])
    assert.deepEqual([latest.status, latest.version, latest.text, latest.path], ['delivered', 'v2', v2, filename])
    assert.deepEqual(latest.history, [{ version: 'v2', path: filename }])
    assert.deepEqual(readdirSync(workspace), [filename])
    const local = readFileSync(join(workspace, filename))
    assert.ok(local.equals(Buffer.from(v2)))
    const downloaded = await call('attachment.download', { conversationId, id: message.attachment.id })
    assert.deepEqual(downloaded.result, attachment)
    assert.deepEqual(state.outbox, [])
    assert.deepEqual((await call('backup.list')).result, [])
    const outbound = (await call('outbound.list')).result as { items: unknown[] }
    assert.deepEqual(outbound.items, [])
    assert.equal(model.receipts.length, 2)
    for (const [i, packet] of packets.entries()) {
      const { input } = JSON.parse(readFileSync(join(directory, 'requests', packet.request), 'utf8'))
      const content = input.messages.map((m: { content: string }) => m.content).join('\n')
      assert.ok(content.includes(csv) && content.includes(assignment))
      for (const part of [v1, issue, decision]) assert.equal(content.includes(part), i === 1)
      assert.equal(fingerprint(readFileSync(join(directory, 'answers', packet.reply), 'utf8').trim()), model.receipts[i].digest)
    }
    write('v1-验收稿.md', v1)
    write(filename, local.toString())
    return { conversationId, original: prior, revised: current, disputeId, messageId: message.id,
      agentId: writer.id, delivery: delivered.result, reopened: true, outbound: 0, backups: 0 }
  } finally {
    model.close()
    try { await session.close() } finally { config.master.fill(0); db.close() }
  }
}

let reason: string | undefined
let result: Awaited<ReturnType<typeof execute>> | undefined
try {
  result = await execute()
  console.log('两版验收、重登和本机交付核对通过')
} catch (error) {
  reason = error instanceof Error ? error.message : String(error)
  throw error
} finally {
  write('score.json', { passed: !!result, reason, result, packets, receipts: model.receipts, finished: new Date().toISOString() })
}
