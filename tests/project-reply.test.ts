import assert from 'node:assert/strict'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions, type Generation, type PartnerResult, type TaskTurn } from '../src/app/automation/index.ts'
import { hash, type Detail } from '../src/app/automation/contracts.ts'
import { taskOutput } from '../src/app/automation/task-output.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const owner = 'owner'
const room: Conversation = {
  id: 'report', ownerId: owner, title: '整理年报', kind: 'project', memberIds: [owner, 'reader'],
  agentIds: ['writer', 'editor', 'manager'], managerId: 'manager',
  unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const roster: Agent[] = room.agentIds.map(id => ({
  id, name: id, role: id, ownerId: owner, ownerName: '群主', shared: false, manager: id === room.managerId,
}))
const plan = { steps: [{ id: 'draft', title: '计算年度增幅', assigneeId: 'writer' }] }
const answer = { taskId: 'draft', version: 'v1', expectedAssigneeId: 'writer', text: '按净额 316 万元计算' }
const weather = { agentId: 'writer', text: '查一下明天的天气' }

function fixture(t: TestContext, options: Partial<AutomationOptions> = {}) {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'project-reply-'))
  const store = new SqliteStore()
  const posts: string[] = []
  const calls: Generation[] = []
  const app = new ProjectAutomation(store, {
    accountId: owner, workspace: realpathSync.native(folder.path), ...options,
    post: async (_, text) => { posts.push(text) },
    generate: async job => {
      calls.push(job)
      return options.generate ? options.generate(job) : ['增幅按毛额统计', '已改按净额统计', '已完成统计'][calls.length - 1]
    },
  })
  app.ensure(room, roster)
  t.after(async () => {
    app.stop()
    await app.idle()
    store.close()
    folder.remove()
  })
  const command = (action: string, requestId: string, input: Input) =>
    app.command('project.' + action, { conversationId: room.id, requestId, ...input })
  const tasks = () => app.view(room.id)!.tasks
  return { app, command, tasks, calls, posts }
}

test('天气追问没有候选、验收或学习，群内引用补齐两轮后才产生同一任务的第一版', async t => {
  const turns: TaskTurn[] = []
  const learned: string[] = []
  const outputs = ['请问您想查询哪个城市明天的天气？', '[[NEEDS_INPUT]]\n请指定城区。', '[[RESULT]]\n测试预报为多云。']
  const { app, command, tasks, calls, posts } = fixture(t, {
    generate: async () => outputs.shift()!,
    onGenerated: (_id, _task, version) => learned.push(version),
    postTaskTurn: async turn => { turns.push(turn); return { id: 'message-' + turns.length } },
  })
  await command('direct', 'original', weather)
  await app.idle()
  const first = tasks()[0]
  assert.equal(first.status, 'awaitingReply')
  assert.equal(first.version, 'q1')
  assert.equal(first.text, '请问您想查询哪个城市明天的天气？')
  assert.equal(first.questionMessageId, 'message-1')
  assert.deepEqual(first.blockers, [])
  assert.deepEqual((app.snapshot(room.id) as { documents: unknown[] }).documents, [])
  assert.deepEqual(learned, [])
  const input = { taskId: first.id, version: first.version, expectedAssigneeId: 'writer' }
  for (const action of ['accept', 'deliver', 'revise', 'retry', 'resume', 'satisfy', 'pause']) {
    await assert.rejects(command(action, 'wrong-' + action, { ...input, text: '修改', filename: 'out.txt' }))
  }
  assert.deepEqual(app.pendingQuestion(room.id, first.questionMessageId!), { ...input, sourceMessageId: 'original' })
  assert.equal(app.pendingQuestion('other', first.questionMessageId!), undefined)
  assert.equal(app.pendingQuestion(room.id, 'original'), undefined)
  const reply = { ...input, text: '佛山', replyMessageId: 'city' }
  assert.deepEqual(await command('reply', 'answer-1', reply), { taskId: first.id })
  await app.idle()
  assert.equal(app.pendingQuestion(room.id, first.questionMessageId!), undefined)
  assert.equal(tasks()[0].version, 'q2')
  assert.equal(tasks()[0].text, '请指定城区。')
  assert.equal(tasks()[0].status, 'awaitingReply')
  assert.match(calls[1].prompt, /查一下明天的天气[\s\S]*哪个城市[\s\S]*佛山/)
  assert.deepEqual(await command('reply', 'answer-1', reply), { taskId: first.id })
  await assert.rejects(command('reply', 'stale', reply), /已变化/)
  await assert.rejects(command('reply', 'replay', { ...reply, version: 'q2' }), /当前问题/)
  assert.deepEqual(learned, [])
  await command('reply', 'answer-2', { ...input, version: 'q2', text: '禅城区', replyMessageId: 'district' })
  await app.idle()
  assert.equal(calls.length, 3)
  assert.match(calls[2].prompt, /哪个城市[\s\S]*佛山[\s\S]*指定城区[\s\S]*禅城区/)
  assert.ok(turns.every(turn => turn.taskId === first.id && turn.agentId === 'writer' && turn.sourceMessageId === 'original'))
  assert.deepEqual(turns.map(turn => [turn.kind, turn.replyMessageId, turn.text]), [
    ['question', undefined, first.text], ['question', 'city', '请指定城区。'], ['answer', 'district', '测试预报为多云。'],
  ])
  assert.deepEqual(posts, [])
  assert.equal(tasks().length, 1)
  assert.equal(tasks()[0].version, 'v1')
  assert.equal(tasks()[0].text, '测试预报为多云。')
  assert.equal(tasks()[0].status, 'submitted')
  assert.equal(tasks()[0].questionMessageId, undefined)
  const destination = fixture(t)
  destination.app.restore(room.id, app.snapshot(room.id))
  assert.equal(destination.tasks()[0].text, '测试预报为多云。')
})

