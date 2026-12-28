import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DomainStore, SqliteStore } from '../src/kernel/store/index.ts'
import {
  ExperienceManager, SkillManager, recommendationScore, affectedSteps, learningManifest, verifyLearningManifest,
  type Actor, type SkillDocument, type SkillRef, type Outcome, type SkillHandlers,
  type TrialPlan, type TrialEvaluator, type TrialResult,
} from '../src/harness/skills/index.ts'

const a: Actor = { agentId: 'A', scopeId: 'project' }
const b: Actor = { agentId: 'B', scopeId: 'project' }
const observation = {
  taskSummary: '生成月报', methodSummary: '逐条核对编号', sourceRefs: ['public-method'],
}
const review = { reusable: '多个独立月份', value: '防止漏行', verification: '编号无缺失' }
const document: SkillDocument = { name: '月报', summary: '核对报表', instructions: '逐条核对编号' }
const plan: TrialPlan = { samples: [{ id: 'sample', input: [2, 3], expected: 5 }] }
const scriptPlan: TrialPlan = {
  environment: 'verified-runner-1',
  samples: [
    { id: 'good', scenario: 'normal', input: [2, 3], expected: 'five' },
    { id: 'duplicate', scenario: 'error', input: [2, 2], expected: 'duplicate' },
    { id: 'outside', scenario: 'denied', input: [], expected: 'denied' },
  ],
}
const verdict = (passed: boolean): TrialResult => ({ passed, evidence: passed ? 'expected 5 got 5' : 'expected 5 got 4' })
const evaluate: TrialEvaluator = ({sample, simulation}) => {
  assert.ok(simulation)
  return verdict((sample.input as number[]).reduce((s, n) => s + n, 0) === sample.expected)
}
function result(taskId: string, n = 1, extra: Partial<Outcome> = {}): Outcome {
  return {
    taskId, executionId: taskId + '#' + n, deliveryId: taskId + '-report', artifactVersion: 'v' + n,
    requirements: '检查编号', steps: '核对编号唯一性', sourceRef: taskId + '/report/' + n,
    outcome: 'success', feedback: 'self', methodConfirmed: true, ...extra,
  }
}

function setup(t: TestContext) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const lessons = new ExperienceManager(store)
  const skills = new SkillManager(store, { experience: lessons })
  const e = lessons.recordObservation(a, observation)
  return { store, skills, lessons, e }
}

async function enable(skills: SkillManager, doc = document, previous?: SkillRef, actor = a) {
  const ref = skills.draft(actor, doc, previous)
  const batch = await skills.trial(actor, ref, plan, evaluate)
  assert.equal(batch.status, 'passed', batch.reason)
  return ref
}

function parent(child: SkillRef): SkillDocument {
  return {
    ...document, dependencies: [child], steps: [
      { id: 'table', instructions: '汇总', reads: [] },
      { id: 'plot', instructions: '绘图', childId: child.skillId, reads: ['table'] },
      { id: 'unrelated', instructions: '文字摘要', reads: ['table'] },
      { id: 'combined', instructions: '合成', reads: ['plot'] },
      { id: 'pdf', instructions: '导出', reads: ['combined'] },
    ],
  }
}

const done = (value: unknown) => ({ status: 'complete' as const, value })
const wait = (reason: string) => ({ status: 'waiting' as const, reason })

