import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { annotateImpacts } from '../src/host/impact.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, MemoryView, TaskView } from '../src/shared/api.ts'

async function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const folder = mkdtempDisposableSync(join(root, 'maxfo-impact-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const config = installation(realpathSync.native(folder.path), 'embedded')
  let session = new Session(config, cloud)
  t.after(async () => {
    await session.close()
    db.close()
    folder.remove()
  })
  const call = (action: string, input: Input = {}) => session.call(action, { requestId: randomUUID(), ...input })
  const user = { username: 'editor', password: randomUUID() }
  const owner = (await call('register', user)).data.session!.accountId
  const writer = (await call('agent.create', { name: '小程', role: '报告撰写' })).data.agents[0].id
  const create = async (title: string) =>
    (await call('create', { title, kind: 'project', agentIds: [writer] })).data.activeId!
  const id = await create('预算报告')
  const work = (action: string, input: Input) => call('project.' + action, { conversationId: id, ...input })
  const find = (data: AppState, key: string) => data.projects.find(p => p.conversationId === id)!.tasks
    .find(task => task.id === key)!
  async function ready(key: string) {
    const end = Date.now() + 15_000
    do {
      const task = find((await call('state')).data, key)
      if (task?.status === 'submitted') return task
      if (task?.status === 'failed') assert.fail(task.reason)
      await delay(35)
    } while (Date.now() < end)
    assert.fail('候选稿未提交 ' + key)
  }
  async function restart() {
    await session.close()
    session = new Session(config, cloud)
    return (await call('login', user)).data
  }
  return { id, owner, writer, call, work, ready, find, create, restart }
}

test('P21 · signed edits locate chapter and summary, keep the approval historical and require a fresh acceptance', async t => {
  const { id, owner, writer, call, work, ready, find, create, restart } = await fixture(t)
  const before = '项目预算上限为 500 万元'
  const after = '项目预算上限为 430 万元'
  const source = (await call('memory.save', { scopeId: id, text: before })).result as MemoryView
  const original = ['# 第一章 范围', '沿用原项目范围。', '# 第三章 成本', before + '。',
    '# 汇总', '按第三章核对年度支出。'].join('\r\n')
  await work('plan', { steps: [
    { id: 'chapter', title: '撰写年度报告', assigneeId: writer },
    { id: 'opaque', title: '整理原始整份文件', assigneeId: writer },
    { id: 'summary', title: '编制汇总', assigneeId: writer, dependsOn: ['chapter'] },
    { id: 'translation', title: '翻译汇总', assigneeId: writer, dependsOn: ['summary'] },
  ] })
  const draft = await ready('chapter')
  await work('revise', { taskId: draft.id, version: draft.version, text: original })
  await work('accept', { taskId: 'chapter', version: 'v2' })
  const summary = await ready('summary')
  await work('accept', { taskId: 'summary', version: summary.version })
  await ready('translation')
  const opaque = await ready('opaque')
  await work('revise', { taskId: 'opaque', version: opaque.version, text: '仅有整文件，无法追到用过的段落。' })
  await call('memory.propose', { scopeId: id, text: '额外调整建议待审批' })
  await call('memory.save', { scopeId: owner, text: '私人记忆不能进入项目' })
  const other = await create('另一个群')
  const separate = (await call('memory.save', { scopeId: other, text: after })).data
  assert.equal(find(separate, 'chapter').impact, undefined)
  const changed = (await call('memory.save', { ...source, text: after })).data
  const old = find(changed, 'chapter')
  assert.equal(old.status, 'accepted')
  assert.equal(old.text, original)
  assert.equal(old.impact?.coverage, 'locations')
  assert.equal(old.impact.reaccept, true)
  assert.deepEqual(old.impact.changes, [{ id: source.id, kind: 'updated', from: 1, to: 2, before, after }])
  assert.deepEqual(old.impact.locations.map(l => [l.label, l.line, l.evidence, l.sourceId]), [
    ['第三章 成本', 4, 'text', source.id], ['汇总', 6, 'section', source.id],
  ])
  assert.deepEqual(find(changed, 'summary').impact?.upstream, ['chapter'])
  assert.deepEqual(find(changed, 'translation').impact?.upstream, ['summary'])
  assert.equal(find(changed, 'opaque').impact?.coverage, 'whole')
  assert.equal(find(changed, 'opaque').impact?.locations.length, 0)
  assert.deepEqual(find(await restart(), 'chapter').impact, old.impact)
  const filename = '预算报告.md'
  const stale = { taskId: old.id, version: old.version }
  await assert.rejects(work('deliver', { ...stale, filename }), /记忆已变化/)
  await assert.rejects(work('accept', { taskId: 'opaque', version: 'v2' }), /记忆已变化/)
  await assert.rejects(work('revise', { taskId: 'summary', text: '先修改汇总' }), /前置/)
  const workspace = changed.settings!.workspace
  assert.ok(!readdirSync(workspace).includes(filename))
  const amended = original.replace(before, after)
  const revision = await work('revise', { ...stale, text: amended })
  const next = find(revision.data, (revision.result as { taskId: string }).taskId)
  assert.notEqual(next.id, old.id)
  assert.equal(next.impact, undefined)
  assert.equal(next.status, 'submitted')
  assert.deepEqual(next.revisionDiff, {
    beforeVersion: 'v2', afterVersion: 'v3', changed: ['修改「第三章 成本」'], unchanged: 2,
  })
  const fresh = { taskId: next.id, version: next.version }
  await assert.rejects(work('deliver', { ...fresh, filename }))
  await work('accept', fresh)
  const delivered = await work('deliver', { ...fresh, filename })
  assert.equal(find(delivered.data, next.id).status, 'delivered')
  assert.equal(find(delivered.data, old.id).text, original)
  assert.equal(readFileSync(join(workspace, filename), 'utf8'), amended)
})

test('P21 · additions and deletions are scoped, hidden history cannot be reconstructed from the old draft', async t => {
  const { id, writer, call, work, ready, find } = await fixture(t)
  await work('plan', { steps: [{ id: 'memo', title: '复核说明', assigneeId: writer }] })
  await ready('memo')
  const text = '被删除的旧项目条款'
  const newRow = await call('memory.save', { scopeId: id, text })
  const source = newRow.result as MemoryView
  assert.equal(find(newRow.data, 'memo').impact?.changes[0].kind, 'added')
  await work('revise', { taskId: 'memo', text: '# 说明\n[记忆:' + source.id + '] ' + text })
  const deleted = (await call('memory.delete', { ...source })).data
  const impact = find(deleted, 'memo').impact!
  assert.deepEqual(impact.changes, [{ id: source.id, kind: 'removed', from: source.version }])
  assert.equal(impact.coverage, 'whole')
  assert.deepEqual(impact.locations, [])
  assert.ok(!JSON.stringify(impact).includes(text))
})

test('P21 · explicit references, incomplete evidence and dependent summaries stay distinct', () => {
  const make = (id: string, text: string, dependsOn: string[] = []): TaskView =>
    ({ id, title: id, text, dependsOn, assigneeId: 'a', status: 'accepted', version: 'v1' })
  const input = make('input', '# 第三章\n' + '背景'.repeat(120) +
    '[记忆:M42] 原口径\n# 第四章\n见第三章\n汇总：参见第四章')
  const summary = make('summary', '汇总稿', ['input'])
  const current = make('current', '独立稿')
  const unknown = make('legacy', '旧稿缺少版本依据')
  const oversized = make('large', '[记忆:M42]' + '测'.repeat(500_001))
  const tasks = [summary, current, input, unknown, oversized]
  const bases = new Map([['input', 'old'], ['summary', 'new'], ['current', 'new'], ['large', 'old']])
  let reads = 0
  const prefix = '条件说明'.repeat(80)
  annotateImpacts({ basis: () => 'new', changesSince(scope, prior) {
    reads++
    assert.equal(scope, 'room')
    assert.equal(prior, 'old')
    return { complete: true, changes: [{ id: 'M42', kind: 'updated', from: 1, to: 2,
      before: prefix + '甲', after: prefix + '乙' }] }
  } }, 'room', tasks, bases)
  assert.equal(reads, 1)
  assert.equal(input.impact?.coverage, 'locations')
  assert.deepEqual(input.impact.locations.map(l => l.evidence), ['reference', 'section', 'section'])
  assert.match(input.impact.locations[0].excerpt, /记忆:M42/)
  assert.match(input.impact.changes[0].after!, /乙$/)
  assert.equal(unknown.impact?.coverage, 'whole')
  assert.equal(oversized.impact?.coverage, 'whole')
  assert.equal(current.impact, undefined)
  assert.deepEqual(summary.impact?.upstream, ['input'])
  assert.equal(summary.impact?.coverage, 'whole')
})

test('P21 · only changed claims produce leads, ambiguous or truncated evidence keeps the whole draft on review', () => {
  const text = '# 第一章\n采购范围沿用旧稿。\n# 第三章\n总预算为 500 万元。'
  const candidate: TaskView = {
    id: 'candidate', title: '审阅', assigneeId: 'writer', text, status: 'accepted', version: 'v2', dependsOn: [],
  }
  const bases = new Map([['candidate', 'old']])
  const source = {
    basis: () => 'current',
    changesSince: () => ({
      complete: true,
      changes: [{ id: 'A', kind: 'updated' as const, from: 1, to: 2,
        before: '采购范围沿用旧稿。总预算为500万元。', after: '采购范围沿用旧稿。总预算为430万元。' }],
    }),
  }
  annotateImpacts(source, 'room', [candidate], bases)
  assert.deepEqual(candidate.impact?.locations.map(loc => loc.line), [4])
  assert.equal(candidate.impact?.coverage, 'locations')
  const partlyKnown = { ...candidate, text: '总预算为500万元。\n'.repeat(55) }
  annotateImpacts(source, 'room', [partlyKnown], bases)
  assert.equal(partlyKnown.impact?.coverage, 'whole')
  assert.equal(partlyKnown.impact?.locations.length, 48)
  const uncertain = { ...candidate }
  annotateImpacts({ ...source, changesSince: () => ({ ...source.changesSince(), complete: false }) },
    'room', [uncertain], bases)
  assert.equal(uncertain.impact?.coverage, 'whole')
  assert.equal(uncertain.impact?.locations[0].line, 4)
})

test('P21 · the actual comparison includes moved sections and edits to whitespace, and allows unchanged revalidation', () => {
  const source = { basis: () => 'current', changesSince: () => assert.fail('no memory edit') }
  function diff(old: string, text: string) {
    const draft: TaskView = {
      id: 'report', title: '年报', assigneeId: 'writer', version: 'v3', text, dependsOn: [], status: 'submitted',
    }
    annotateImpacts(source, 'room', [draft], new Map([[draft.id, 'current']]),
      new Map([[draft.id, { version: 'v2', text: old }]]))
    return draft.revisionDiff!
  }
  const one = '# 第一章\n总则\n', two = '# 第二章\n附件\n'
  assert.deepEqual(diff(one + two, one + two).changed, [])
  assert.deepEqual(diff(one + two, two + one).changed, ['移动「第一章」'])
  const revised = diff(one + two, one.replace('总则', '总则 ') + two)
  assert.deepEqual(revised.changed, ['修改「第一章」'])
  assert.equal(revised.unchanged, 1)
  assert.deepEqual(diff(one + two, two).changed, ['删除「第一章」'])
  assert.deepEqual(diff(two, one + two).changed, ['新增「第一章」'])
})
