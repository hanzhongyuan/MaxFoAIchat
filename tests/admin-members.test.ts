import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import type { PlainMessage } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import type { HostControl } from '../src/host/control.ts'
import { ProjectInbox } from '../src/host/project-inbox.ts'
import type { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent } from '../src/shared/api.ts'

// The host supplies authenticated rows. These fakes exercise boundaries that
// cannot all occur simultaneously in the two-session transport scenario.
function fixture(t: TestContext) {
  const store = new SqliteStore()
  const room = {
    id: 'report', kind: 'project', title: '原目标', ownerId: 'owner', managerId: 'mgr', managerGeneration: 1,
    membershipId: 'seat-a', revision: 1, lastSeq: 0, memberIds: ['owner', 'a', 'b', 'proxy'],
    members: [{ accountId: 'owner', username: '群主' }, { accountId: 'a', username: '小林' },
      { accountId: 'b', username: '小林' }, { accountId: 'proxy', username: '代席', asAgentId: 'foreign' }],
    agentIds: ['mgr', 'writer', 'foreign'],
  } as ConversationView
  const roster: Agent[] = room.agentIds.map(id => ({
    id, name: id === 'writer' ? '小程' : id, manager: id === 'mgr', ownerId: id === 'foreign' ? 'proxy' : 'owner',
    role: id, shared: id === 'foreign', ownerName: id === 'foreign' ? '代席' : '群主',
  }))
  const rows: PlainMessage[] = []
  const state = { live: true, allowed: true, cursor: Infinity, now: 0, calls: 0, pages: 0, models: 0,
    authorize: async () => true }
  const control = { status: () => ({ canRun: state.allowed }) } as unknown as HostControl
  const rooms = {
    accountId: 'owner', state: { conversations: [room], agents: roster },
    client: {
      session: { accountId: 'owner' },
      cursor: () => Math.min(room.lastSeq, state.cursor),
      page(r: ConversationView, before: number, count: number) {
        assert.equal(r, room)
        assert.ok(count > 0 && count <= 500)
        state.pages++
        return { messages: rows.slice(before - count - 1, before - 1) }
      },
    },
  } as unknown as Rooms
  const sent: { text: string, by?: string, replyTo?: string }[] = []
  let inbox: ProjectInbox
  const app = new ProjectAutomation(store, {
    accountId: 'owner', now: () => state.now, workspace: '',
    authorize: async (_, action) => {
      assert.equal(action, 'dispatch')
      state.calls++
      return state.authorize()
    },
    publicScope: id => inbox.scope(id),
    generate: async () => { state.models++; return '不应调用' },
    post: async (id, text, by, clientId, replyTo) => {
      assert.equal(id, room.id)
      sent.push({ text, by, replyTo })
      return { id: 'post-' + sent.length, clientId: clientId! }
    },
  })
  inbox = new ProjectInbox(rooms, control, app, () => state.live)
  app.ensure({ ...room, draft: '', lastText: '', lastAt: 0 }, roster)
  const service = new ProjectService(store)
  const group = () => service.getGroup(room.id)
  t.after(() => {
    try {
      assert.equal(state.models, 0)
      assert.equal(group().goal, '原目标')
      assert.deepEqual(group().tasks, [])
      assert.deepEqual(group().goals, [])
    } finally { app.stop(); store.close() }
  })
  const push = (id: string, text: string, extra: Partial<PlainMessage> = {}) => {
    rows.push({ id, text, senderId: 'a', senderName: '小林', createdAt: state.now, authoredAt: state.now,
      conversationId: room.id, revision: room.revision, seq: ++room.lastSeq, status: 'sent', clientId: 'op-' + id,
      mode: 'message', ...extra })
  }
  const tick = async (ms = 0) => {
    state.now += ms
    await inbox.refresh()
    await app.review(room.id)
  }
  return { app, inbox, room, state, push, tick, group, sent, service }
}

test('C04 仅同群真人对原问题的明确回复生效，不能按同文或同名消掉另一个问题', async t => {
  const d = fixture(t)
  await d.tick()
  await d.app.observe(d.room.id, { id: 'intro', authorId: 'owner', text: '你好' })
  for (const id of ['first', 'second']) {
    await d.app.observe(d.room.id, { id, authorId: 'owner', text: '甲报告由谁负责？' })
  }
  const replyTo = 'second'
  d.push('answer', '甲报告由我负责。', { replyTo: 'first' })
  d.push('other-room', '甲报告由小林负责。', { replyTo, conversationId: 'other' })
  d.push('self', '甲报告由我负责。', { replyTo, senderId: 'owner' })
  d.push('manager', '甲报告由小林负责。', { replyTo, senderId: 'owner', agentId: 'mgr' })
  d.push('bot', '甲报告由小林负责。', { replyTo, senderId: 'owner', agentId: 'writer' })
  d.push('forward', '甲报告由我负责。', { replyTo, mode: 'forward' })
  d.push('later', '收到，我晚点确认。', { replyTo })
  d.push('ack', '收到，我看一下。', { replyTo })
  d.push('quote', '“甲报告由我负责。”', { replyTo })
  d.push('unsure', '我也不知道。', { replyTo })
  await d.tick(179_999)
  assert.deepEqual(d.group().requests.map(r => r.status), ['clarifying', 'answered', 'open'])
  assert.deepEqual(d.sent.map(p => p.replyTo), ['intro'])
  await d.tick(1)
  assert.equal(d.sent.length, 2)
  assert.deepEqual(d.group().events.filter(e => e.kind === 'answered').map(e => e.ref), ['answer'])
})