test('P22 · initial self assessment, acceptance, correction and repair retain all evidence', async t => {
  const { lessons, skills, e } = setup(t)
  assert.deepEqual(lessons.recordObservation(a, observation), e)
  const input = result('甲')
  assert.equal(lessons.reportOutcome(a, e, input).replay, false)
  assert.equal(lessons.reportOutcome(a, e, input).replay, true)
  lessons.reportOutcome(a, e, { ...input, feedback: 'accepted', sourceRef: 'approval' })
  assert.deepEqual(lessons.readCases(a, e).facts[0].proofRefs, [input.sourceRef, 'approval'])
  assert.equal(lessons.get(a, e).score, 1 / 3)
  const correction = result('甲', 1, { outcome: 'correction', correctionId: '漏项', feedback: 'user' })
  lessons.reportOutcome(a, e, correction)
  lessons.reportOutcome(a, e, { ...correction, sourceRef: 'forwarded' })
  assert.equal(lessons.get(a, e).score, 1 / 5)
  assert.deepEqual(lessons.get(a, e).warnings, [])
  lessons.reportOutcome(a, e, result('甲', 1, { outcome: 'change', feedback: 'user' }))
  assert.equal(lessons.readCases(a, e).eligible.length, 0)
  lessons.reportOutcome(a, e, result('甲', 2, { resolves: ['漏项'] }))
  const after = lessons.get(a, e)
  assert.deepEqual([after.successCount, after.failureCount, after.score, after.caseCount], [2, 1, 1 / 3, 1])
  await assert.rejects(skills.generate(a, e, review, () => ({ document })), /independent/)
  lessons.reportOutcome(a, e, result('乙'))
  assert.equal(lessons.get(a, e).score, 3 / 7)
  const skill = await skills.generate(a, e, review, ({ examples }) => {
    assert.equal(examples.length, 2)
    return { document }
  })
  assert.equal(skills.current(a, skill.skillId), undefined)
  assert.equal((await skills.trial(a, skill, plan, evaluate)).status, 'passed')
  assert.deepEqual(skills.current(a, skill.skillId), skill)
  const revision = lessons.recordObservation(a, { ...observation, methodSummary: '仅看总数' }, e)
  assert.equal(lessons.get(a, revision).score, null)
  assert.equal(lessons.get(a, e).score, 3 / 7)
  assert.deepEqual(lessons.findLessons(a, '月报').map(r => r.revision), [2])
})

test('HX11 · trials, transfer, duplicate summaries, split outputs and unconfirmed matches are not independent', async t => {
  const { store, lessons, e } = setup(t)
  let minimum = 2
  const skills = new SkillManager(store, { experience: lessons, casePolicy: () => ({ minimum, version: 'p' + minimum }) })
  lessons.reportOutcome(a, e, result('A'))
  for (let i = 0; i < 10; i++) lessons.reportOutcome(a, e, result('test' + i, 1, { origin: 'trial' }))
  lessons.reportOutcome(a, e, result('handover', 1, { deliveryId: 'A-report' }))
  lessons.reportOutcome(a, e, result('handover', 2, { deliveryId: 'different-output' }))
  lessons.reportOutcome(a, e, result('C', 1, { methodConfirmed: false }))
  const eligible = lessons.readCases(a, e)
  assert.equal(eligible.eligible.length, 1)
  assert.equal(eligible.facts.length, 3)
  const draft = () => skills.generate(a, e, review, () => ({ document }))
  await assert.rejects(draft(), /independent/)
  lessons.reportOutcome(a, e, result('B'))
  await assert.rejects(skills.generate(a, e, { ...review, value: '' }, () => ({ document })), /required/)
  const ref = await draft()
  const batch = skills.beginTrial(a, ref, plan)
  minimum = 3
  assert.equal(skills.submitTrial(a, batch.id, 0, verdict(true)).status, 'blocked')
  assert.equal(skills.current(a, ref.skillId), undefined)
  await assert.rejects(draft(), /independent/)
  minimum = 2
  const ref2 = await draft()
  await assert.rejects(skills.trial(a, ref2, { samples: [{ ...plan.samples[0], id: 'B-report' }] }, evaluate), /training/)
  const testing = skills.beginTrial(a, ref2, plan)
  lessons.reportOutcome(a, e, result('A', 1, { outcome: 'correction', correctionId: 'missing-1' }))
  assert.equal(skills.submitTrial(a, testing.id, 0, verdict(true)).status, 'blocked')
  assert.equal(skills.current(a, ref2.skillId), undefined)
})

test('late feedback for an explicitly repaired older output cannot disqualify the fixed delivery', t => {
  const { lessons, e } = setup(t)
  lessons.reportOutcome(a, e, result('A'))
  lessons.reportOutcome(a, e, result('A', 2, { repairedVersions: ['v1'] }))
  lessons.reportOutcome(a, e, result('A', 1, { outcome: 'correction', correctionId: 'old' }))
  assert.equal(lessons.get(a, e).caseCount, 1)
  assert.equal(lessons.get(a, e).failureCount, 1)
})

