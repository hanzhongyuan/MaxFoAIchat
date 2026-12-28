import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import type { AppState, Input } from '../../../src/shared/api.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { RoleQueue } from '../roles/index.ts'
import { cases, expected, prompt } from './cases.ts'
import { gradeTurn, type Packet, type Turn } from './score.ts'

delete process.env.MAXFO_VECTORS_FILE
const index = cases.findIndex(c => c.id === process.argv[2])
assert.ok(process.argv.length === 3 && index >= 0, '指定一个模板 ' + cases.map(c => c.id).join(' | '))
const item = cases[index]
// RoleQueue has three local slot numbers. The unique office identifier is the
// template and random directory together, never the slot alone.
const queue = new RoleQueue(String(index % 3 + 1), resolve('artifacts/office', item.id))
const write = (file: string, value: unknown) => writeNew(join(queue.directory, file), value)
const files = ['cases.ts', 'run.ts', 'score.ts', 'README.md', '../roles/index.ts', '../../../src/app/defaults/index.ts']
write('frozen.json', {
  startedAt: new Date().toISOString(), node: process.version, template: item.id, title: item.title,
  digests: Object.fromEntries(files.map(p => [p, fingerprint(readFileSync(join(import.meta.dirname, p), 'utf8'))])),
  turns: [0, 1].map(t => ({ text: prompt(item, t), name: item.filename, source: item.sources[t], expected: expected(item, t) })),
})

const packets: Packet[] = []
const turns: Turn[] = []
const grades: ReturnType<typeof gradeTurn>[] = []
function business(state: AppState) {
  const { projects, outbox, todos, skills, knowledge, memories } = state
  return { projects, outbox, todos, skills, knowledge, memories, deliveries: readdirSync(state.settings!.workspace) }
}
await queue.grade(async () => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? resolve('.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  using dir = mkdtempDisposableSync(join(root, 'maxfo-office-'))
  const db = new SqliteStore()
  const config = installation(realpathSync.native(dir.path), 'embedded')
  config.modelPort = {
    timeoutMs: queue.timeoutMs,
    fetch: async (url, init) => {
      const { messages, tools } = JSON.parse(String(init?.body))
      packets.push({ messages, tools })
      return queue.fetch(url, init)
    },
  }
  const session = new Session(config, createCloud(db))
  async function run(action: string, input: Input = {}) {
    const { data } = await session.call(action, { requestId: randomUUID(), ...input })
    queue.observe(data)
    return data
  }
  try {
    const initial = await run('register', { username: '办公试用', password: randomUUID() })
    const settings = initial.settings!
    await run('settings.save', { settings: { ...settings, model: { ...settings.model, provider: 'local',
      roles: ['chat'], endpoint: queue.endpoint, model: queue.model } } })
    const template = initial.templates?.find(d => d.id === item.id)
    assert.ok(template && initial.agents.length === 0)
    const created = await run('agent.create', { templateId: item.id, role: template.role, name: template.name })
    const conversationId = created.activeId
    const room = created.conversations.find(r => r.id === conversationId)
    const actor = created.agents.find(a => a.id === room?.agentIds[0])
    assert.ok(actor && actor.ownerId === initial.session!.accountId && actor.templateId === item.id)
    assert.ok(!actor.manager && !actor.shared && room?.kind === 'ai')
    const baseline = business(created)
    write('desk.json', { actorId: actor.id, accountId: actor.ownerId, templateId: actor.templateId, conversationId, baseline })
    for (const turn of [0, 1]) {
      const firstRequest = packets.length + 1
      const text = prompt(item, turn)
      const attachment = { name: item.filename, base64: Buffer.from(item.sources[turn]).toString('base64') }
      const sent = await run('send', { text, conversationId, attachment })
      const source = sent.messages.findLast(m => m.mine && m.text === text && m.conversationId === conversationId)
      assert.ok(source?.attachment && source.attachment.name === item.filename)
      const end = Date.now() + queue.timeoutMs
      for (;;) {
        const state = await run('state')
        const answers = state.messages.filter(m => m.replyTo === source.id && m.status === 'sent')
        if (answers.length) {
          assert.equal(answers.length, 1)
          const [answer] = answers
          assert.ok(answer.agentId === actor.id && answer.conversationId === conversationId)
          const observed = business(state)
          turns.push({ sourceId: source.id, attachmentId: source.attachment.id, replyId: answer.id, reply: answer.text,
            firstRequest, lastRequest: packets.length, unchanged: isDeepStrictEqual(observed, baseline) })
          const grade = gradeTurn(item, turns, packets)
          grades.push(grade)
          write('turn-' + (turn + 1) + '.json', { ...turns.at(-1), observed, grade })
          break
        }
        if (state.notice) assert.fail(state.notice)
        assert.ok(Date.now() < end, '未收到本轮桌面答复')
        await delay(250)
      }
    }
    const failed = grades.filter(g => !g.passed).map(g => g.turn)
    assert.ok(!failed.length, '没有通过所有判据，详见 turn-' + failed.join('、') + '.json')
  } finally {
    try { await session.close() } finally { db.close() }
  }
})