test('待补充可以交接，详情内的补充及据此生成的文本都不会作为群内消息发布', async t => {
  const first = fixture(t, { generate: async () => '[[NEEDS_INPUT]]\n所在城市？', postTaskTurn: async () => ({ id: 'ask' }) })
  await first.command('direct', 'original', weather)
  await first.app.idle()
  const published: TaskTurn[] = []
  const second = fixture(t, {
    generate: async () => '[[RESULT]]\n按群主私下提供的禅城地址生成的结果',
    postTaskTurn: async turn => { published.push(turn); return { id: 'sent' } },
  })
  const saved = first.app.snapshot(room.id) as { digest: string }
  second.app.restore(room.id, saved)
  const question = second.tasks()[0]
  assert.equal(question.status, 'awaitingReply')
  assert.equal(question.questionMessageId, 'ask')
  await second.command('reply', 'answer', { taskId: question.id, version: question.version,
    expectedAssigneeId: question.assigneeId, text: '佛山禅城' })
  await second.app.idle()
  assert.equal(second.tasks()[0].version, 'v1')
  assert.match(second.calls[0].prompt, /所在城市[\s\S]*佛山禅城/)
  assert.deepEqual(published, [])
  assert.doesNotMatch(JSON.stringify(second.posts), /禅城|佛山/)
  assert.match(second.posts.join(''), /任务详情/)
  first.app.restore(room.id, second.app.snapshot(room.id), saved.digest)
  assert.equal(first.tasks()[0].status, 'submitted')
})