test('AR09 · tool proposals, unknown responses and skipped steps do not alter counts or manufacture warnings', t => {
  const { lessons, e } = setup(t)
  lessons.reportOutcome(a, e, result('write', 1, { outcome: 'correction', correctionId: 'typo' }))
  assert.equal(lessons.get(a, e).score, 0)
  assert.deepEqual(lessons.get(a, e).tags, [])
  const tool = lessons.recordObservation(a, {
    ...observation, methodSummary: '月报一次导出 800 行', conditions: { version: 'v2' },
  })
  for (const execution of ['skipped', 'proposed', 'unknown'] as const) {
    lessons.reportOutcome(a, tool, result('export', 1, { outcome: 'failure', execution }))
  }
  lessons.reportOutcome(a, tool, result('tool-only', 1, { feedback: 'tool' }))
  assert.equal(lessons.evidence(a, tool).length, 4)
  assert.equal(lessons.get(a, tool).score, null)
  const failure = result('export', 1, { outcome: 'failure', feedback: 'tool', executionWarning: '单次超过 500 行' })
  lessons.reportOutcome(a, tool, failure)
  lessons.reportOutcome(a, tool, failure)
  assert.equal(lessons.get(a, tool).failureCount, 1)
  lessons.reportOutcome(a, e, result('report'))
  const hits = lessons.findLessons(a, '月报', { limit: 1, conditions: { version: 'v2' } })
  assert.deepEqual(hits.map(hit => hit.score), [1 / 5, 0])
  assert.deepEqual(hits[1].warnings, ['单次超过 500 行'])
  assert.equal(lessons.findLessons(a, '月报', { conditions: { version: 'v3' } }).length, 1)
})

test('authorization filters proof counts and text before hybrid ranking, no score inherited by component clues', t => {
  const { store, lessons, e } = setup(t)
  const part = lessons.recordObservation(a, { ...observation, methodSummary: '减小批量' })
  const combo = lessons.recordObservation(a, { ...observation, methodSummary: '减小批量并延长超时', components: [e, part] })
  lessons.reportOutcome(a, combo, result('one'))
  lessons.reportOutcome(a, combo, result('two', 1, { sourceRef: 'hidden' }))
  lessons.reportOutcome(a, part, result('one', 1, { attributedTo: combo }))
  assert.equal(lessons.get(a, combo).successCount, 2)
  assert.equal(lessons.get(a, part).score, null)
  assert.equal(lessons.findLessons(b, '').length, 0)
  lessons.recordObservation(a, { taskSummary: '私人', methodSummary: '不可外传', sourceRefs: ['hidden'] })
  const embedded: string[] = []
  const shared = new ExperienceManager(store, {
    authorize: ({ sourceRef, actor, owner }) => actor.scopeId === owner.scopeId && sourceRef !== 'hidden',
    embed: text => { embedded.push(text); return [1, 0] },
  })
  assert.equal(shared.get(b, combo).score, 1 / 3)
  assert.equal(shared.findLessons(b, 'semantic').length, 3)
  assert.ok(!embedded.some(str => str.includes('私人')))
  assert.deepEqual(shared.findLessons({ ...b, scopeId: 'elsewhere' }, '月报'), [])
  shared.setRecommendationOffset(5)
  assert.equal(shared.get(b, combo).score, 1 / 6)
  shared.setRecommendationOffset(0)
  assert.equal(shared.get(b, combo).score, 1)
  shared.setRecommendationOffset()
  assert.equal(shared.get(b, combo).score, 1 / 3)
  for (const bad of [-1, Infinity, NaN]) assert.throws(() => recommendationScore(1, 0, bad))
})

