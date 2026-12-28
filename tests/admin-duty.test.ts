import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { ProjectAutomation, type AutomationOptions } from '../src/app/automation/index.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import type { Agent, Conversation } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'reports', ownerId: 'owner', title: '校对', kind: 'project', agentIds: ['writer', 'manager'],
  managerId: 'manager', memberIds: ['owner', 'peer'], unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const roster: Agent[] = room.agentIds.map(id => ({
  id, name: id, role: id, ownerId: 'owner', ownerName: '群主', shared: false, manager: id === 'manager',
}))
const personal = { ...room, memberIds: ['owner'] }
const workers = [{ ...roster[0], name: '小满' }, roster[1]]
function fixture(t: TestContext, extra: Partial<AutomationOptions> = {}) {
  let now = 0
  const store = new SqliteStore()
  const get = () => new ProjectService(store).getGroup(room.id)
  const generated: string[] = []
  const posts: { text: string, by?: string, clientId?: string, replyTo?: string }[] = []
  const checks: string[] = []
  const app = new ProjectAutomation(store, {
    accountId: 'owner', workspace: '', now: () => now,
    authorize: async (_, action) => { checks.push(action); return true },
    generate: async data => { generated.push(data.prompt); return '候选稿' },
    post: async (_, text, by, clientId, replyTo) => {
      posts.push({ text, by, clientId, replyTo })
      return { id: 'published-' + posts.length, clientId: clientId! }
    },
    ...extra,
  })
  app.ensure(room, roster)
  t.after(() => { app.stop(); store.close() })
  const send = (id: string, text: string, replyTo?: string, authorId = 'owner') =>
    app.observe(room.id, { id, text, authorId, replyTo })
  const tick = async (ms: number) => { now += ms; await app.review(room.id) }
  return { app, get, posts, generated, checks, send, tick }
}

test('新群第一条未点名消息由管理员接待，问候可直接说明需求，后续多人群保留等待', async t => {
  for (const text of ['你好', '在吗？', '帮我整理一下', 'AI 社区聊天软件调研']) {
    const d = fixture(t)
    d.app.ensure(room, workers)
    for (const [i, ignored] of ['@小满 帮我整理一下', '小满，帮我整理一下', '本条无需回复。', '小林说：“在吗？”',
      '“你好”', '他说 "帮我整理一下"', '引用「帮我整理一下」', '> 帮我分析一下', '仅作记录，无需跟进。'].entries()) {
      await d.send('ignore-' + i, ignored)
    }
    await d.send('reply', '帮我分析一下', 'someone-else')
    await d.send('other', '你好', undefined, 'peer')
    assert.deepEqual([d.checks, d.posts, d.get().requests], [[], [], []])
    await Promise.all([d.send('first', text), d.send('first', text)])
    assert.deepEqual(d.posts.map(p => [p.by, p.replyTo]), [['manager', 'first']])
    assert.match(d.posts[0].text, /「指派」.*小满.*发送/)
    if (text === '你好' || text === '在吗？') assert.match(d.posts[0].text, /管理员.*直接.*需求/)
    assert.equal(d.get().requests[0].questionAt, 0)
    await d.send('next', '帮我整理一下')
    await d.tick(179_999)
    assert.equal(d.posts.length, 1)
    await d.tick(1)
    assert.equal(d.posts.length, 2)
    assert.match(d.posts[1].text, /对象、范围/)
    assert.deepEqual([d.generated, d.get().tasks], [[], []])
  }
})

test('并发开场只接待一次，重放先前已答复的进度查询不会转为三分钟催问', async t => {
  const d = fixture(t)
  const ask = () => d.send('status', '目前进度如何？')
  await ask()
  assert.match(d.posts[0].text, /本群暂时没有可核实/)
  await Promise.all([d.send('one', '帮我核对甲报告'), d.send('two', '帮我核对乙报告')])
  await ask()
  assert.deepEqual(d.posts.map(p => p.replyTo), ['status', 'one'])
  assert.deepEqual(d.get().requests.map(r => r.status), ['clarifying', 'open'])
  await d.tick(180_000)
  assert.deepEqual(d.get().requests.map(r => r.messageId), ['one', 'two'])
  assert.equal(d.posts.length, 3)
  assert.deepEqual([d.generated, d.get().tasks], [[], []])
})