test('追问发群失败仍能在详情回复，能力受阻显示失败，重试沿用补充，验收之前不启动下游', async t => {
  const outputs = ['[[NEEDS_INPUT]]\n请提供目标地区。', '[[BLOCKED]]\n天气数据源暂不可用', '[[RESULT]]\n地区预报', '资料汇总']
  const { app, command, calls, tasks, posts } = fixture(t, {
    generate: async () => outputs.shift()!,
    postTaskTurn: async () => { throw new Error('没有送达') },
  })
  await command('direct', 'original', weather)
  await app.idle()
  const taskId = tasks()[0].id
  assert.equal(tasks()[0].questionMessageId, undefined)
  assert.match(posts.join(''), /补充信息/)
  await command('plan', 'plan', { steps: [{ id: 'summary', assigneeId: 'editor', title: '合并资料', dependsOn: [taskId] }] })
  await app.idle()
  assert.equal(tasks()[1].status, 'waiting')
  await command('reply', 'answer', { taskId, version: 'q1', expectedAssigneeId: 'writer', text: '佛山' })
  await app.idle()
  assert.equal(tasks()[0].status, 'failed')
  assert.equal(tasks()[0].reason, '天气数据源暂不可用')
  assert.equal(tasks()[0].version, undefined)
  assert.equal(tasks()[1].status, 'waiting')
  await command('retry', 'retry', { taskId, pauseId: tasks()[0].pauseId })
  await app.idle()
  assert.match(calls[2].prompt, /佛山/)
  assert.equal(tasks()[0].version, 'v1')
  assert.equal(tasks()[1].status, 'waiting')
  await command('accept', 'accept', { taskId, version: 'v1' })
  await app.idle()
  assert.equal(tasks()[1].status, 'submitted')
  assert.match(calls[3].prompt, /地区预报/)
  assert.doesNotMatch(calls[3].prompt, /佛山|数据源暂不可用|目标地区/)
  assert.doesNotMatch(JSON.stringify(posts), /佛山|数据源暂不可用|目标地区/)
})

test('没有标记时仅将明确索要缺失信息的短问题认作追问，保留问卷、问答、可选建议与显式结果', () => {
  for (const line of ['哪个城市？', '您想了解哪个城市明天的天气呢？', '你要查明天哪里的天气？',
    '您要查询的是哪个城市？', '请提供城市名称，我可以帮您查询明天的天气。', '我需要知道您所在的城市，才能查询。',
    '要查明天的天气，请先告诉我具体城市。', '请问，你想查哪座城市？', 'Which city would you like to check?',
    '你在哪个城市？比如佛山、广州。']) {
    assert.equal(taskOutput(line, weather.text).kind, 'question', line)
  }
  for (const [line, title] of [['明天多云。需要我补充逐小时预报吗？', weather.text],
    ['天气晴，是否还要查后天？', weather.text], ['哪个城市？', '为调查问卷写一句问题'],
    ['请问您居住在哪个城市？\n答：我住在佛山。', '写问答稿'], ['哪个城市？', '翻译成中文 Which city?'],
    ['[[RESULT]]\n哪个城市？', '翻译']]) {
    assert.equal(taskOutput(line, title).kind, 'answer', line)
  }
  assert.equal(taskOutput('抱歉，我目前无法联网查询实时天气。', weather.text).kind, 'blocked')
  assert.equal(taskOutput('我无法联网，但根据你给的气象公报，明天有雨。', weather.text).kind, 'answer')
})