test('HX14 · out-of-order trial receipts persist across manager restart and cannot override earlier failures', async t => {
  const { store, skills } = setup(t)
  const good = await enable(skills)
  const next = skills.draft(a, { ...document, instructions: '调整' }, good)
  const check = skills.beginTrial(a, next, { ...plan, id: 'three', repeats: 3, model: 'local', tools: ['mock'] })
  assert.equal(check.attempts.length, 3)
  assert.equal(skills.submitTrial(a, check.id, 2, verdict(true)).status, 'running')
  skills.submitTrial(a, check.id, 0, verdict(false))
  const resumed = new SkillManager(store)
  assert.equal(resumed.submitTrial(a, check.id, 1, verdict(false)).status, 'failed')
  assert.equal(resumed.submitTrial(a, check.id, 1, verdict(false)).status, 'failed')
  assert.throws(() => resumed.submitTrial(a, check.id, 0, verdict(true)), /Conflicting/)
  await assert.rejects(resumed.trial(a, next, plan, evaluate), /Repair/)
  assert.deepEqual(resumed.current(a, good.skillId), good)
  assert.equal(resumed.history(a, good.skillId).length, 2)
})

test('only summaries enter retrieval, scripts stay lazy and unapproved tool operations remain pending', async t => {
  const { store } = setup(t)
  let allowed = true
  let runner = 'verified-runner-1'
  const options = { authorize: () => allowed, embed: () => [1, 2], environment: () => runner }
  const skills = new SkillManager(store, options)
  const ref = skills.draft(a, { ...document, scripts: { check: 'private script content' },
    steps: [{ id: 'check', instructions: '核对', script: 'check' }] })
  await assert.rejects(skills.trial(a, ref, plan, evaluate), /fixtures/)
  const batch = await skills.trial(a, ref, scriptPlan, check => {
    assert.equal(check.script(ref, 'check'), 'private script content')
    assert.throws(() => check.script(ref, 'other'), /not in tested revision/)
    return verdict(true)
  })
  assert.equal(batch.status, 'passed')
  runner = 'different'
  assert.throws(() => skills.load(a, ref), /unavailable/)
  runner = 'verified-runner-1'
  skills.share(a, ref, b)
  assert.equal(skills.current(b, ref.skillId), undefined)
  assert.equal((await skills.trial(b, ref, scriptPlan, () => verdict(true))).status, 'passed')
  assert.deepEqual(skills.current(b, ref.skillId), ref)
  const results = skills.search(a, 'accounting')
  assert.equal(results.length, 1)
  assert.equal('instructions' in results[0], false)
  assert.ok(!JSON.stringify(skills.load(a, ref)).includes('private script content'))
  allowed = false
  assert.throws(() => skills.load(a, ref), /unavailable/)
  assert.deepEqual(skills.search(a, '月报'), [])
  allowed = true
  let calls = 0
  let stepId = ''
  const handlers: SkillHandlers = {
    instruction: () => done('unused'),
    tool: call => {
      calls++
      stepId = call.stepId
      assert.equal(call.script, 'private script content')
      throw new Error('transport lost')
    },
  }
  const req = { id: 'run', input: 'ids' }
  assert.equal((await skills.execute(a, ref, req, handlers)).status, 'waiting')
  const next = new SkillManager(store, options)
  assert.equal((await next.execute(a, ref, req, handlers)).status, 'waiting')
  assert.deepEqual(next.pending(a, 'run'), [stepId])
  assert.throws(() => next.settle(a, 'run', 'not-a-receipt', 44), /Unknown/)
  assert.throws(() => next.cancel(a, 'run'), /Outstanding/)
  next.settle(a, 'run', stepId, 42)
  assert.deepEqual(await next.execute(a, ref, req, handlers), done(42))
  next.settle(a, 'run', stepId, 42)
  assert.throws(() => next.settle(a, 'run', stepId, 44), /Conflicting/)
  assert.equal(calls, 1)
  await assert.rejects(next.execute(a, ref, { ...req, input: 'different' }, handlers), /conflict/)
})