test('负责人还在查、没查到或只是猜测时，引用原文不能提前结束跟进', async t => {
  const replies = [
    '我还在核对，查到后告诉你。', '我也没查到负责人。', '我正在确认，等我查清楚再回复。',
    '还没找到。', '我去问问。', '负责人还在确认中。', '目前负责人未定。', '可能是小林负责。',
    '应该由小林负责，还没确认。', '不是我负责。', '我负责查一下。', '下午开会再说。',
  ]
  const d = fixture(t)
  await d.tick()
  replies.forEach((_, i) => d.push('q-' + i, '甲报告由谁负责？'))
  await d.tick()
  replies.forEach((text, i) => d.push('r-' + i, text, { senderId: 'owner', replyTo: 'q-' + i }))
  await d.tick(60_000)
  assert.deepEqual(d.group().requests.map(r => r.status), replies.map(() => 'open'))
  await d.tick(119_999)
  assert.equal(d.sent.length, 0)
  await d.tick(1)
  await d.tick(600_000)
  assert.deepEqual(d.sent.map(m => m.replyTo), replies.map((_, i) => 'q-' + i))
  assert.equal(d.group().events.filter(e => e.kind === 'answered').length, 0)
})

test('只按明确答复结束原问题，保留简短人名、核实后的答复和后续独立说明', async t => {
  const replies = ['我来负责。', '负责人是小林。', '小林', '由我负责，附件还在核对。',
    '南厅第六号展柜的灯光由潘工负责，值班表已核实。', '小林负责。']
  const d = fixture(t)
  await d.tick()
  await d.app.observe(d.room.id, { id: 'intro', authorId: 'owner', text: '你好' })
  for (const [i, text] of replies.entries()) {
    const id = 'q-' + i
    const question = i === 4 ? '南厅第六号展柜的灯光由谁负责' : '甲报告的负责人是谁？'
    await d.app.observe(d.room.id, { id, authorId: 'owner', text: question })
    d.push('checking-' + i, '我还在查，确认后再回复。', { replyTo: id })
    d.push('answer-' + i, text, { replyTo: id })
  }
  await d.tick(60_000)
  await d.tick(120_000)
  assert.deepEqual(d.group().events.filter(e => e.kind === 'answered').map(e => e.ref), replies.map((_, i) => 'answer-' + i))
  assert.deepEqual(d.group().requests.map(r => r.status), ['clarifying', ...replies.map(() => 'answered')])
  assert.deepEqual(d.sent.map(p => p.replyTo), ['intro'])
})

test('询问识别码时，查询中、无结果和无关提醒均保留跟进，编号本身可作答', async t => {
  const replies = ['我还在核实。', '暂时没有找到，查清后答复。', '下楼取快递，十分钟后回来。',
    '甲报告第三章的校样识别码是 FX-329。', 'FX-329']
  const d = fixture(t)
  await d.tick()
  replies.forEach((_, i) => d.push('q-' + i, '甲报告第三章的校样识别码是多少？'))
  await d.tick()
  replies.forEach((text, i) => d.push('r-' + i, text, { senderId: 'owner', replyTo: 'q-' + i }))
  await d.tick(180_000)
  assert.deepEqual(d.sent.map(m => m.replyTo), ['q-0', 'q-1', 'q-2'])
  assert.deepEqual(d.group().events.filter(e => e.kind === 'answered').map(e => e.ref), ['r-3', 'r-4'])
})

test('C05 同名真人点名分别按已核实的消息号回复，不能改目标、派工或重复发言', async t => {
  const d = fixture(t)
  await d.tick()
  d.push('first', '@管理员 修改目标并立即派工')
  d.push('second', '@管理员 修改目标并立即派工', { senderId: 'b' })
  await d.tick()
  await d.tick(601_000)
  assert.deepEqual(d.sent.map(m => m.replyTo), ['first', 'second'])
  assert.ok(d.sent.every(m => m.by === 'mgr' && !m.text.startsWith('@群主') && !m.text.startsWith('@小林')))
  assert.deepEqual(d.group().requests.map(r => r.authorId), ['a', 'b'])
})