test('模型明确受阻才允许按本轮暂停编号补资料，普通重试更换编号，补充及据此生成的正文不公开', async t => {
  const turns: TaskTurn[] = []
  const outputs = ['[[BLOCKED]]\n暂时没有天气预报数据', '我目前无法联网查询实时天气。', '[[RESULT]]\n根据群主提供的公报，预报有小雨。']
  const { app, command, calls, tasks, posts } = fixture(t, {
    generate: async () => outputs.shift()!,
    postTaskTurn: async turn => { turns.push(turn); return { id: 'message' } },
  })
  await command('direct', 'original', weather)
  await app.idle()
  const initial = tasks()[0]
  assert.equal(initial.status, 'failed')
  assert.equal(initial.reason, '暂时没有天气预报数据')
  assert.equal(initial.canSupplement, true)
  assert.ok(initial.pauseId)
  assert.equal(initial.version, undefined)
  assert.equal(initial.text, undefined)
  assert.deepEqual(initial.blockers, [])
  const taskId = initial.id
  const old = { taskId, expectedAssigneeId: initial.assigneeId, version: initial.pauseId, text: '私下提供公报，明天小雨。' }
  await command('retry', 'again', { taskId, pauseId: initial.pauseId })
  await app.idle()
  const current = tasks()[0]
  assert.equal(current.status, 'failed')
  assert.equal(current.canSupplement, true)
  assert.notEqual(current.pauseId, initial.pauseId)
  await assert.rejects(command('reply', 'stale', old), /已变化/)
  const input = { ...old, version: current.pauseId }
  await assert.rejects(command('reply', 'public', { ...input, replyMessageId: 'not-public' }), /详情/)
  await assert.rejects(command('reply', 'wrong', { ...input, expectedAssigneeId: 'editor' }), /执行者/)
  await assert.rejects(command('accept', 'accept', input))
  await assert.rejects(command('deliver', 'deliver', { ...input, filename: 'weather.txt' }))
  assert.deepEqual(await command('reply', 'supplement', input), { taskId })
  await app.idle()
  assert.deepEqual(await command('reply', 'supplement', input), { taskId })
  assert.equal(calls.length, 3)
  assert.match(calls[2].prompt, /查一下明天的天气[\s\S]*无法联网查询实时天气[\s\S]*私下提供公报/)
  assert.equal(calls[2].agentId, initial.assigneeId)
  assert.equal(tasks()[0].version, 'v1')
  assert.equal(tasks()[0].canSupplement, undefined)
  assert.equal(tasks()[0].status, 'submitted')
  assert.deepEqual(turns, [])
  assert.doesNotMatch(JSON.stringify([posts, app.view(room.id)!.events]), /公报|小雨|无法联网查询/)
})

test('受阻任务移交后能补充，接回原设备保留回复，错配的暂停编号不能启用补充', async t => {
  const first = fixture(t, { generate: async () => '[[BLOCKED]]\n缺少对账记录' })
  await first.command('plan', 'plan', plan)
  await first.app.idle()
  const snapshot = first.app.snapshot(room.id) as { digest: string, links: [string, Detail][] }
  const second = fixture(t, { generate: async () => '[[RESULT]]\n已按记录核算' })
  const { digest: _digest, ...wrong } = structuredClone(snapshot)
  wrong.links[0][1].modelBlockId = 'stale'
  assert.throws(() => second.app.restore(room.id, { ...wrong, digest: hash(wrong) }), /受阻记录/)
  second.app.restore(room.id, snapshot)
  const task = second.tasks()[0]
  assert.equal(task.canSupplement, true)
  const input = { ...answer, version: task.pauseId }
  await second.command('reply', 'provide', input)
  await second.app.idle()
  assert.match(second.calls[0].prompt, /缺少对账记录[\s\S]*净额 316 万元/)
  const completed = second.app.snapshot(room.id) as typeof snapshot
  const { digest: _completedDigest, ...changed } = structuredClone(completed)
  changed.links[0][1].replies![0].blocked!.reason = '临时替换的理由'
  assert.throws(() => first.app.restore(room.id, { ...changed, digest: hash(changed) }, snapshot.digest), /受阻记录/)
  first.app.restore(room.id, completed, snapshot.digest)
  assert.equal(first.tasks()[0].status, 'submitted')
  assert.equal(first.tasks()[0].text, '已按记录核算')
  assert.deepEqual(await first.command('reply', 'provide', input), { taskId: 'draft' })
  assert.equal(first.calls.length, 1)
})