test('fixed and dynamic nested skills reject identity recursion and bound depth, allow repeated siblings', async t => {
  const { store, skills } = setup(t)
  const child = await enable(skills, { ...document, name: '绘图' })
  const outer = await enable(skills, parent(child))
  const loop = skills.draft(a, parent(outer), child)
  await assert.rejects(skills.trial(a, loop, plan, evaluate), /Recursive/)
  await assert.rejects(new SkillManager(store, { maxSkillDepth: 1 }).execute(a, outer, { id: 'limit', input: '' },
    { instruction: () => done('unused') }), /depth limit/)
  const dynamic = await enable(skills, { ...document, name: '委托' })
  let loops = 0
  const handlers: SkillHandlers = { instruction: async (call, invoke) => {
    if (call.skill.name === '绘图') {
      await assert.rejects(invoke(dynamic, {}, 'inner'), /Recursive/)
      loops++
      return done('plot')
    }
    return done(await Promise.all([invoke(child, {}, 'a'), invoke(child, {}, 'b')]))
  } }
  assert.deepEqual(await skills.execute(a, dynamic, { id: 'siblings', input: '' }, handlers),
    done([done('plot'), done('plot')]))
  assert.equal(loops, 2)
  const outer8 = new SkillManager(store)
  let nested = child
  for (let n = 2; n <= 8; n++) nested = await enable(outer8, parent(nested))
  const ninth = outer8.draft(a, parent(nested))
  await assert.rejects(outer8.trial(a, ninth, plan, evaluate), /depth limit 8/)
})

test('lazy revalidation follows data and condition dependencies, with checkpoint fallback for opaque steps', () => {
  const steps = parent({ skillId: 'child', revision: 1 }).steps!
  steps.push({ id: 'fallback', instructions: '失败路径', reads: [], when: ['plot'] })
  assert.deepEqual(affectedSteps(steps, 'child').steps, ['plot', 'combined', 'pdf', 'fallback'])
  assert.deepEqual(affectedSteps(steps, 'child', [], true).steps, steps.map(s => s.id))
  steps.push({ id: 'opaque', instructions: '根据上文生成' })
  assert.deepEqual(affectedSteps(steps, 'child').steps, steps.map(s => s.id))
  assert.deepEqual(affectedSteps(steps, 'child', ['table']), { resumeAfter: 'table', steps: steps.slice(1).map(s => s.id) })
})

test('parent run pins original dependency across pause, later validation only changes the next invocation', async t => {
  const { store, skills } = setup(t)
  const old = await enable(skills, { ...document, name: '图' })
  const report = await enable(skills, parent(old))
  const other = await enable(skills, parent(old))
  const newer = await enable(skills, { ...document, name: '图', instructions: 'SVG' }, old)
  const seen: number[] = []
  const handlers: SkillHandlers = { instruction: ({ skill }) => {
    if (skill.skillId === old.skillId) seen.push(skill.revision)
    return done(skill.revision)
  } }
  const req = { id: 'r1', input: 1 }
  await skills.execute(a, report, req, { instruction: () => wait('pause') })
  let evaluations = 0
  const verify = () => skills.verifyDependency(a, report, newer, plan, async event => {
    evaluations++
    assert.deepEqual(event.affectedStepIds, ['plot', 'combined', 'pdf'])
    assert.equal(event.load(newer).instructions, 'SVG')
    return verdict(true)
  })
  const [one, two] = await Promise.all([verify(), verify()])
  assert.equal(one.id, two.id)
  assert.equal(evaluations, 1)
  assert.deepEqual(skills.load(a, report).dependencies, [newer])
  assert.deepEqual(skills.load(a, other).dependencies, [old])
  assert.ok(skills.retainedBy(a, old).includes('run'))
  const resumed = new SkillManager(store)
  await resumed.execute(a, report, req, handlers)
  await resumed.execute(a, report, { ...req, id: 'r2' }, handlers)
  assert.deepEqual(seen, [1, 2])
  assert.equal((await resumed.verifyDependency(a, other, newer, plan, () => verdict(false))).status, 'failed')
  assert.deepEqual(resumed.load(a, other).dependencies, [old])
})

test('explicit sharing does not confer child or copy access; forwarding and active copies keep provenance', async t => {
  const { store } = setup(t)
  const skills = new SkillManager(store, { authorize: () => true })
  const child = await enable(skills)
  const report = await enable(skills, parent(child))
  assert.deepEqual(skills.search(b, '月报'), [])
  assert.throws(() => skills.share(a, report, b), /unavailable/)
  skills.share(a, child, b)
  skills.share(a, report, b, true)
  assert.throws(() => skills.copy(b, child), /unavailable/)
  const copy = skills.copy(b, report)
  assert.notEqual(copy.skillId, report.skillId)
  assert.equal((await skills.trial(b, copy, plan, evaluate)).status, 'passed')
  assert.deepEqual(skills.load(b, copy).dependencies, [child])
  assert.notEqual(skills.load(b, copy).identity, skills.load(a, report).identity)
  skills.revoke(a, report, b)
  assert.throws(() => skills.load(b, report), /unavailable/)
  assert.equal(skills.load(b, copy).creatorAgentId, 'B')
  skills.revoke(a, child, b)
  await assert.rejects(skills.execute(b, copy, { id: 'missing', input: '' }, { instruction: () => done(1) }), /unavailable/)
})