test('已有分工的多人群即使没有历史提问，也不再按新群接待', async t => {
  const d = fixture(t)
  await d.app.command('project.plan', { conversationId: room.id, requestId: 'plan',
    steps: [{ id: 'one', assigneeId: 'writer', title: '核对甲报告' }] })
  await d.app.idle()
  assert.deepEqual(d.get().requests, [])
  const sent = d.posts.length
  await d.send('hello', '你好')
  await d.send('ask', '帮我核对乙报告')
  await d.tick(179_999)
  assert.equal(d.posts.length, sent)
  await d.tick(1)
  assert.equal(d.posts.length, sent + 1)
  assert.deepEqual(d.get().requests.map(r => r.messageId), ['ask'])
  assert.deepEqual([d.generated.length, d.get().tasks.length], [1, 1])
})

test('只有群主与自有智能体时，公开求助立即逐条回应，只有明确指派后才执行', async t => {
  let reviews = 0
  const d = fixture(t, { reviewClarifications: async () => { reviews++; return [] } })
  d.app.ensure(personal, workers)
  const first = '帮我分析一下，有没有AI社区的聊天软件'
  const second = '看看都有哪些产品，都有什么功能'
  await Promise.all([d.send('a', first), d.send('a', first), d.app.review(room.id)])
  await d.send('b', second)
  assert.deepEqual(d.posts.map(p => [p.by, p.replyTo]), [['manager', 'a'], ['manager', 'b']])
  for (const { text } of d.posts) {
    assert.match(text, /尚未派工.*「指派」.*小满.*发送/)
    assert.doesNotMatch(text, /已开始|正在分析|已指派|已交给/)
  }
  assert.deepEqual(d.get().requests.map(r => [r.part.text, r.questionAt, r.questionMessageId]),
    [[first, 0, 'published-1'], [second, 0, 'published-2']])
  await d.send('c', '请只看国内产品。', 'published-2')
  assert.deepEqual(d.get().requests[1].supplements, [{ messageId: 'c', text: '请只看国内产品。' }])
  await d.tick(180_000)
  assert.deepEqual([d.posts.length, d.generated, reviews, d.get().tasks], [2, [], 0, []])
  const assignment = { conversationId: room.id, requestId: 'confirmed', replyTo: 'a', agentId: 'writer', text: first }
  await d.app.command('project.direct', assignment)
  await d.app.command('project.direct', assignment)
  await d.app.idle()
  assert.deepEqual(d.get().tasks.map(task => task.origin), [{ messageId: 'a', partId: 'open' }])
  assert.equal(d.generated.length, 1)
})

test('群主独自提问进度无需点名，只读本群公开记录，转述、闲聊和免回不触发', async t => {
  const d = fixture(t)
  d.app.ensure(personal, workers)
  await d.send('intro', '你好')
  const before = d.get()
  const checks = d.checks.length
  for (const [i, text] of ['收到，谢谢。', '你好！', '在吗？', '最近怎么样？', '“现在进度如何？”',
    '> 帮我分析一下有没有此类软件', '进度如何？不用回复。', '@小满 进度如何？', '＠小满 帮我分析一下'].entries()) {
    await d.send('silent-' + i, text)
  }
  await d.send('other', '进度如何？', undefined, 'peer')
  assert.deepEqual([d.posts.length, d.checks.length, d.get()], [1, checks, before])
  await Promise.all([d.send('a', '目前进度如何？'), d.send('a', '目前进度如何？')])
  await d.send('b', '当前项目进展')
  await d.send('c', '现在谁在负责？')
  assert.deepEqual(d.posts.map(p => p.replyTo), ['intro', 'a', 'b', 'c'])
  assert.ok(d.posts.slice(1).every(p => p.text.includes('本群暂时没有可核实')))
  assert.deepEqual([d.get(), d.generated], [before, []])
  await d.send('mixed', '进度如何？请帮我分析这些产品。')
  assert.match(d.posts.at(-1)!.text, /「指派」/)
  assert.equal(d.get().requests[1].messageId, 'mixed')
})

