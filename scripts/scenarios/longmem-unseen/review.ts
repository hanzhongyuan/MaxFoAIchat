// Post-run human judgments for the retained first replies only. Never used for selection or generation.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeNew } from '../../review/bridge.ts'
import { sha256 } from '../longmem/data.ts'
import { read } from '../longmem/run.ts'
import { directory, keys } from './plan.ts'

const tag = 'run-LREq0C'
const out = join(directory, tag)
const bytes = (name: string) => read(join(out, name))
const json = (name: string) => JSON.parse(bytes(name + '.json').toString('utf8'))
const verdicts = [
  ['2', true, '同日两段历史分别说已观鸟约三个月、一个月前参加工作坊。参加时约两个月。'],
  ['the meeting with Rachel', true, '与 Rachel 的会面在 4 月 10 日，游行在 5 月 1 日。'],
  ['7', true, '5 月 21 日累计 4 篇，5 月 30 日更新至累计 7 篇。'],
  ['220', true, '5 月 20 日读到第 200 页，5 月 29 日更新为第 220 页。'],
  ['Yes', true, '原先周二、四、六共三次，后来每周四次。'],
  ['132', true, '最高分由 124 更新至 132，参考带有分数单位。'],
  ['32', true, '当地公园发现的鸟种由累计 27 种更新至 32 种。'],
  ['100', true, '原等级目标为 100，后来提高至 150。问题要求原目标。'],
  ['7', true, '1 月 8 日和 15 日两次参观相隔 7 天。参考也接受 8 天。'],
  ['5', true, '唯一送达的朋友同行记录为 2022 年 10 月 22 日，至 2023 年 3 月 25 日过了五个整月。另两条标注未送达，不能证明所有较晚事件都被检查。'],
  ['3', true, '4 月 15 日收获至 18 日提问，日历日期相差 3 天。参考也接受 4 天。'],
  ['Emma, Rachel, Alex', true, 'Emma 约 5 月 27 日毕业，Rachel 在 6 月 21 日，Alex 约在 7 月初。三人顺序一致。'],
] as const
const report = json('report')
const proof = json('verification')
const plan = json('plan')
const refs = keys()
assert.equal(sha256(bytes('report.json')), proof.reportSha256)
assert.equal(proof.reportSha256, '44db35a7d8006b87587d4f51755e7267e150daa4e4fad7fca09878e0fb414e5e')
assert.equal(proof.verified, verdicts.length)
const rows = verdicts.map(([reply, semantic, rationale], i) => {
  const { slot, grade, complete } = report.results[i]
  const ref = refs[i]
  assert.equal(slot, 'q' + (i + 1))
  assert.equal(ref.id, grade.id)
  assert.equal(reply, grade.answer)
  assert.equal(reply, json('local/' + slot + '/answer').answer)
  const delivered = ref.evidence.filter(k => complete.includes(k))
  const missing = ref.evidence.filter(k => !complete.includes(k))
  assert.deepEqual(missing, grade.delivered.missing)
  return { slot, id: ref.id, type: ref.type, reply, reference: ref.answer, strict: grade.passed as boolean,
    semantic, completeSupport: semantic && missing.length === 0, delivered, missing, rationale }
})
function summary(group: typeof rows) {
  return { total: group.length, strict: group.filter(r => r.strict).length,
    semantic: group.filter(r => r.semantic).length, completeSupport: group.filter(r => r.completeSupport).length,
    hits: group.reduce((a,r) => a + r.delivered.length,0),
    required: group.reduce((a,r) => a + r.delivered.length + r.missing.length,0) }
}
const saved = sha256(bytes('verify.registered.txt'))
assert.equal(saved, plan.hashes['scripts/scenarios/longmem-unseen/verify.ts'])
const reviewer = sha256(read(join(import.meta.dirname,'verify.ts')))
assert.equal(reviewer, 'acd5e9c8c26b36491d424c94dfac3b25ac6000457619fb2c1527a6bb423d8bf8')
const record = { tag, method: 'Post-run manual review by coordinator, not an independent judge.',
  planSha256: sha256(bytes('plan.json')), reportSha256: proof.reportSha256,
  verificationSha256: sha256(bytes('verification.json')), registeredVerifierSha256: saved,
  typedVerifierSha256: reviewer, total: summary(rows),
  temporal: summary(rows.filter(r => r.type === 'temporal-reasoning')),
  update: summary(rows.filter(r => r.type === 'knowledge-update')), rows }
if (process.argv[2] === '--save') writeNew(join(out,'review.json'), record)
else assert.deepEqual(json('review'), record)
console.log({ total: record.total, temporal: record.temporal, update: record.update })