test('forwarder, verified origin and revision are distinct; conflicts roll back child imports atomically', async t => {
  const { store } = setup(t)
  const source = new SkillManager(store, { authorize: () => true })
  const c1 = await enable(source, { ...document, name: '图' })
  const parentRef = await enable(source, parent(c1))
  const c2 = await enable(source, { ...document, name: '图', instructions: 'new' }, c1)
  const packet = source.forward(a, parentRef, b)
  const other = new SqliteStore()
  t.after(() => other.close())
  const target = new SkillManager(other, { authorize: () => true, verifyOrigin: () => true })
  const newer = target.receive(b, 'D', source.forward(a, c2, b))
  await target.trial(b, newer, plan, evaluate)
  const local = target.receive(b, 'C', packet)
  assert.deepEqual(target.receive(b, 'C', packet), local)
  assert.deepEqual(target.receive(b, 'D', packet), local)
  assert.equal(target.receptions(b).length, 5)
  assert.deepEqual(target.receptions(a), [])
  const old = { ...newer, revision: 1 }
  await target.trial(b, old, plan, evaluate)
  await target.trial(b, local, plan, evaluate)
  assert.deepEqual(target.load(b, local).dependencies, [old])
  assert.deepEqual(target.current(b, newer.skillId), newer)
  const changed = structuredClone(packet)
  changed.document.instructions = 'different'
  assert.throws(() => target.receive(b, 'C', changed), /Conflicting forwarding/)
  assert.throws(() => target.receive(b, 'E', changed), /Conflicting origin/)
  assert.equal(target.receptions(b).length, 5)
  assert.equal(target.load(b, local).creatorAgentId, a.agentId)
  assert.throws(() => new SkillManager(other, { authorize: () => true }).receive(b, 'F', packet), /Unverified/)
})

test('repair tests the defect before regressions, falls back only when repair fails, protects pinned revisions', async t => {
  const { skills } = setup(t)
  const first = await enable(skills)
  const second = await enable(skills, { ...document, instructions: '第二版' }, first)
  assert.throws(() => skills.prune(a, first), /fallback/)
  const sequence: string[] = []
  const repair = await skills.repair(a, second, '跨批重复', { ...document, instructions: '修订' },
    { samples: [{ id: 'duplicate', input: [1, 1], expected: 1 }] }, check => {
      sequence.push(check.sample.id)
      return evaluate(check)
    })
  assert.equal(repair.batch.status, 'failed')
  assert.deepEqual(sequence, ['duplicate', 'sample'])
  assert.deepEqual(repair.current, first)
  const fix = await skills.repair(a, first, '漏项', { ...document, instructions: '补齐检查' }, plan, evaluate)
  assert.deepEqual(fix.current, fix.draft)
  assert.equal(skills.load(a, fix.draft).instructions, '补齐检查')
  skills.prune(a, second)
  assert.equal(skills.history(a, second.skillId).find(v => v.revision === 2)?.status, 'removed')
  assert.throws(() => skills.load(a, second), /unavailable/)
})

test('recipient upgrade is explicit and revoked or superseded validations cannot change the selected revision', async t => {
  const { store } = setup(t)
  const skills = new SkillManager(store, { authorize: () => true })
  const one = await enable(skills)
  skills.share(a, one, b)
  const two = await enable(skills, { ...document, instructions: '升级' }, one)
  skills.share(a, two, b)
  assert.deepEqual(skills.current(b, one.skillId), one)
  const batch = skills.beginTrial(b, two, plan)
  skills.revoke(a, two, b)
  skills.share(a, two, b)
  assert.equal(skills.submitTrial(b, batch.id, 0, verdict(true)).status, 'blocked')
  assert.deepEqual(skills.current(b, one.skillId), one)
  assert.equal((await skills.trial(b, two, plan, evaluate)).status, 'passed')
  assert.deepEqual(skills.current(b, one.skillId), two)
})