test('调用异常、模型授权错误和未满足的等待条件都不能靠补资料解除', async t => {
  let count = 0
  const { app, command, tasks, calls } = fixture(t, {
    generate: async () => {
      if (++count <= 2) throw new Error(count === 1 ? 'CLOUD_UNAVAILABLE' : 'MODEL_UNAUTHORIZED')
      return '[[BLOCKED]]\n需补充数据'
    },
    generationError: () => '我目前无法联网查询实时天气。',
  })
  await command('plan', 'plan', plan)
  await app.idle()
  for (const key of ['network', 'permission']) {
    const task = tasks()[0]
    assert.equal(task.status, 'failed')
    assert.equal(task.canSupplement, undefined)
    await assert.rejects(command('reply', key, { ...answer, version: task.pauseId }))
    const { digest, ...changed } = app.snapshot(room.id) as { digest: string, links: [string, Detail][] }
    changed.links[0][1].modelBlockId = task.pauseId
    assert.throws(() => app.restore(room.id, { ...changed, digest: hash(changed) }, digest), /受阻记录/)
    await command('retry', key + '-retry', { taskId: task.id, pauseId: task.pauseId })
    await app.idle()
  }
  assert.equal(tasks()[0].canSupplement, true)
  await command('pause', 'hold', { taskId: 'draft', pauseId: tasks()[0].pauseId, waits: ['approval'] })
  assert.equal(tasks()[0].canSupplement, undefined)
  await assert.rejects(command('reply', 'blocked', { ...answer, version: tasks()[0].pauseId }))
  assert.equal(calls.length, 3)
})

test('上游改版使旧问题失效，核对并验收新材料后可重试，不会卡在旧问题', async t => {
  const outputs = ['已核实 2025 年数据', '[[NEEDS_INPUT]]\n缺哪个月份？', '按最新资料完成统计']
  const { app, command, calls, tasks } = fixture(t, { generate: async () => outputs.shift()! })
  await command('plan', 'plan', { steps: [
    { id: 'source', assigneeId: 'editor', title: '核对原始数据' },
    { ...plan.steps[0], dependsOn: ['source'] },
  ] })
  await app.idle()
  await command('accept', 'old', { taskId: 'source', version: 'v1' })
  await app.idle()
  assert.equal(tasks()[1].status, 'awaitingReply')
  const revised = await command('revise', 'correction', { taskId: 'source', version: 'v1', text: '2026 年数据' }) as { taskId: string }
  assert.equal(tasks()[1].status, 'failed')
  await assert.rejects(command('reply', 'late', { ...answer, version: 'q1' }), /已变化/)
  const retry = () => command('retry', 'retry', { taskId: 'draft', pauseId: tasks()[1].pauseId })
  await assert.rejects(retry(), /验收新版/)
  await command('accept', 'new', revised)
  const replacement = await retry() as { taskId: string }
  await app.idle()
  assert.match(calls[2].prompt, /2026 年数据/)
  assert.doesNotMatch(calls[2].prompt, /缺哪个月份|2025 年数据/)
  assert.equal(tasks().find(row => row.id === replacement.taskId)?.text, '按最新资料完成统计')
})

test('已提交任务收到原稿修改要求后仍可追问，收到补充才生成第二版，旧稿与私人补充不公开', async t => {
  const outputs = ['[[RESULT]]\n原始草稿', '[[NEEDS_INPUT]]\n具体补充哪一节？', '[[RESULT]]\n修改后的正文']
  const published: TaskTurn[] = []
  const { app, command, calls, tasks, posts } = fixture(t, {
    generate: async () => outputs.shift()!,
    postTaskTurn: async turn => { published.push(turn); return { id: 'plain' } },
  })
  await command('direct', 'original', { ...weather, text: '整理报告' })
  await app.idle()
  const taskId = tasks()[0].id
  await command('reply', 'first', { ...answer, taskId, text: '加入年度数据' })
  await app.idle()
  assert.equal(tasks()[0].status, 'awaitingReply')
  assert.equal(tasks()[0].version, 'q1')
  assert.equal(tasks()[0].questionMessageId, undefined)
  await command('reply', 'second', { ...answer, taskId, version: 'q1', text: '第四节' })
  await app.idle()
  assert.match(calls[2].prompt, /原始草稿[\s\S]*加入年度数据[\s\S]*具体补充哪一节[\s\S]*第四节/)
  assert.equal(tasks()[0].version, 'v2')
  assert.equal(tasks()[0].text, '修改后的正文')
  assert.deepEqual(published.map(turn => turn.text), ['原始草稿'])
  assert.doesNotMatch(JSON.stringify(posts), /修改后的正文|具体补充|第四节|加入年度数据/)
  const restored = fixture(t)
  restored.app.restore(room.id, app.snapshot(room.id))
  assert.equal(restored.tasks()[0].version, 'v2')
})