test('开场后只提示当前可选的群内执行者，有外部智能体时保留等待', async t => {
  const d = fixture(t)
  const ask = '看看都有哪些产品，都有什么功能'
  const second = { ...workers[0], id: 'other', name: '小林' }
  const group = { ...personal, agentIds: [...personal.agentIds, second.id] }
  d.app.ensure(group, [...workers, second])
  await d.send('many', ask)
  assert.match(d.posts[0].text, /「指派」.*群内智能体/)
  assert.doesNotMatch(d.posts[0].text, /小满|小林/)
  d.app.ensure({ ...personal, agentIds: ['manager'] }, workers)
  await d.send('none', ask)
  assert.match(d.posts[1].text, /添加.*智能体/)
  d.app.ensure(group, [...workers, { ...second, ownerId: 'guest' }])
  await d.send('foreign', ask)
  await d.tick(179_999)
  assert.equal(d.posts.length, 2)
  await d.tick(1)
  assert.equal(d.posts.length, 3)
  assert.match(d.posts[2].text, /对象、范围/)
  assert.deepEqual([d.generated, d.get().tasks], [[], []])
})

test('未点名的即时跟进再次核实调度权，授权等待期间加入真人时不提前发言', async t => {
  for (const change of ['denied', 'joined']) {
    let checks = 0
    const d = fixture(t, { authorize: async () => {
      if (++checks !== 2) return true
      if (change === 'joined') d.app.ensure(room, workers)
      return change !== 'denied'
    } })
    d.app.ensure(personal, workers)
    await d.send('question', '帮我分析一下，有没有AI社区的聊天软件')
    assert.equal(checks, 2)
    assert.deepEqual([d.posts, d.generated, d.get().tasks], [[], [], []])
    assert.equal(d.get().requests[0].status, 'open')
    if (change === 'denied') {
      await d.tick(0)
      assert.deepEqual(d.posts.map(p => p.replyTo), ['question'])
    }
  }
})

test('已开场的多人群只接收明确的本人点名，逐条普通对话不调用生成、授权或派工', async t => {
  const d = fixture(t)
  await d.send('intro', '你好')
  const { requests } = d.get()
  const checks = d.checks.length
  const ordinary = [
    '仅作背景同步，甲报告和乙报告已归档。大家无需处理，也不用回复。',
    '@管理员 只是备忘，不要回复。', '＠管理员 请勿跟进', '请查收，大家无需回复。',
    '小程说：“@管理员 谁来负责？”', '转述「@管理员，先问清范围再做」', '他说 "@管理员 请翻译"',
    '> @管理员 请核对甲报告？', '\x60@管理员 请翻译\x60', '引用“转述「@管理员，谁负责？」”',
    '@小程 甲报告由谁负责？', '@管理员助理 请核对报告。', '甲报告已翻译，乙报告已核对。',
    '资料整理好了。', '分析报告已交付。', '明天需要处理两份报告。', '刚才已经暂停，稍后继续。',
    '我会把报告改成英文。', '我知道谁负责了。', '这是邮箱 someone@管理员.example',
  ]
  for (const [i, text] of ordinary.entries()) {
    await d.send(String(i), text)
    assert.deepEqual(d.get().requests, requests, text)
  }
  await d.send('peer', '@管理员 怎么处理？', undefined, 'peer')
  assert.equal(d.checks.length, checks)
  await d.tick(700_000)
  assert.deepEqual([d.checks.length, d.generated, d.posts.map(p => p.replyTo), d.get().tasks],
    [checks + 1, [], ['intro'], []]) // The original request is due for its ten-minute review.
})

test('群主点名即时追问范围，重放与并发巡查不重问、不派工', async t => {
  const d = fixture(t)
  const input = '@管理员 刚才把甲乙理解反了。我要翻译的是甲报告，乙报告不动。先问清范围再做。'
  await Promise.all([d.send('a', input), d.send('a', input), d.app.review(room.id)])
  assert.equal(d.posts.length, 1)
  assert.equal(d.posts[0].by, room.managerId)
  assert.match(d.posts[0].text, /范围/)
  assert.doesNotMatch(d.posts[0].text, /对象/)
  assert.equal(d.get().requests[0].questionAt, 0)
  await d.tick(600_000)
  assert.equal(d.posts.length, 1)
  assert.deepEqual([d.generated, d.get().tasks], [[], []])
})

