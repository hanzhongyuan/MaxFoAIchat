import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SkillManager, type SkillDocument, type SkillRef, type TrialCheck, type TrialPlan } from '../src/harness/skills/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const actor = { agentId: 'checker', scopeId: 'warehouse' }
const rule = (instructions: string): SkillDocument => ({ name: '批号标准化', summary: '规范标签批号', instructions })
const standard = (expected: string): TrialPlan => ({ samples: [{ id: 'standard', input: 'k21', expected }] })

function apply(instructions: string, value: unknown) {
  assert.equal(typeof value, 'string')
  const text = String(value)
  switch (instructions) {
    case '大写': return text.toUpperCase()
    case '小写': return text.toLowerCase()
    case '去空格': return text.trim()
    case '去空格并大写': return text.trim().toUpperCase()
    default: assert.fail('未知的处理步骤')
  }
}

function evaluate({ skill, load, sample }: TrialCheck) {
  const node = skill.dependencies.length ? load(skill.dependencies[0]) : skill
  const actual = apply(node.instructions, sample.input)
  return { passed: actual === sample.expected, evidence: JSON.stringify({ actual, expected: sample.expected }) }
}

async function publish(m: SkillManager, doc: SkillDocument, expected: string, previous?: SkillRef) {
  const ref = m.draft(actor, doc, previous)
  assert.equal((await m.trial(actor, ref, standard(expected), evaluate)).status, 'passed')
  return ref
}

test('回退后再次选用已验证的子技能，复用结论且下一次执行切换到该版本', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const m = new SkillManager(db)
  const v1 = await publish(m, rule('大写'), 'K21')
  const parent = await publish(m, {
    name: '打印入库标签', summary: '按选定的规则生成批号', instructions: '调用批号标准化',
    dependencies: [v1], steps: [{ id: 'normalize', childId: v1.skillId, instructions: '规范批号' }],
  }, 'K21')
  const v2 = await publish(m, rule('小写'), 'k21', v1)
  const select = async (id: string, target: SkillRef, expected: string) => {
    let checks = 0
    const batch = await m.verifyDependency(actor, parent, target, standard(expected), request => {
      checks++
      return evaluate(request)
    })
    assert.equal(batch.status, 'passed')
    const output = await m.execute(actor, parent, { id, input: 'k21' }, {
      instruction: ({ input, step }) => {
        assert.ok(input && typeof input === 'object' && 'input' in input)
        return { status: 'complete', value: apply(step.instructions, input.input) }
      },
    })
    assert.equal(output.status, 'complete')
    const [child] = m.load(actor, parent).dependencies
    assert.equal(child.skillId, target.skillId)
    return { checks, revision: child.revision, value: output.value }
  }
  assert.deepEqual(await select('first', v2, 'k21'), { checks: 1, revision: 2, value: 'k21' })
  assert.deepEqual(await select('rollback', v1, 'K21'), { checks: 1, revision: 1, value: 'K21' })
  assert.deepEqual(await select('reselect', v2, 'k21'), { checks: 0, revision: 2, value: 'k21' })
})

test('修复试跑在回归样例处中断，重开 SQLite 续跑失败后恢复可用旧版', async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-skill-'))
  const path = join(temp.path, 'skills.sqlite')
  let db = new SqliteStore(path)
  t.after(() => { try { db.close() } finally { temp.remove() } })
  const m = new SkillManager(db)
  const v1 = await publish(m, rule('去空格并大写'), 'K21')
  const v2 = await publish(m, rule('大写'), 'K21', v1)
  const defect = { id: 'spaces', input: ' K21 ', expected: 'K21' }
  assert.notEqual(apply(m.load(actor, v2).instructions, defect.input), defect.expected)
  const plan = { id: 'repair', samples: [defect] }
  await assert.rejects(m.repair(actor, v2, '未清理批号前后空格', rule('去空格'), plan, request => {
    if (request.index === 1) throw new Error('评估器中断')
    return evaluate(request)
  }), /评估器中断/)
  db.close()
  db = new SqliteStore(path)
  const restarted = new SkillManager(db)
  const pending = restarted.trialReport(actor, plan.id)
  assert.equal(pending.status, 'running')
  assert.deepEqual(pending.attempts.map(attempt => attempt?.passed), [true, undefined])
  const resumed = await restarted.trial(actor, pending.graph.root, pending.plan, request => {
    assert.equal(request.sample.id, 'standard')
    return evaluate(request)
  })
  assert.equal(resumed.status, 'failed')
  assert.deepEqual(resumed.attempts.map(attempt => attempt?.passed), [true, false])
  assert.equal(restarted.history(actor, v1.skillId).find(r => r.revision === 1)?.status, 'ready')
  const restored = restarted.current(actor, v1.skillId)
  assert.equal(restored?.revision, v1.revision)
  assert.deepEqual(restored, v1)
  assert.equal(apply(restarted.load(actor, v1).instructions, defect.input), defect.expected)
})