test('guarded steps select only the matching branch, and revoked parents cannot dispatch a nested effect', async t => {
  const { store } = setup(t)
  let denied = ''
  const skills = new SkillManager(store, { authorize: ({id}) => id !== denied })
  const child = await enable(skills, { ...document, tools: ['write'], steps: [
    { id: 'case', instructions: '判断' },
    { id: 'write', instructions: '提交', tool: 'write', guard: { stepId: 'case', equals: true } },
    { id: 'skip', instructions: '跳过', reads: [], guard: { stepId: 'case', equals: false } },
  ] })
  const root = await enable(skills, parent(child))
  let writes = 0
  const handlers: SkillHandlers = {
    instruction: ({step, results}) => {
      if (step.id === 'skip') assert.deepEqual(results, {})
      return done(step.id === 'case' ? false : '已跳过')
    },
    tool: () => { writes++; return done('写入') },
  }
  assert.deepEqual(await skills.execute(a, child, { id: 'guard', input: 'check' }, handlers), done('已跳过'))
  await assert.rejects(skills.execute(a, root, { id: 'revoke', input: 'check' }, {
    ...handlers,
    instruction: ({step}) => {
      if (step.id === 'case') denied = root.skillId
      return done(true)
    },
  }), /unavailable/)
  assert.equal(writes, 0)
})

test('P24 · transfer paused calls, pending effects and out-of-order trial results, reject an incompatible receiver', async t => {
  const sourceDb = new SqliteStore()
  const targetDb = new SqliteStore()
  t.after(() => { sourceDb.close(); targetDb.close() })
  const source = new DomainStore(sourceDb, 'scope', 'learning', 1)
  const target = new DomainStore(targetDb, 'scope', 'learning', 2)
  const skills = new SkillManager(source)
  const lessons = new ExperienceManager(source)
  const e = lessons.recordObservation(a, observation)
  lessons.reportOutcome(a, e, result('A'))
  const ref = await enable(skills, { ...document, tools: ['write'],
    steps: [{ id: 'send', instructions: '交付', tool: 'write' }] })
  const newer = skills.draft(a, { ...document, instructions: '新版' }, ref)
  const batch = skills.beginTrial(a, newer, { ...plan, repeats: 2 })
  skills.submitTrial(a, batch.id, 1, verdict(true))
  let sends = 0
  const handlers: SkillHandlers = {
    instruction: () => done(1), tool: () => { sends++; return wait('回执待核对') },
  }
  const request = { id: 'transfer', input: 'v1' }
  await skills.execute(a, ref, request, handlers)
  const manifest = learningManifest(source)
  assert.equal(manifest.pendingEffects, 1)
  assert.equal(manifest.trialsInProgress, 1)
  const snapshot = source.snapshot(undefined, 3)
  target.beginImport(snapshot.manifest, snapshot.digest)
  snapshot.chunks.forEach((chunk, i) => target.stageChunk(snapshot.digest, i, chunk))
  assert.throws(() => target.publish(snapshot.digest, reader =>
    verifyLearningManifest(reader, { ...manifest, checksum: 'stale' })), /mismatch/)
  assert.equal(learningManifest(target).activeRuns, 0)
  target.publish(snapshot.digest, reader => verifyLearningManifest(reader, manifest))
  const successor = new SkillManager(target)
  assert.equal(new ExperienceManager(target).get(a, e).score, 1 / 3)
  assert.equal(successor.submitTrial(a, batch.id, 0, verdict(true)).status, 'passed')
  const [id] = successor.pending(a, request.id)
  assert.equal((await successor.execute(a, ref, request, handlers)).status, 'waiting')
  successor.settle(a, request.id, id, '已交付')
  assert.deepEqual(await successor.execute(a, ref, request, handlers), done('已交付'))
  assert.equal(sends, 1)
  assert.equal(learningManifest(target).pendingEffects, 0)
})