test('全角点名、被引述的免回复和同文独立消息分别处理', async t => {
  const d = fixture(t)
  for (const text of ['＠AI 管理员，解释一下“无需回复”', '@ai管理员：请解释', '@管理员请核对', '@管理员请核对']) {
    const i = d.posts.length
    await d.send(String(i), text)
    assert.equal(d.posts.length, i + 1, text)
  }
  assert.equal(new Set(d.posts.map(p => p.clientId)).size, 4)
})

test('问号可省略，已有十分钟空档和其他点名都不会提前催问', async t => {
  const d = fixture(t)
  await d.send('intro', '你好')
  await d.tick(601_000)
  await d.send('a', '甲报告第三章由谁负责')
  await d.send('b', '乙报告第三章由谁负责？')
  await d.send('c', '把那份报告改成英文。')
  await d.send('d', '@管理员 请说明成员职责')
  assert.equal(d.posts.length, 2)
  await d.tick(179_999)
  assert.equal(d.posts.length, 2)
  await d.tick(1)
  assert.equal(d.posts.length, 5)
  assert.equal(d.posts.filter(p => p.text.includes('负责人')).length, 2)
  assert.match(d.posts[4].text, /对象、范围/)
  await d.tick(600_001)
  assert.equal(d.posts.length, 5)
  assert.deepEqual([d.generated, d.get().tasks], [[], []])
})

test('授权拒绝和失去调度资格均不会点名即发', async t => {
  const d = fixture(t, { authorize: async () => false })
  await d.send('x', '@管理员')
  d.app.ensure({ ...room, ownerId: 'peer' }, roster)
  await d.send('y', '@管理员')
  await d.tick(190_000)
  assert.deepEqual([d.posts, d.generated, d.get().requests], [[], [], []])
})

test('新点名不会被另一条尚未发完的巡查吞掉', async t => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let count = 0
  const d = fixture(t, { post: async () => { if (++count === 1) { entered.resolve(); await release.promise } } })
  const first = d.send('a', '@管理员 先核对')
  await entered.promise
  const second = d.send('b', '@管理员 再确认')
  release.resolve()
  await Promise.all([first, second])
  assert.equal(count, 2)
})

test('回复已送达的询问仅补充原请求，保留指派入口和真实签收消息', async t => {
  const d = fixture(t)
  await d.send('a', '@管理员 我要翻译的是甲报告，乙报告不动。先问清范围再做。')
  const clarification = '只翻译甲报告第三章为英文，原文为“天已放晴。”，乙报告不动。'
  await Promise.all([d.send('b', clarification, 'published-1'), d.send('b', clarification, 'published-1')])
  await d.tick(625_000)
  const pending = d.get().requests
  assert.equal(d.posts.length, 1)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].status, 'clarifying')
  assert.equal(pending[0].questionMessageId, 'published-1')
  assert.deepEqual(pending[0].supplements, [{ messageId: 'b', text: clarification }])
  assert.deepEqual([d.generated, d.get().tasks], [[], []])
  const assignment = { conversationId: room.id, requestId: 'c', replyTo: 'b', agentId: 'writer',
    text: '仅翻译甲报告第三章，原文为“天已放晴。”' }
  await d.app.command('project.direct', assignment)
  await d.app.command('project.direct', assignment)
  await d.app.idle()
  const group = d.get()
  assert.equal(group.requests.length, 1)
  assert.equal(group.requests[0].status, 'assigned')
  assert.equal(group.tasks.length, 1)
  assert.deepEqual(group.tasks[0].origin, { messageId: 'a', partId: 'open' })
  assert.equal(d.app.view(room.id)?.tasks[0].sourceMessageId, 'c')
  assert.equal(d.generated.length, 1)
  assert.doesNotMatch(d.generated[0], /乙报告/)
})