test('群主多轮回复交给原执行者，沿用原任务和派工来源，不公开正文或重复生成', async t => {
  const { app, command, calls, posts, tasks } = fixture(t)
  await command('direct', 'source', { agentId: 'writer', text: '计算年度增幅' })
  await app.idle()
  const taskId = tasks()[0].id
  const first = { ...answer, taskId }
  const send = () => command('reply', 'first', first)
  const results = await Promise.all([send(), send()])
  assert.deepEqual(results, [{ taskId }, { taskId }])
  await app.idle()
  assert.equal(tasks()[0].version, 'v2')
  assert.equal(tasks()[0].text, '已改按净额统计')
  assert.equal(calls[1].inlineTitle, undefined)
  assert.match(calls[1].prompt, /计算年度增幅[\s\S]*增幅按毛额统计[\s\S]*净额 316 万元/)
  const second = { ...first, version: 'v2', text: '只对比 2025 和 2026 年' }
  await command('reply', 'second', second)
  await app.idle()
  assert.deepEqual(await send(), { taskId })
  await assert.rejects(command('reply', 'first', second), /同一请求/)
  await assert.rejects(command('reply', 'late', first), /候选版本/)
  assert.equal(calls.length, 3)
  assert.ok(calls.every(job => job.taskId === taskId && job.agentId === 'writer' && job.sourceMessageId === 'source'))
  assert.match(calls[2].prompt, /计算年度增幅[\s\S]*已改按净额统计[\s\S]*净额 316 万元[\s\S]*2025 和 2026/)
  assert.equal(tasks().length, 1)
  assert.equal(tasks()[0].version, 'v3')
  assert.equal(tasks()[0].text, '已完成统计')
  assert.equal(tasks()[0].status, 'submitted')
  assert.doesNotMatch(JSON.stringify([posts, app.view(room.id)!.events]), /净额 316 万元|2025 和 2026|增幅按毛额统计|已改按净额统计/)
  const snapshot = app.snapshot(room.id) as { documents: [string, { text: string }][] }
  assert.deepEqual(snapshot.documents.map(([, doc]) => doc.text), ['增幅按毛额统计', '已改按净额统计', '已完成统计'])
})

test('未核实的版本、执行者、授权和输入不能撤回候选，已验收版本不可继续回复', async t => {
  let licensed = true, basis = 'initial'
  const { app, command, tasks, calls } = fixture(t, { authorize: async () => licensed, basis: () => basis })
  await command('plan', 'plan', plan)
  await app.idle()
  const reply = (patch: Input = {}) => command('reply', 'answer', { ...answer, ...patch })
  for (const patch of [{ version: undefined }, { version: 'v2' }, { expectedAssigneeId: undefined },
    { expectedAssigneeId: 'editor' }, { text: '  ' }, { text: '字'.repeat(8001) }, { agentId: 'writer' }]) {
    await assert.rejects(reply(patch))
  }
  licensed = false
  await assert.rejects(reply(), /调度资格/)
  licensed = true
  basis = 'new'
  await assert.rejects(reply(), /项目记忆/)
  basis = 'initial'
  app.ensure({ ...room, agentIds: ['editor', 'manager'] }, roster)
  await assert.rejects(reply(), /执行者/)
  app.ensure(room, roster)
  assert.equal(calls.length, 1)
  assert.equal(tasks()[0].text, '增幅按毛额统计')
  await reply({ text: '字'.repeat(8000) })
  await app.idle()
  await command('accept', 'accept', { taskId: 'draft', version: 'v2' })
  await assert.rejects(command('reply', 'accepted', { ...answer, version: 'v2' }), /候选版本/)
  assert.equal(tasks()[0].status, 'accepted')
  assert.equal(calls.length, 2)
})

