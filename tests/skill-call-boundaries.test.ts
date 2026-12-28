import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { SkillManager, type Actor, type SkillHandlers, type SkillRef } from '../src/harness/skills/index.ts'

const owner = { scopeId: 'reports', agentId: 'author' }
const reader = { ...owner, agentId: 'reader' }
const plan = { samples: [{ id: 'chart', input: [1, 2], expected: 2 }] }
const pass = () => ({ passed: true, evidence: '两个数据点' })
const done = (value: unknown) => ({ status: 'complete' as const, value })

function library(t: TestContext) {
  const db = new SqliteStore()
  t.after(() => db.close())
  return (maxSkillDepth = 8) => new SkillManager(db, {
    authorize: () => true, verifyOrigin: () => true, maxSkillDepth,
  })
}

async function activate(manager: SkillManager, actor: Actor, ref: SkillRef) {
  const batch = await manager.trial(actor, ref, plan, pass)
  assert.equal(batch.status, 'passed', batch.reason)
  return ref
}

async function publish(manager: SkillManager, author: Actor, format: string) {
  const chart = await activate(manager, author, manager.draft(author, {
    name: '绘图', summary: '数据制图', instructions: format,
  }))
  const report = await activate(manager, author, manager.draft(author, {
    name: '月报', summary: '月度汇总', instructions: '附图', dependencies: [chart],
    steps: [{ id: 'plot', instructions: '绘图', childId: chart.skillId }],
  }))
  return { chart, report }
}

test('跨库转发的月报副本恢复旧子版本时先拦截跨版递归，再按可调深度判定独立副本', async t => {
  const source = library(t)()
  const relay = library(t)()
  const open = library(t)
  const target = open(2)
  const sender = { ...owner, agentId: 'relay' }
  const { chart, report } = await publish(source, owner, 'PNG')
  const next = await activate(source, owner, source.draft(owner, {
    name: '绘图新版', summary: '数据制图', instructions: 'SVG',
  }, chart))
  const relayReport = relay.receive(sender, owner.agentId, source.forward(owner, report, sender))
  const relayChart = relay.receptions(sender).find(r => r.incomingSkillId === chart.skillId)!.local
  await activate(relay, sender, relayChart)
  await activate(relay, sender, relayReport)
  const current = await activate(target, reader, target.receive(reader, owner.agentId, source.forward(owner, next, reader)))
  const received = target.receive(reader, sender.agentId, relay.forward(sender, relayReport, reader))
  const old = target.receptions(reader).find(r => r.forwardedBy === sender.agentId && r.incomingSkillId === relayChart.skillId)!.local
  assert.deepEqual(old, { skillId: current.skillId, revision: chart.revision })
  await activate(target, reader, old)
  await activate(target, reader, received)
  const copy = await activate(target, reader, target.copy(reader, received))
  const separate = await activate(target, reader, target.copy(reader, current))
  const run = { id: 'paused', input: [1, 2] }
  const paused = await target.execute(reader, copy, run, { instruction: ({ skill }) => {
    assert.equal(skill.revision, old.revision)
    return { status: 'waiting', reason: '等待格式确认' }
  } })
  assert.equal(paused.status, 'waiting')
  assert.equal((await target.verifyDependency(reader, copy, current, plan, pass)).status, 'passed')
  assert.deepEqual(target.load(reader, received).dependencies, [old])
  assert.deepEqual(target.load(reader, copy).dependencies, [current])

  const attempts: number[] = []
  const handlers: SkillHandlers = { instruction: async ({ skill, path }, invoke) => {
    if (skill.skillId === separate.skillId) {
      assert.deepEqual(path.map(s => s.skillId), [copy.skillId, current.skillId, separate.skillId])
      return done('SVG')
    }
    attempts.push(skill.revision)
    await assert.rejects(invoke(current, '不同参数', 'same'), /Recursive skill path: 月报 → 绘图(新版)? → 绘图新版/)
    if (skill.revision === old.revision) {
      await assert.rejects(invoke(separate, {}, 'copy'), /Skill depth limit 2: 月报 → 绘图 → 绘图新版/)
      return done('PNG')
    }
    return invoke(separate, {}, 'copy')
  } }
  assert.deepEqual(await open(2).execute(reader, copy, run, handlers), done('PNG'))
  assert.deepEqual(await open(3).execute(reader, copy, { ...run, id: 'next' }, handlers), done('SVG'))
  assert.deepEqual(attempts, [old.revision, current.revision])
})