test('相同追问按真实消息号区分，不按时间、文案、操作号或上一条猜测', async t => {
  const d = fixture(t)
  await d.send('a', '@管理员 请核对')
  await d.send('b', '@管理员 请核对')
  assert.equal(d.posts[0].text, d.posts[1].text)
  await d.send('c', '只处理第三章', 'published-1')
  await d.send('d', '只处理第二章', 'published-2')
  await d.send('e', '仅翻译', 'c')
  await d.send('f', '只处理第五章', d.posts[1].clientId)
  await d.send('g', '只处理第四章', 'unknown')
  await d.send('h', '只处理第四章', 'published-1', 'peer')
  await d.tick(700_000)
  assert.deepEqual(d.get().requests.map(r => r.supplements?.map(s => s.messageId)), [['c', 'e'], ['d']])
  assert.equal(d.posts.length, 2)
})

test('提前补充保留原等待时间，明确免回复只撤回对应问题的跟进', async t => {
  const d = fixture(t)
  await d.send('intro', '你好')
  await d.send('a', '把那份报告改成英文')
  await d.send('b', '乙报告由谁负责')
  await d.tick(160_000)
  await d.send('c', '请只处理甲报告第三章', 'a')
  await d.send('d', '不用回复。', 'b')
  await d.tick(20_000)
  assert.equal(d.posts.length, 2)
  assert.match(d.posts[1].text, /补充/)
  assert.doesNotMatch(d.posts[1].text, /对象、范围/)
  await d.tick(700_000)
  assert.equal(d.posts.length, 2)
  assert.equal(d.get().requests.length, 3)
  assert.equal(d.get().requests[2].followUpOptOut, true)
  assert.deepEqual([d.generated, d.get().tasks], [[], []])
})

test('仍有歧义和独立新问题分别跟进，明确点名立即处理', async t => {
  const d = fixture(t)
  await d.send('a', '@管理员 核对报告')
  await d.send('b', '只翻译第三章。另一个问题，乙报告谁负责？', 'published-1')
  await d.send('c', '另外，谁来核对', 'published-1')
  await d.send('d', '@管理员 这是什么意思？', 'published-1')
  await d.send('e', '新问题，请帮我分析工作量。', 'published-1')
  assert.equal(d.posts.length, 2)
  await d.tick(180_000)
  assert.equal(d.posts.length, 5)
  assert.deepEqual(d.get().requests.map(r => r.messageId), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual([d.generated, d.get().tasks], [[], []])
})

test('没有回执、回执操作号不符或发送失败均不伪造回复关联', async t => {
  for (const outcome of ['unknown', 'wrong', 'failed']) {
    const d = fixture(t, { post: async () => {
      if (outcome === 'failed') throw new Error('connection lost')
      if (outcome === 'wrong') return { id: 'pretend', clientId: 'wrong' }
    } })
    await d.send('a', '@管理员 先问清范围')
    await d.send('b', '只翻译甲报告第三章', 'pretend')
    assert.equal(d.get().requests[0].questionMessageId, undefined)
    assert.equal(d.get().requests[0].supplements, undefined)
    assert.deepEqual([d.generated, d.get().tasks], [[], []])
  }
})

test('免回复对象和表达变体不误伤问句、他人免回与独立点名', async t => {
  const d = fixture(t)
  const silent = ['@管理员 这条不用回复', '@管理员 不用回复我', '@管理员 请不要回复这条消息。',
    '@管理员 仅作记录无需回复。', '@管理员 不用回了', '@管理员 你不用回复。', '@管理员 不需要你回复。',
    '@管理员 无需回复或处理', '李工回复：@管理员 谁负责？', '转述：@管理员 请核对数据', '原文：@管理员 谁负责？']
  for (const [i, text] of silent.entries()) {
    await d.send('silent-' + i, text)
    assert.deepEqual(d.get().requests, [], text)
  }
  const direct = ['@管理员，其他人无需回复。请你核对。', '@小程 不用回复，@管理员 请核对',
    '@管理员 “不用回复”是什么意思？', '@管理员 这条不用回复？', '李工回复：@管理员 谁负责？\n@管理员 请确认']
  for (const [i, text] of direct.entries()) {
    await d.send('direct-' + i, text)
    assert.equal(d.posts.length, i + 1, text)
  }
  assert.deepEqual([d.generated, d.get().tasks], [[], []])
})