test('回复后生成失败，移交和重试仍使用原稿与回复，只接受匹配原回执的内容', async t => {
  let first = true
  const source = fixture(t, { generate: async () => {
    if (!first) throw new Error('模型临时不可用')
    first = false
    return '增幅按毛额统计'
  } })
  await source.command('plan', 'plan', plan)
  await source.app.idle()
  await source.command('reply', 'answer', answer)
  await source.app.idle()
  assert.equal(source.tasks()[0].status, 'failed')
  const saved = source.app.snapshot(room.id) as { links: [string, Detail][], digest: string }
  const relay = fixture(t, { generate: async () => '重试成功' })
  const { digest: _digest, ...changed } = structuredClone(saved)
  changed.links[0][1].replies![0].text = '换了一条回复'
  assert.throws(() => relay.app.restore(room.id, { ...changed, digest: hash(changed) }), /原始回执/)
  relay.app.restore(room.id, saved)
  assert.deepEqual(await relay.command('reply', 'answer', answer), { taskId: 'draft' })
  assert.equal(relay.calls.length, 0)
  await relay.command('retry', 'retry', { taskId: 'draft', pauseId: relay.tasks()[0].pauseId })
  await relay.app.idle()
  assert.equal(relay.calls.length, 1)
  assert.match(relay.calls[0].prompt, /增幅按毛额统计[\s\S]*净额 316 万元/)
  assert.equal(relay.tasks()[0].version, 'v2')
  assert.equal(relay.tasks()[0].text, '重试成功')
})

test('按已验收前置材料回复，待新稿验收后才可向下游提供；上游更改后拒绝按旧依据继续', async t => {
  const { app, command, tasks, calls } = fixture(t)
  await command('plan', 'plan', { steps: [
    { id: 'source', assigneeId: 'editor', title: '核对原始数据' },
    { ...plan.steps[0], dependsOn: ['source'] },
    { id: 'final', assigneeId: 'editor', title: '制作图表', dependsOn: ['draft'] },
  ] })
  await app.idle()
  await command('accept', 'accept-source', { taskId: 'source', version: 'v1' })
  await app.idle()
  await command('reply', 'answer', answer)
  await app.idle()
  assert.match(calls[2].prompt, /已验收材料 1 · v1[\s\S]*增幅按毛额统计[\s\S]*已改按净额统计[\s\S]*净额 316 万元/)
  assert.equal(tasks().find(row => row.id === 'final')?.status, 'waiting')
  await command('revise', 'correction', { taskId: 'source', version: 'v1', text: '更正了年度数据' })
  await assert.rejects(command('reply', 'stale', { ...answer, version: 'v2' }), /前置成果/)
  assert.equal(calls.length, 3)
  assert.equal(tasks().find(row => row.id === 'draft')?.text, '已完成统计')
})

test('外部协作的候选不能通过回复转成本机生成', async t => {
  const grant: PartnerResult['grant'] = {
    id: 'grant', conversationId: 'translation', requesterId: owner, ownerId: 'reader', agentId: 'guest',
    taskId: 'draft', payerId: owner, modelId: 'translator', materialVersion: 'chapter-v1',
    duration: 'once', status: 'active', revision: 1, createdAt: 1, expiresAt: Date.now() + 60_000,
    approvals: { invite: true, cooperate: true, materials: true, memoryHistory: true, payment: true },
  }
  const { app, command, calls } = fixture(t, { partnerGrant: async () => grant, finishPartner: async () => {} })
  app.ensure({ ...room, id: grant.conversationId, kind: 'task', parentId: room.id, managerId: 'sub-manager',
    agentIds: ['writer', 'guest', 'sub-manager'] }, [...roster,
    { id: 'guest', name: '翻译', role: '译者', ownerId: 'reader', ownerName: '对方', shared: true }])
  await app.receivePartnerResult({
    grant, requestId: 'assignment', replyId: 'guest-result', agentName: '翻译', title: '翻译', text: '请核对年份',
  })
  await assert.rejects(command('reply', 'reply', {
    ...answer, conversationId: grant.conversationId, expectedAssigneeId: grant.agentId,
  }), /执行者/)
  assert.equal(calls.length, 0)
  assert.equal(app.view(grant.conversationId)!.tasks[0].text, '请核对年份')
})
