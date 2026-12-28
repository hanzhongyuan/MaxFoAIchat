import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { Learning } from '../src/host/learning.ts'
import { embeddingInfo } from '../src/host/embeddings.ts'
import type { Agent, ProjectView, Settings, TaskView } from '../src/shared/api.ts'

const settings: Settings = {
  workspace: '', notifications: false, retryCount: 3, retentionDays: 7, skillDepth: 8,
  model: { provider: 'demo', model: 'local-fixture', endpoint: 'http://127.0.0.1:11434/v1', effort: 'default', roles: ['chat', 'planning'] },
}
const alice: Agent = { id: 'a', name: '小程', role: '写作', ownerId: 'me', ownerName: '我', shared: false }
const bob: Agent = { ...alice, id: 'b', name: '小林' }
const foreign: Agent = { ...alice, id: 'other', ownerId: 'other-account', shared: true }

function task(id: string, month: number, extra: Partial<TaskView> = {}): TaskView {
  return { id, title: month + ' 月月报', status: 'accepted', version: 'v1', dependsOn: [], assigneeId: alice.id,
    text: '# ' + month + ' 月月报\n## 进展\n私人样本' + month + '\n## 风险\n无\n## 计划\n待核对', ...extra }
}

function setup(t: TestContext, fetch?: typeof globalThis.fetch) {
  const db = new SqliteStore()
  const config = structuredClone(settings)
  if (fetch) config.model.provider = 'local'
  const access = new Set(['a', 'b'])
  const options = {
    accountId: 'me', agents: () => [alice, bob, foreign], settings: () => config, fetch,
    canUse: (id: string) => access.has(id),
  }
  const learning = new Learning(db, options)
  t.after(async () => { await learning.close(); db.close() })
  const project: ProjectView = { conversationId: 'project', goal: '年度报告', status: 'active', events: [], tasks: [] }
  function observe(work: TaskView, feedback: Parameters<Learning['observe']>[2] = 'accepted') {
    const current = { ...project, tasks: [work] }
    return learning.observe(current, work, feedback)
  }
  return { db, config, access, options, learning, observe }
}