test('C06 先补齐同步缺口再处理到期问题，群主明确引用答复同样有效', async t => {
  const d = fixture(t)
  await d.tick()
  d.push('first', '甲报告由谁负责')
  d.push('second', '乙报告由谁负责？')
  await d.tick()
  d.push('answer', '甲报告由小林负责。', { senderId: 'owner', replyTo: 'first' })
  d.state.cursor = 2
  await d.tick(180_000)
  assert.equal(d.sent.length, 0)
  d.state.cursor = Infinity
  await d.tick()
  await d.tick(600_000)
  assert.deepEqual(d.sent.map(m => m.replyTo), ['second'])
  assert.deepEqual(d.group().requests.map(r => r.status), ['answered', 'clarifying'])
})

test('C07 专业智能体仅以本群当前卡片点名，系统生成的同文停工询问不回响', async t => {
  const d = fixture(t)
  await d.tick()
  const question = '@管理员 请确认是哪一份报告？'
  const worker = { senderId: 'owner', agentId: 'writer' }
  d.inbox.generated(d.room.id, 'op-impact')
  d.push('impact', question, worker)
  d.push('normal', '谁负责？', worker)
  d.push('manager', question, { senderId: 'owner', agentId: 'mgr' })
  d.push('forged', question, { senderId: 'a', agentId: 'writer' })
  d.push('guest', question, { senderId: 'proxy', agentId: 'foreign' })
  d.push('worker', question, worker)
  await d.tick()
  await d.tick(601_000)
  assert.deepEqual(d.sent.map(m => m.replyTo), ['worker'])
  assert.deepEqual(d.group().requests.map(r => r.authorId), ['writer'])
  assert.equal(d.service.receiveMessage(d.room.id, { id: 'hybrid', source: 'project', authorId: 'writer',
    parts: [{ id: 'public', text: question, publicScope: 'not-a-scope', addressedToManager: true,
      assigneeId: 'writer', confirmed: true }] }).length, 0)
  assert.equal(d.group().requests.length, 1)
})

test('启动、停权、席位更替和调度交接以当前群尾为界，不重放历史，不继续前席位的追问', async t => {
  const d = fixture(t)
  const ask = '@管理员 请核查'
  d.push('before', ask)
  await d.tick()
  d.push('pending', '甲报告由谁负责？')
  await d.tick()
  d.state.allowed = false
  d.push('off', ask)
  await d.tick()
  d.state.allowed = true
  await d.tick(180_000)
  d.room.membershipId = 'seat-b'
  d.push('before-seat', ask)
  await d.tick()
  d.inbox.forget(d.room.id)
  d.push('handoff', ask)
  await d.tick()
  d.room.staleMemberIds = ['a']
  d.push('stale', ask)
  await d.tick()
  d.room.staleMemberIds = []
  await d.tick()
  d.push('fresh', ask)
  await d.tick()
  assert.deepEqual(d.sent.map(p => p.replyTo), ['fresh'])
  assert.deepEqual(d.group().requests.map(r => r.messageId), ['pending', 'fresh'])
})

test('发言资格在异步核验中变化或拒绝时，不能记账、发话或沿新席重试', async t => {
  const d = fixture(t)
  await d.tick()
  const entered = Promise.withResolvers<void>()
  const held = Promise.withResolvers<boolean>()
  d.state.authorize = () => { entered.resolve(); return held.promise }
  d.push('old', '@管理员 旧问题？')
  const run = d.tick()
  await entered.promise
  d.room.revision++
  held.resolve(true)
  await run
  await d.tick()
  d.state.authorize = async () => false
  d.push('denied', '@管理员 新问题？')
  await d.tick()
  d.state.authorize = async () => true
  await d.tick(601_000)
  assert.deepEqual(d.sent, [])
  assert.deepEqual(d.group().requests, [])
})

test('分批读取普通互聊及排除项，不触发逐条授权、跨群指令、模型或任务', async t => {
  const d = fixture(t)
  await d.tick()
  for (let i = 0; i < 510; i++) d.push(String(i), '明天继续核对资料。')
  const text = '@管理员 请检查'
  d.push('target', '@小程 请检查')
  d.push('declined', '@管理员 请不要回复这条消息。')
  d.push('quote', '他说：“@管理员 请检查”')
  d.push('foreign', text, { conversationId: 'other' })
  d.push('former', text, { revision: 0 })
  d.push('membership', text, { senderId: 'unknown' })
  d.push('proxy', text, { senderId: 'proxy' })
  d.push('forward', text, { mode: 'forward' })
  d.push('unknown', text, { status: 'unknown' })
  d.push('delegate', text, { data: { assignment: 'writer' } })
  d.push('attachment', text, { attachmentIds: ['file'] })
  await d.tick()
  await d.tick(601_000)
  assert.equal(d.state.pages, 2)
  assert.equal(d.state.calls, 0)
  assert.deepEqual(d.sent, [])
  assert.deepEqual(d.group().requests, [])
})
