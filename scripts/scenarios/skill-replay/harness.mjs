/** Direct public SkillManager exercises. Test adapters perform arithmetic only.
 * The original author libraries, receiver and browser account never share data.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join, resolve } from 'node:path'
import { SkillManager, learningManifest } from '../../../src/harness/skills/index.ts'
import { Learning } from '../../../src/host/learning.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'

const base = resolve(import.meta.dirname, '../../../artifacts/skill-replay')
mkdirSync(base, { recursive: true })
const dir = mkdtempSync(join(base, 'harness-'))
console.log('证据目录', dir)
const save = (file, data) => writeFileSync(join(dir, file + '.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
const source = ['scripts/scenarios/skill-replay/harness.mjs', 'src/host/learning.ts', 'src/host/skills.ts',
  ...['manager', 'library', 'trials', 'types'].map(name => 'src/harness/skills/' + name + '.ts')]
save('inputs', Object.fromEntries(source.map(file =>
  [file, createHash('sha256').update(readFileSync(file)).digest('hex')])))
const temp = mkdtempDisposableSync(join(base, 'private-'))
const handles = new Set()
function open(name) {
  const store = new SqliteStore(join(temp.path, name + '.sqlite'))
  handles.add(store)
  return store
}
function close(store) { store.close(); handles.delete(store) }
const reader = { agentId: '小禾', scopeId: '双仓对账' }
const result = value => ({ status: 'complete', value })
const plan = (...samples) => ({ samples })
const sample = (id, input, expected) => ({ id, input, expected })
const verdict = (actual, expected) => ({
  passed: isDeepStrictEqual(actual, expected), evidence: JSON.stringify({ actual, expected }),
})
const proof = batch => ({
  id: batch.id, status: batch.status, root: batch.graph.root, candidate: batch.candidate, base: batch.base,
  bindings: batch.graph.pins, affected: batch.impact.steps, cases: batch.plan.samples.map((s, i) => ({
    ...s, passed: batch.attempts[i]?.passed, output: JSON.parse(batch.attempts[i]?.evidence ?? 'null')?.actual,
  })),
})
async function released(manager, actor, draft, test, evaluate) {
  const batch = await manager.trial(actor, draft, test, evaluate)
  assert.equal(batch.status, 'passed', JSON.stringify(proof(batch)))
  return draft
}
const caught = async (fn, expected) => {
  try { await fn() }
  catch (error) { assert.match(error.message, expected); return error.message }
  assert.fail('预期拒绝操作，实际成功')
}
const reasons = {}

// The sender's exported numbers are deliberately mapped to the same legacy
// numbers in two independent source catalogues. No receiver records are edited.
const manifests = new Map()
function register(sender, packet) {
  const index = sender + '/' + packet.identity + '/' + packet.revision
  manifests.set(index, structuredClone(packet))
  for (const child of packet.children) register(sender, child)
  return packet
}
const options = {
  authorize: ({ actor, owner }) => actor.agentId === owner.agentId && actor.scopeId === owner.scopeId,
  verifyOrigin: (data, sender) => isDeepStrictEqual(manifests.get(sender + '/' + data.identity + '/' + data.revision), data),
}
function packetFor(manager, actor, ref) {
  const packet = manager.forward(actor, ref, reader)
  function renumber(item) {
    item.skillId = item.children.length ? '42' : '17'
    for (const child of item.children) renumber(child)
    for (const dep of item.document.dependencies ?? []) dep.skillId = '17'
    for (const step of item.document.steps ?? []) if (step.childId) step.childId = '17'
  }
  renumber(packet)
  return register(actor.agentId, packet)
}

// Two warehouses can contain duplicate SKUs. Quantities and SKU counts differ.
const shipment = {
  北仓: [{ code: 'MX-01', qty: 4 }, { code: 'MX-01', qty: 3 }, { code: 'QY-02', qty: 6 }],
  南仓: [{ code: 'TS-09', qty: 7 }, { code: 'TS-09', qty: 4 }],
}
const countQty = '各行数量求和，输出数值和单位'
const countV3 = '各行数量求和，单位字段改名计量单位'
const countSku = '按商品编码去重，输出品种数和单位'
function count(instruction, rows) {
  if (instruction === countSku) return { 数值: new Set(rows.map(row => row.code)).size, 单位: '种' }
  assert.ok([countQty, countV3].includes(instruction))
  const n = rows.reduce((sum, row) => sum + row.qty, 0)
  return instruction === countV3 ? { 数值: n, 计量单位: '件' } : { 数值: n, 单位: '件' }
}
const asChild = instructions => ({ name: '仓库计数', summary: '按库位统计入库数据', instructions })
const childTest = instruction => plan(
  sample('北仓', shipment.北仓, instruction === countSku ? { 数值: 2, 单位: '种' }
    : instruction === countV3 ? { 数值: 13, 计量单位: '件' } : { 数值: 13, 单位: '件' }),
  sample('空仓', [], instruction === countSku ? { 数值: 0, 单位: '种' }
    : instruction === countV3 ? { 数值: 0, 计量单位: '件' } : { 数值: 0, 单位: '件' }))
const evaluateChild = ({ skill, sample }) => verdict(count(skill.instructions, sample.input), sample.expected)
const summarize = (north, south, label) => label === '显示单位'
  ? [north.数值 + String(north.单位), south.数值 + String(south.单位)]
  : [north.数值, south.数值]
function report(child, units = false) {
  return {
    name: units ? '双仓带单位周报' : '双仓月报', summary: '分别列出北仓和南仓统计数据',
    instructions: '提取两仓数据，逐仓计数并汇总', dependencies: [child],
    steps: [
      { id: '北仓', instructions: '读取北仓', reads: [] },
      { id: '南仓', instructions: '读取南仓', reads: [] },
      { id: '北仓计数', instructions: '统计北仓', childId: child.skillId, reads: ['北仓'] },
      { id: '交接', instructions: '等待仓管员确认', reads: [] },
      { id: '南仓计数', instructions: '统计南仓', childId: child.skillId, reads: ['南仓'] },
      { id: '汇总', instructions: units ? '显示单位' : '只显示数值', reads: ['北仓计数', '南仓计数'] },
    ],
  }
}
const qtyPlan = plan(sample('双仓件数', shipment, [13, 11]))
const skuPlan = plan(sample('双仓品种', shipment, [2, 1]))
const unitPlan = plan(sample('双仓带单位', shipment, ['13件', '11件']))
function evaluateReport({ skill, load, sample }) {
  assert.equal(skill.dependencies.length, 1)
  const child = load(skill.dependencies[0])
  const values = skill.steps.filter(step => step.childId).map(step => {
    assert.equal(step.childId, child.skillId)
    return count(child.instructions, sample.input[step.reads[0]])
  })
  assert.equal(values.length, 2)
  return verdict(summarize(...values, skill.steps.at(-1).instructions), sample.expected)
}
async function author(dbName, sender, instruction) {
  const actor = { agentId: sender, scopeId: '发货' }
  const manager = new SkillManager(open(dbName), options)
  const release = (draft, cases, test) => released(manager, actor, draft, cases, test)
  const first = await release(manager.draft(actor, { ...asChild(instruction), summary: '初版' }),
    childTest(instruction), evaluateChild)
  const second = await release(manager.draft(actor, asChild(instruction), first), childTest(instruction), evaluateChild)
  const parent = await release(manager.draft(actor, report(second)), instruction === countQty ? qtyPlan : skuPlan, evaluateReport)
  const packet = packetFor(manager, actor, parent)
  assert.deepEqual([packet.skillId, packet.revision, packet.children[0].skillId, packet.children[0].revision], ['42', 1, '17', 2])
  if (instruction === countSku) return { packet }
  const third = await release(manager.draft(actor, asChild(countV3), second), childTest(countV3), evaluateChild)
  return { packet, latest: packetFor(manager, actor, third) }
}

async function upgrade() {
  const a = await author('first', '甲', countQty)
  const b = await author('second', '乙', countSku)
  save('01-sent', { a, b })
  let db = open('receiver'), manager = new SkillManager(db, options)
  const activate = (...args) => released(manager, reader, ...args)
  const current = await activate(manager.receive(reader, '甲', a.latest), childTest(countV3), evaluateChild)
  const importReport = async (sender, packet, instruction, tests) => {
    const parent = manager.receive(reader, sender, packet)
    const child = manager.receptions(reader).find(r => r.forwardedBy === sender && r.incomingSkillId === '17'
      && r.incomingRevision === 2).local
    await activate(child, childTest(instruction), evaluateChild)
    await activate(parent, tests, evaluateReport)
    const copy = manager.copy(reader, parent)
    assert.equal(manager.current(reader, copy.skillId), undefined)
    const before = manager.history(reader, copy.skillId)[0]
    assert.deepEqual(before.copiedFrom, parent)
    assert.equal(before.status, 'draft')
    await activate(copy, tests, evaluateReport)
    const copied = manager.load(reader, copy)
    assert.notEqual(copied.identity, packet.identity)
    assert.equal(copied.creatorAgentId, reader.agentId)
    assert.deepEqual(copied.dependencies, [child])
    assert.deepEqual(manager.receive(reader, sender, packet), parent)
    return { parent, child, copy, before, copied }
  }
  const A = await importReport('甲', a.packet, countQty, qtyPlan)
  const B = await importReport('乙', b.packet, countSku, skuPlan)
  assert.notEqual(A.parent.skillId, B.parent.skillId)
  assert.notEqual(A.child.skillId, B.child.skillId)
  assert.equal(A.child.skillId, current.skillId)
  assert.deepEqual(manager.current(reader, current.skillId), current)
  assert.equal(manager.receptions(reader).length, 5)
  assert.deepEqual(manager.receive(reader, '代转员', register('代转员', a.packet)), A.parent)
  assert.equal(manager.receptions(reader).length, 7)
  assert.equal(manager.load(reader, A.parent).creatorAgentId, '甲')
  const changed = structuredClone(a.packet)
  changed.document.instructions += '，另算损耗'
  reasons.unverified = await caught(() => manager.receive(reader, '无登记转发人', changed), /Unverified skill identity/)
  reasons.conflict = await caught(() => manager.receive(reader, '甲', register('甲', changed)), /Conflicting forwarding record/)
  reasons.originConflict = await caught(() => manager.receive(reader, '他人', register('他人', changed)), /Conflicting origin revision/)
  assert.equal(manager.receptions(reader).length, 7)
  assert.equal(manager.load(reader, A.parent).instructions, a.packet.document.instructions)
  reasons.crossOrigin = await caught(() => manager.verifyDependency(reader, A.copy, B.child, qtyPlan, evaluateReport),
    /No matching child to upgrade/)
  save('02-received', { A, B, current, receipts: manager.receptions(reader), reasons })
  const monday = await activate(manager.draft(reader, report(A.child, true)), unitPlan, evaluateReport)
  const events = []
  let hold = true
  const handler = { instruction: async ({ input, step, results, runId, skill, path }, invoke) => {
    events.push({ runId, step: step.id, path: path.map(s => [s.skillId, s.revision]) })
    if (step.id === '北仓' || step.id === '南仓') return result(input[step.id])
    if (step.id === '交接') return hold ? { status: 'waiting', reason: '等待仓管员确认' } : result('确认')
    if (step.id === '汇总') return result(summarize(results.北仓计数, results.南仓计数, step.instructions))
    assert.equal(step.id, 'body')
    if (runId === '本月' && Object.hasOwn(input.results, '南仓')) {
      assert.equal(skill.revision, 2)
      reasons.recursiveRevision = await caught(() => invoke(current, {}, '递归改版'), /Recursive skill path/)
      // A different identity with the exact same incoming number is permitted.
      const independent = await invoke(B.child, { results: { 北仓: shipment.北仓 } }, '另一来源')
      assert.deepEqual(independent, result({ 数值: 2, 单位: '种' }))
    }
    return result(count(step.instructions, Object.values(input.results)[0]))
  } }
  const execute = (ref, id) => manager.execute(reader, ref, { id, input: shipment }, handler)
  const paused = await execute(A.copy, '本月')
  assert.equal(paused.status, 'waiting')
  assert.ok(manager.retainedBy(reader, A.child).includes('run'))
  const trialsBefore = db.list('harness.skills.trials').length
  let evaluations = 0
  const verify = () => manager.verifyDependency(reader, A.copy, current, qtyPlan, request => {
    evaluations++
    return evaluateReport(request)
  })
  const [approved, same] = await Promise.all([verify(), verify()])
  assert.equal(approved.status, 'passed')
  assert.deepEqual(approved.impact.steps, ['北仓计数', '南仓计数', '汇总'])
  assert.equal(same.id, approved.id)
  assert.equal(evaluations, 1)
  assert.equal(db.list('harness.skills.trials').length - trialsBefore, 1)
  const failed = await manager.verifyDependency(reader, monday, current, unitPlan, evaluateReport)
  assert.equal(failed.status, 'failed')
  assert.equal((await manager.verifyDependency(reader, monday, current, unitPlan, () => assert.fail('重复评估'))).id, failed.id)
  assert.deepEqual(manager.load(reader, monday).dependencies, [A.child])
  assert.deepEqual(manager.load(reader, A.parent).dependencies, [A.child])
  assert.deepEqual(manager.load(reader, A.copy).dependencies, [current])
  assert.deepEqual(manager.load(reader, B.copy).dependencies, [B.child])
  const running = learningManifest(db)
  assert.equal(running.activeRuns, 1)
  save('03-handover', { paused, running, events, evaluations, approved: proof(approved), failed: proof(failed) })
  close(db)
  db = open('receiver')
  manager = new SkillManager(db, options)
  assert.deepEqual(learningManifest(db), running)
  hold = false
  const resumed = await execute(A.copy, '本月')
  assert.deepEqual(resumed, result([13, 11]))
  assert.equal(events.filter(e => e.runId === '本月' && e.step === '北仓').length, 1)
  const after = await execute(A.copy, '下月')
  const untouched = await execute(A.parent, '甲原件')
  const weekly = await execute(monday, '周报')
  const alternate = await execute(B.copy, '乙副本')
  assert.deepEqual(after, result([13, 11]))
  assert.deepEqual(untouched, result([13, 11]))
  assert.deepEqual(weekly, result(['13件', '11件']))
  assert.deepEqual(alternate, result([2, 1]))
  const childRuns = Object.fromEntries(['本月', '下月', '甲原件', '周报', '乙副本'].map(id =>
    [id, events.filter(e => e.runId === id && e.path.length === 2).map(e => e.path[1][1])]))
  assert.deepEqual(childRuns, { 本月: [2, 2], 下月: [3, 3], 甲原件: [2, 2], 周报: [2, 2], 乙副本: [2, 2] })
  const copyAfter = await activate(manager.copy(reader, A.copy), qtyPlan, evaluateReport)
  assert.deepEqual(manager.load(reader, copyAfter).dependencies, [current])
  assert.equal(learningManifest(db).activeRuns, 0)
  save('04-resume', { resumed, after, untouched, weekly, alternate, childRuns, events, copyAfter,
    copiedPins: manager.load(reader, copyAfter).dependencies, reasons, final: learningManifest(db) })
}

// Real duplicate-ID values drive the regression tests. Outcomes are computed
// from the test input and the released instruction, never hard-coded verdicts.
const rule = {
  all: '检查所有批次', local: '只检查批内重复', cross: '只检查跨批重复', normalized: '统一大写后检查所有批次',
}
const dedup = instructions => ({ name: '重号筛查', summary: '核对两批入库单', instructions })
function duplicates(instructions, batches) {
  const repeated = ids => ids.filter((s, i) => ids.indexOf(s) !== i)
  let items
  if (instructions === rule.local) items = batches.flatMap(repeated)
  else if (instructions === rule.cross) items = repeated(batches.flatMap(batch => [...new Set(batch)]))
  else if (instructions === rule.all) items = repeated(batches.flat())
  else if (instructions === rule.normalized) items = repeated(batches.flat().map(s => s.toUpperCase()))
  else assert.fail('未知规则')
  return [...new Set(items)].sort()
}
const simple = plan(sample('同批', [['A', 'A'], ['B']], ['A']), sample('无重复', [['C'], ['D']], []))
const cross = plan(sample('跨批', [['K22', 'A'], ['K22']], ['K22']))
const mixed = plan(sample('大小写', [['k22'], ['K22']], ['K22']))
const evaluate = ({ skill, sample }) => verdict(duplicates(skill.instructions, sample.input), sample.expected)
async function repairs() {
  const db = open('repairs'), m = new SkillManager(db)
  const release = (instructions, old) => released(m, reader, m.draft(reader, dedup(instructions), old), simple, evaluate)
  const first = await release(rule.all)
  const next = await release(rule.local, first)
  const run = (ref, input, id) => m.execute(reader, ref, { id, input }, {
    instruction: call => result(duplicates(call.step.instructions, call.input)),
  })
  const actual = await run(next, cross.samples[0].input, '跨批漏报')
  assert.deepEqual(actual, result([]))
  const failed = await m.repair(reader, next, '跨批重号未检出', dedup(rule.cross), cross, evaluate)
  assert.equal(failed.batch.status, 'failed')
  assert.deepEqual(failed.batch.plan.samples.map(s => s.id), ['跨批', '同批', '无重复'])
  assert.deepEqual(failed.batch.attempts.map(a => a.passed), [true, false, true])
  assert.deepEqual(failed.current, first)
  const fallback = await run(first, cross.samples[0].input, '旧版复核')
  assert.deepEqual(fallback, result(['K22']))
  const secondFault = await run(first, mixed.samples[0].input, '大小写漏报')
  assert.deepEqual(secondFault, result([]))
  const fixed = await m.repair(reader, first, '大小写不同的同一批号漏检', dedup(rule.normalized),
    plan(...mixed.samples, ...cross.samples), evaluate)
  assert.equal(fixed.batch.status, 'passed')
  assert.equal(fixed.current.revision, 4)
  const corrected = await run(fixed.current, mixed.samples[0].input, '修订后')
  assert.deepEqual(corrected, result(['K22']))
  const only = await release(rule.local)
  const noBackup = await m.repair(reader, only, '只有一版且漏报', dedup(rule.cross), cross, evaluate)
  assert.equal(noBackup.batch.status, 'failed')
  assert.equal(noBackup.current, undefined)
  save('05-repairs', { actual, failed: proof(failed.batch), fallbackVersion: failed.current, fallback, secondFault,
    fixed: proof(fixed.batch), corrected, history: m.history(reader, first.skillId),
    noBackup: { batch: proof(noBackup.batch), current: noBackup.current ?? null, history: m.history(reader, only.skillId) } })
}

async function cycles() {
  const db = open('cycles'), manager = new SkillManager(db, { maxSkillDepth: 2 })
  const passThrough = name => ({ name, summary: '转交批号', instructions: '原样返回批号' })
  const echo = plan(sample('批号', 'K22', 'K22'))
  const test = ({ skill, sample }) => {
    assert.equal(skill.instructions, '原样返回批号')
    return verdict(sample.input, sample.expected)
  }
  const release = document => released(manager, reader, manager.draft(reader, document), echo, test)
  const a = await release(passThrough('复核'))
  const b = await release(passThrough('转交'))
  const c = await release(passThrough('确认'))
  const recursive = manager.draft(reader, { ...passThrough('复核新版'), dependencies: [a],
    steps: [{ id: '复核', instructions: '调用上一版', childId: a.skillId }] }, a)
  reasons.static = await caught(() => manager.trial(reader, recursive, echo, () => assert.fail('不应进入试跑')),
    /Recursive skill path: 复核新版 → 复核/)
  const visited = []
  const dynamic = await manager.execute(reader, a, { id: '循环', input: 'K22' }, {
    instruction: async ({ input, skill }, invoke) => {
      visited.push(skill.name)
      if (skill.skillId === a.skillId) return invoke(b, input, '转交')
      reasons.dynamic = await caught(() => invoke(a, input, '返回'), /Recursive skill path: 复核 → 转交 → 复核/)
      reasons.depth = await caught(() => invoke(c, input, '确认'), /Skill depth limit 2: 复核 → 转交 → 确认/)
      return result(input)
    },
  })
  assert.deepEqual(visited, ['复核', '转交'])
  assert.deepEqual(dynamic, result('K22'))
  save('06-cycles', { visited, dynamic, reasons })
}

async function boundary() {
  const db = open('host')
  const agent = { id: reader.agentId, name: reader.agentId, role: '核对', ownerId: reader.scopeId,
    ownerName: '仓管', shared: false }
  const learning = new Learning(db, { accountId: reader.scopeId, agents: () => [agent], canUse: () => true,
    canRun: () => true, settings: () => ({ skillDepth: 8, model: { provider: 'demo', roles: [] } }) })
  try {
    const common = { ...reader, name: '入库核对', description: '检查批号', instructions: '找重号',
      sample: 'A,A', expected: 'A' }
    const saved = await learning.command('skill.save', common)
    assert.equal(saved.status, '待试跑')
    const ref = { id: saved.id, revision: saved.revision }
    const dependencies = await caught(() => learning.command('skill.save', {
      ...common, dependencies: [{ skillId: saved.id, revision: 1 }],
    }), /请只提交技能正文和样例/)
    const blocked = {}
    for (const action of ['skill.receive', 'skill.share', 'skill.verifyDependency', 'skill.repair']) {
      blocked[action] = await caught(() => learning.command(action, ref), /该版本暂不支持此项操作/)
    }
    assert.equal(learning.list().length, 1)
    save('07-host', { scope: 'Learning.command', save: saved.status, dependencies, blocked })
  } finally { await learning.close() }
}
try {
  for (const run of [upgrade, repairs, cycles, boundary]) {
    await run()
    console.log('已核对', run.name)
  }
  save('result', { node: process.version, checked: ['upgrade', 'repairs', 'cycles', 'boundary'], reasons })
} finally {
  for (const db of handles) close(db)
  temp.remove()
}