function fixture(reply: (messages: {role: string; content: string}[]) => string): typeof globalThis.fetch {
  return async (url, init) => {
    assert.match(String(url), /^http:\/\/127\.0\.0\.1:11434\/v1\/chat\/completions$/)
    assert.equal(init?.redirect, 'error')
    const prompt = JSON.parse(String(init?.body))
    const content = reply(prompt.messages)
    const frame = { id: 'fixture', choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
  }
}

function correct(messages: {role: string; content: string}[]) {
  const input = JSON.parse(messages[1].content) as { name: string; value: string }[]
  return input.reverse().map(item => '## ' + item.name + '\n' + (item.value || '未提供')).join('\n\n')
}

test('P22 · revisions, duplicate payloads and one task split across ids never create an independent second case', async t => {
  const { db, options, learning, observe } = setup(t)
  const first = task('A', 1)
  await observe(first)
  await observe(first)
  assert.ok(learning.suggest('a', 'project', '月报')[0].includes('1 成，0 败'))
  await observe(first, 'changed')
  learning.linkRevision('project', 'A', 'A-edit')
  await observe(task('A-edit', 2, { version: 'v2' }))
  await observe(task('A-copy', 1))
  await observe(task('A-unknown', 3, { version: 'v2' }))
  await observe(task('A-part', 1, { text: '## 进展\n另一次交接\n## 风险\n暂无\n## 计划\n待定' }))
  assert.deepEqual(learning.list(), [])
  await observe(task('B', 2, { text: '## 进展\n独立二月交付\n## 风险\n暂无\n## 计划\n待定' }))
  const next = new Learning(db, options)
  assert.equal(next.list().length, 1)
  assert.equal(next.list()[0].status, '待试跑')
  assert.ok(!JSON.stringify(next.list()).includes('私人样本'))
  const suggestions = next.suggest('a', 'project', '生成月报')
  assert.match(suggestions[0], /经验线索/)
  assert.ok(!suggestions[0].includes('可选技能'))
  await next.close()
})

test('confirmed correction counts once; additions and unverified failures do not penalize a method', async t => {
  const { learning, observe } = setup(t)
  const a1 = task('A', 1)
  await observe(a1)
  await observe(a1, 'corrected')
  await observe(a1, 'corrected')
  assert.deepEqual(learning.suggest('a', 'project', '生成月报'), [])
  await observe(task('B', 2))
  assert.equal(learning.list().length, 0)
  assert.match(learning.suggest('a', 'project', '月报')[0], /2 成，1 败/)
  await observe(task('B', 2), 'changed')
  await observe(task('C', 4, { status: 'failed' }), 'error')
  assert.match(learning.suggest('a', 'project', '月报')[0], /2 成，1 败/)
  learning.linkRevision('project', 'A', 'A-fixed')
  await observe(task('A-fixed', 3, { version: 'v2' }))
  assert.equal(learning.list()[0].status, '待试跑')
  assert.match(learning.suggest('a', 'project', '月报')[0], /3 成，1 败/)
})

test('actual local trial adapter receives synthetic samples only, and only the creator sees a validated skill', async t => {
  let calls = 0
  const { learning, observe, access, config } = setup(t, fixture(messages => {
    calls++
    assert.equal(messages.length, 2)
    assert.ok(!JSON.stringify(messages).includes('私人样本'))
    return correct(messages)
  }))
  await observe(task('A', 1))
  assert.equal(calls, 0)
  const second = task('B', 2)
  await Promise.all([observe(second), observe(second)])
  assert.equal(calls, 2)
  assert.equal(learning.list()[0].status, '已启用')
  assert.match(learning.suggest('a', 'project', '请写月报')[0], /可选技能/)
  if (embeddingInfo().kind === 'builtin') {
    assert.match(learning.suggest('a', 'project', 'monthly report')[0], /可选技能/)
    assert.deepEqual(learning.suggest('a', 'project', 'annual report'), [])
  }
  assert.deepEqual(learning.suggest('a', 'project', '翻译第三章\n\n项目目标\n提交一份月报'), [])
  assert.match(learning.suggest('b', 'project', '请写月报')[0], /经验线索/)
  assert.deepEqual(learning.suggest('other', 'project', '月报'), [])
  assert.deepEqual(learning.suggest('a', 'different', '月报'), [])
  assert.deepEqual(learning.suggest('a', 'project', '填写预算'), [])
  config.model.model = 'different'
  assert.equal(learning.list()[0].status, '待复核')
  assert.match(learning.suggest('a', 'project', '月报')[0], /经验线索/)
  access.delete('a')
  assert.deepEqual(learning.suggest('a', 'project', '月报'), [])
  assert.deepEqual(learning.suggest('b', 'project', '月报'), [])
  assert.deepEqual(learning.list(), [])
})

test('incomplete evidence stays a draft, a failed test has no executable skill, and external owners are excluded', async t => {
  let calls = 0
  const { learning, config, observe } = setup(t, fixture(() => { calls++; return '模型没有核对栏目' }))
  config.model.roles = ['chat']
  await observe(task('A', 1, { status: 'submitted' }))
  await observe(task('secret', 4, { text: '## 进展\npassword=do-not-copy\n## 风险\n无' }))
  await observe(task('foreign', 5, { assigneeId: foreign.id }))
  await observe(task('demo', 3, { text: '本地演示候选稿\n## 进展\n良好\n## 风险\n无' }))
  await observe(task('plain', 7, { text: '真实验收不足以证明具体做法。' }))
  assert.deepEqual(learning.suggest('a', 'project', '月报'), [])
  await observe(task('first', 1))
  await observe(task('second', 2))
  assert.equal(learning.list()[0].status, '待试跑')
  assert.equal(calls, 0)
  config.model.roles.push('planning')
  await observe(task('third', 3))
  assert.equal(calls, 2)
  assert.equal(learning.list()[0].status, '试跑未通过')
  assert.match(learning.suggest('a', 'project', '月报')[0], /经验线索/)
})

test('text statistics runs the real read-only tool on multilingual fixtures before suggesting it', async t => {
  const { learning, observe } = setup(t)
  await observe(task('bad', 0, { title: '统计字符：abc', text: '共 5 个字符，1 行，UTF-8 占 3 字节。' }))
  await observe(task('first', 1, { title: '统计字数：中文', text: '【本机统计】共 2 个字符，1 行，UTF-8 占 6 字节。' }))
  assert.equal(learning.list().length, 0)
  await observe(task('second', 2, { title: '统计字符：a\nb', text: '共 3 个字符，2 行，UTF-8 占 3 字节。' }))
  assert.equal(learning.list()[0].status, '已启用')
  assert.match(learning.suggest('a', 'project', '统计字数：文档')[0], /可选技能/)
})

test('parallel acceptances from two authorized actors share the method, not the newly activated skill', async t => {
  let calls = 0
  const { learning, observe, access } = setup(t, fixture(messages => { calls++; return correct(messages) }))
  await Promise.all([observe(task('A', 1)), observe(task('B', 2, { assigneeId: bob.id }))])
  assert.equal(calls, 2)
  assert.equal(learning.list().length, 1)
  assert.match(learning.suggest('b', 'project', '月报')[0], /可选技能/)
  assert.match(learning.suggest('a', 'project', '月报')[0], /2 成，0 败/)
  access.delete('a')
  assert.deepEqual(learning.list(), [])
  assert.deepEqual(learning.suggest('b', 'project', '月报'), [])
})

test('a successor allocated before feedback inherits the later correction for the original delivery', async t => {
  const { learning, observe } = setup(t)
  await observe(task('A', 1))
  learning.linkRevision('project', 'A', 'edit')
  await observe(task('A', 1), 'corrected')
  await observe(task('edit', 3, { version: 'v2' }))
  assert.deepEqual(learning.list(), [])
  await observe(task('independent', 4))
  assert.equal(learning.list()[0].status, '待试跑')
  assert.match(learning.suggest('a', 'project', '月报')[0], /3 成，1 败/)
})
