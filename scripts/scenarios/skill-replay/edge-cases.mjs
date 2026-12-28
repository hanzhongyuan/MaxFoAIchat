/** Reproduce two version-selection edge cases using public SkillManager calls.
 * A normal run records observations, --strict fails if a promised change of
 * selection did not happen. No model or application windows are used here.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { SkillManager, learningManifest } from '../../../src/harness/skills/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'

const base = resolve(import.meta.dirname, '../../../artifacts/skill-replay')
mkdirSync(base, { recursive: true })
const dir = mkdtempSync(join(base, 'edges-'))
console.log('证据目录', dir)
const save = (name, data) => writeFileSync(join(dir, name + '.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
const sources = ['scripts/scenarios/skill-replay/edge-cases.mjs',
  ...['library', 'manager', 'trials'].map(name => 'src/harness/skills/' + name + '.ts')]
save('inputs', Object.fromEntries(sources.map(file =>
  [file, createHash('sha256').update(readFileSync(file)).digest('hex')])))
const actor = { scopeId: '入库', agentId: '小禾' }
const make = instructions => ({ name: '批号标准化', summary: '规范批号中的大小写和空格', instructions })
function apply(instructions, input) {
  if (instructions === '大写') return input.toUpperCase()
  if (instructions === '小写') return input.toLowerCase()
  if (instructions === '去空格') return input.trim()
  if (instructions === '去空格并大写') return input.trim().toUpperCase()
  assert.fail('未知步骤')
}
const sample = (id, input, expected) => ({ id, input, expected })
const upper = { samples: [sample('标准件', 'k21', 'K21')] }
const lower = { samples: [sample('标准件', 'k21', 'k21')] }
function check({ skill, sample, load }) {
  const node = skill.dependencies.length ? load(skill.dependencies[0]) : skill
  const actual = apply(node.instructions, sample.input)
  return { passed: actual === sample.expected, evidence: JSON.stringify({ actual, expected: sample.expected }) }
}
async function publish(manager, doc, plan, old) {
  const ref = manager.draft(actor, doc, old)
  const trial = await manager.trial(actor, ref, plan, check)
  assert.equal(trial.status, 'passed')
  return ref
}

async function reselect(path) {
  const db = new SqliteStore(path)
  try {
    const m = new SkillManager(db)
    const v1 = await publish(m, make('大写'), upper)
    const parent = await publish(m, { name: '打印标签', summary: '按指定规则生成批号', instructions: '调用批号标准化',
      dependencies: [v1], steps: [{ id: '规范', childId: v1.skillId, instructions: '调用批号标准化' }] }, upper)
    const v2 = await publish(m, make('小写'), lower, v1)
    const sequence = []
    for (const [child, plan] of [[v2, lower], [v1, upper], [v2, lower]]) {
      let checks = 0
      const batch = await m.verifyDependency(actor, parent, child, plan, request => { checks++; return check(request) })
      const pin = m.load(actor, parent).dependencies[0]
      const output = await m.execute(actor, parent, { id: '换版后' + sequence.length, input: 'k21' }, {
        instruction: call => ({ status: 'complete', value: apply(call.step.instructions, call.input.input) }),
      })
      sequence.push({ wanted: child, verdict: batch.status, trialId: batch.id, checks, pin,
        expected: plan.samples[0].expected, output })
    }
    assert.deepEqual(sequence.slice(0, 2).map(row => row.pin), [v2, v1])
    assert.deepEqual(sequence.slice(0, 2).map(row => row.output.value), ['k21', 'K21'])
    save('01-reselect', sequence)
    return sequence.every(r => r.verdict === 'passed' && r.pin.revision === r.wanted.revision &&
      r.output.status === 'complete' && r.output.value === r.expected)
  } finally { db.close() }
}

async function interrupted(path, interrupt) {
  let db = new SqliteStore(path)
  try {
    let m = new SkillManager(db)
    const prior = await publish(m, make('去空格并大写'), upper)
    const live = await publish(m, make('大写'), upper, prior)
    const test = sample('前后空格', ' K21 ', 'K21')
    const wrong = await m.execute(actor, live, { id: '未去空格', input: test.input }, {
      instruction: call => ({ status: 'complete', value: apply(call.step.instructions, call.input) }),
    })
    assert.notEqual(wrong.value, test.expected)
    const trialId = '复测'
    const repair = () => m.repair(actor, live, '前后空格未清理', make('去空格'),
      { id: trialId, samples: [test] }, request => {
        if (interrupt && request.index === 1) throw new Error('试跑评估器中断')
        return check(request)
      })
    let beforeRestart, resume
    if (interrupt) {
      await assert.rejects(repair(), /试跑评估器中断/)
      beforeRestart = m.trialReport(actor, trialId)
      assert.equal(beforeRestart.status, 'running')
      assert.equal(beforeRestart.attempts[0].passed, true)
      db.close()
      db = new SqliteStore(path)
      m = new SkillManager(db)
      const record = m.trialReport(actor, trialId)
      resume = await m.trial(actor, record.graph.root, record.plan, check)
    } else {
      resume = (await repair()).batch
    }
    assert.equal(resume.status, 'failed')
    assert.deepEqual(resume.attempts.map(a => a.passed), [true, false])
    const current = m.current(actor, prior.skillId) ?? null
    const manifest = learningManifest(db)
    assert.equal(manifest.trialsInProgress, 0)
    save(interrupt ? '03-interrupted' : '02-uninterrupted',
      { prior, live, wrong, beforeRestart, resume, current, manifest, history: m.history(actor, prior.skillId) })
    return current?.revision === prior.revision
  } finally { db.close() }
}

const tmp = mkdtempDisposableSync(join(base, 'private-'))
try {
  const observations = {
    reselectAfterRollback: await reselect(join(tmp.path, 'switch.sqlite')),
    fallbackWithoutInterruption: await interrupted(join(tmp.path, 'control.sqlite'), false),
    fallbackAfterTrialResume: await interrupted(join(tmp.path, 'resumed.sqlite'), true),
  }
  save('result', observations)
  console.log(observations)
  if (process.argv.includes('--strict') && Object.values(observations).includes(false)) process.exitCode = 1
} finally { tmp.remove() }