test('两个转发方的父子编号和修订都相同，复制后仍按各自身份调用，不能交叉换版', async t => {
  const target = library(t)()
  const importCopy = async (sender: string, format: string) => {
    const source = library(t)()
    const actor = { ...owner, agentId: sender }
    const { report, chart } = await publish(source, actor, format)
    const packet = source.forward(actor, report, reader)
    // 两个独立的发送库恰好都把月报编为 42 号、绘图编为 17 号。
    packet.skillId = '42'
    packet.children[0].skillId = '17'
    packet.document.dependencies![0].skillId = '17'
    packet.document.steps![0].childId = '17'
    const local = target.receive(reader, sender, packet)
    const child = target.receptions(reader).find(r => r.forwardedBy === sender && r.incomingSkillId === '17')!.local
    await activate(target, reader, child)
    await activate(target, reader, local)
    const copy = await activate(target, reader, target.copy(reader, local))
    assert.deepEqual(target.load(reader, copy).dependencies, [child])
    assert.equal(target.load(reader, child).instructions, format)
    return { child, copy, chart, source, actor }
  }
  const a = await importCopy('甲', 'PNG')
  const b = await importCopy('乙', 'SVG')
  assert.notEqual(a.child.skillId, b.child.skillId)
  const next = await activate(b.source, b.actor, b.source.draft(b.actor, {
    name: '绘图', summary: '数据制图', instructions: 'PDF',
  }, b.chart))
  const packet = b.source.forward(b.actor, next, reader)
  packet.skillId = '17'
  const upgrade = await activate(target, reader, target.receive(reader, b.actor.agentId, packet))
  assert.deepEqual(upgrade, { skillId: b.child.skillId, revision: 2 })
  await assert.rejects(target.verifyDependency(reader, a.copy, upgrade, plan, pass), /No matching child/)
  const result = await target.execute(reader, a.copy, { id: 'combined', input: [] }, {
    instruction: ({ skill, path }, invoke) => {
      if (skill.skillId === a.child.skillId) return invoke(b.copy, [], 'compare')
      assert.deepEqual(path.map(s => s.skillId), [a.copy.skillId, a.child.skillId, b.copy.skillId, b.child.skillId])
      return done([skill.creatorAgentId, skill.revision])
    },
  })
  assert.deepEqual(result, done(['乙', 1]))
})

test('九个同名独立副本动态嵌套，调高默认上限后可续跑第九层，但不能回到首层', async t => {
  const open = library(t)
  const manager = open()
  const first = await activate(manager, owner, manager.draft(owner, {
    name: '校验', summary: '检查图表', instructions: '逐层复核',
  }))
  const chain = [first]
  while (chain.length < 9) chain.push(await activate(manager, owner, manager.copy(owner, first)))
  const run = { id: 'adjust-depth', input: {} }
  const visited: number[] = []
  const handlers: SkillHandlers = { instruction: async ({ path }, invoke) => {
    const depth = path.length
    visited.push(depth)
    if (depth < chain.length) return invoke(chain[depth], {}, 'next')
    await assert.rejects(invoke(first, '另一个参数', 'back'), /Recursive skill path/)
    return done(depth)
  } }
  await assert.rejects(manager.execute(owner, first, run, handlers), /Skill depth limit 8: (校验 → ){8}校验/)
  assert.deepEqual(visited, [1, 2, 3, 4, 5, 6, 7, 8])
  visited.length = 0
  assert.deepEqual(await open(9).execute(owner, first, run, handlers), done(9))
  assert.deepEqual(visited, [1, 2, 3, 4, 5, 6, 7, 8, 9])
})
