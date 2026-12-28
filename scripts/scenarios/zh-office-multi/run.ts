import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import type { AppState, Input } from '../../../src/shared/api.ts'
import { writeNew } from '../../review/bridge.ts'
import { RoleQueue } from '../roles/index.ts'
import { cases, prompt, type Scenario } from './cases.ts'
import { root, snapshot } from './freeze.ts'
import { grade, filename, type Turn, type Packet } from './score.ts'

delete process.env.MAXFO_VECTORS_FILE
globalThis.fetch = async () => { throw new Error('禁止网络传输') }
const plan = snapshot()
assert.equal(cases.length, 6)
mkdirSync(root, { recursive: true })
const batch = mkdtempSync(join(root, 'run-'))
const queues = plan.scenarios.map(s => new RoleQueue(String(s.slot), batch))
writeNew(join(batch, 'frozen.json'), { startedAt: new Date().toISOString(), node: process.version,
  ...plan, folders: queues.map(q => basename(q.directory)) })

function business(state: AppState) {
  const { projects, outbox, todos, skills, knowledge, memories } = state
  return { projects, outbox, todos, skills, knowledge, memories, deliveries: readdirSync(state.settings!.workspace) }
}
async function run(item: Scenario, queue: RoleQueue) {
  const packets: Packet[] = [], turns: Turn[] = []
  const write = (file: string, value: unknown) => writeNew(join(queue.directory, file), value)
  using home = mkdtempDisposableSync(join(queue.directory, 'temp-'))
  const db = new SqliteStore()
  const config = installation(home.path, 'embedded')
  config.modelPort = {
    timeoutMs: queue.timeoutMs,
    fetch: async (url, init) => {
      const { messages, tools } = JSON.parse(String(init?.body))
      packets.push({ messages, tools })
      return queue.fetch(url, init)
    },
  }
  const session = new Session(config, createCloud(db))
  async function call(action: string, input: Input = {}) {
    const { data } = await session.call(action, { requestId: randomUUID(), ...input })
    queue.observe(data)
    return data
  }
  try {
    const initial = await call('register', { username: '新表试用', password: randomUUID() })
    const settings = initial.settings!
    await call('settings.save', { settings: { ...settings, model: { ...settings.model, provider: 'local',
      roles: ['chat'], endpoint: queue.endpoint, model: queue.model } } })
    const template = initial.templates?.find(d => d.id === item.template)
    assert.ok(template && !initial.agents.length)
    const desk = await call('agent.create', { templateId: item.template, role: template.role, name: template.name })
    const conversationId = desk.activeId
    const room = desk.conversations.find(r => r.id === conversationId)
    const actor = desk.agents.find(a => a.id === room?.agentIds[0])
    assert.ok(actor && actor.ownerId === initial.session!.accountId && actor.templateId === item.template)
    assert.ok(!actor.manager && !actor.shared && room?.kind === 'ai')
    const baseline = business(desk)
    write('desk.json', { actorId: actor.id, accountId: actor.ownerId, template: actor.templateId, conversationId, baseline })
    const failed: number[] = []
    for (const t of [0, 1]) {
      const firstRequest = packets.length + 1
      const text = prompt(item, t)
      const attachment = { name: filename(item), base64: Buffer.from(item.csv[t]).toString('base64') }
      const sent = await call('send', { text, conversationId, attachment })
      const source = sent.messages.findLast(m => m.mine && m.text === text && m.conversationId === conversationId)
      assert.ok(source?.attachment && source.attachment.name === attachment.name)
      const end = Date.now() + queue.timeoutMs
      for (;;) {
        const state = await call('state')
        const answers = state.messages.filter(m => m.replyTo === source.id && m.status === 'sent')
        if (answers.length) {
          assert.equal(answers.length, 1)
          const [reply] = answers
          assert.ok(reply.agentId === actor.id && reply.conversationId === conversationId)
          const observed = business(state)
          turns.push({ sourceId: source.id, attachmentId: source.attachment.id, replyId: reply.id, reply: reply.text,
            firstRequest, lastRequest: packets.length, unchanged: isDeepStrictEqual(observed, baseline) })
          const result = grade(item, turns, packets)
          write('turn-' + (t + 1) + '.json', { ...turns.at(-1), observed, result })
          if (!result.passed) failed.push(t + 1)
          break
        }
        if (state.notice) assert.fail(state.notice)
        assert.ok(Date.now() < end, '未收到本轮桌面答复')
        await delay(400)
      }
    }
    assert.ok(!failed.length, '未通过的轮次 ' + failed.join('、'))
  } finally {
    try { await session.close() } finally { db.close() }
  }
}

const results = await Promise.allSettled(queues.map((q, i) => q.grade(() => run(cases[i], q))))
const done = results.map((r, i) => ({ number: i + 1, passed: r.status === 'fulfilled',
  error: r.status === 'rejected' ? String(r.reason) : undefined }))
writeNew(join(batch, 'results.json'), done)
console.log(batch, done)
if (!done.every(d => d.passed)) process.exitCode = 1
