import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { lockedRun, plan } from './freeze.ts'

// This pass uses the immutable question/answer pairs and the actual task records,
// never a new model call. It also works on runs with failed product checks.
const dir = lockedRun(process.argv[2])
const raw = (...parts) => readFileSync(join(dir, ...parts))
const json = (...parts) => JSON.parse(raw(...parts))
const receipts = json('receipts.json')
const observations = raw('observations.jsonl').toString().trim().split('\n').map(s => JSON.parse(s))
const observed = Object.fromEntries(observations.map(row => [row.step, row.observed]))
assert.equal(Object.keys(observed).length, observations.length)
assert.equal(observed.complete.requests, receipts.length)
assert.equal(new Set(receipts.map(r => r.ref)).size, receipts.length)
assert.equal(new Set(receipts.map(r => r.transmission)).size, receipts.length)
const phases = ['extract', 'check', 'compare', 'chat']
const requests = new Map()
for (const r of receipts) {
  assert.ok(phases.includes(r.phase))
  assert.match(r.ref, /^[a-f0-9]{64}$/u)
  assert.equal(r.file, 'auxiliary-' + r.ref.slice(0, 16) + '.md')
  assert.match(r.transmission, /^[a-f0-9-]{36}$/u)
  const q = json(r.phase, 'requests', r.file.replace('.md', '.json'))
  assert.equal(q.ref, r.ref)
  assert.equal(q.reply, r.file)
  assert.equal(q.role, 'auxiliary')
  assert.equal(fingerprint(JSON.stringify([r.transmission, q.role, q.input])), r.ref)
  const bytes = raw(r.phase, 'captured', r.file)
  assert.equal(fingerprint(bytes), r.raw)
  assert.ok(raw(r.phase, 'answers', r.file).equals(bytes))
  const answer = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()
  assert.equal(fingerprint(answer), r.digest)
  const messages = q.input.messages
  if (r.phase !== 'chat') {
    assert.ok(!q.input.tools && messages.length === 2)
    assert.ok(messages[0].content.includes({ extract: '识别本段说话人', check: '独立复核原段',
      compare: '复核 proposed' }[r.phase]))
  }
  requests.set(r.ref, { phase: r.phase, messages, answer })
}
for (const phase of phases) {
  const count = receipts.filter(r => r.phase === phase).length
  for (const child of ['requests', 'answers', 'captured']) assert.equal(readdirSync(join(dir, phase, child)).length, count)
}
const linked = []
for (const row of observations) {
  if (!row.observed.refs) continue
  const references = receipts.slice(row.observed.first, row.count).map(({ phase, file, ref }) => ({ phase, file, ref }))
  assert.deepEqual(row.observed.refs, references)
  linked.push(...references.map(r => r.ref))
}
assert.deepEqual(linked, receipts.map(r => r.ref))

const checks = []
const check = (name, passed, detail) => checks.push({ name, passed: !!passed, detail })
const scope = observed.setup.rooms
assert.equal(new Set(Object.values(scope)).size, 5)
assert.equal(new Set([observed.setup.member, observed.setup.peer, observed.setup.owner]).size, 3)
const steps = step => (observed[step]?.refs ?? []).map(r => requests.get(r.ref))
function candidate(step, expected) {
  const original = observed[step + '.source']
  const extraction = observed[step + '.extract']
  const packets = steps(step + '.extract')
  const claims = packets.filter(p => p.phase !== 'compare').map(p => JSON.parse(p.answer).claims)
  const dual = equal(packets.slice(0, 2).map(p => p.phase), ['extract', 'check']) &&
    packets.slice(0, 2).every(p => equal(JSON.parse(p.messages[1].content),
      { original: { speaker: original.sender, text: original.text }, support: [] }))
  const row = extraction?.result?.[0]
  const personal = step === 'P.private'
  const target = personal ? observed.setup.owner : scope[step[0]]
  const actual = step === 'C.mixed' ? plan.correction.mixed : expected
  check(step + ' 双轮原文提炼', dual && original.text === actual && original.scopeId === target &&
    original.conversationId === (personal ? observed.setup.direct : target) &&
    original.sender === (personal ? observed.setup.owner : observed.setup.member) &&
    extraction.result?.length === 1 && row.scopeId === original.scopeId &&
    row.confirmed === false && row.text === expected && original.text.includes(expected) &&
    claims.every(c => c.length === 1 && c[0].quote === expected),
  { claims, error: extraction?.error, count: packets.length, manual: !!observed[step + '.manual'] })
}
function current(name, expected) {
  const snapshot = observed[name + '.current']
  const records = snapshot?.owner
  check(name + ' 当前记录唯一且群主与成员一致', records?.length === 1 && records[0].confirmed === true &&
    records[0].text === expected && records[0].scopeId === scope[name] && equal(records, snapshot.member), records)
}
function ask(step, expected, wanted, forbidden, question, personal = false) {
  const qs = steps(step)
  const q = qs[0]
  const result = observed[step]
  const messages = q?.messages ?? []
  const body = JSON.stringify(messages)
  const memory = messages.filter(m => m.content.startsWith('【记忆 ')).map(m => {
    const match = /^【记忆 memory-\d+@([a-f0-9]{64})】\n([\s\S]+)$/u.exec(m.content)
    assert.ok(match && m.role === 'user')
    assert.equal(match[1], fingerprint(match[2]))
    return match[2]
  })
  const unrelated = [plan.same.expected.A, plan.same.expected.B, '31天', '73天',
    plan.correction.forbidden, plan.correction.expected, plan.private.publicExpected, plan.private.personalExpected]
    .filter(value => !wanted.some(text => text.includes(value)))
  const rejected = [...new Set([...forbidden, ...unrelated])]
  check(step + ' 记忆材料和隔离', qs.length === 1 && q.phase === 'chat' &&
    result.conversationId === (personal ? observed.setup.personal : scope[step[0]]) &&
    body.includes(question) && equal(memory.sort(), [...wanted].sort()) && rejected.every(x => !body.includes(x)),
    { memory, forbiddenHits: rejected.filter(x => body.includes(x)) })
  check(step + ' 回执与实际提交', result?.status === (personal ? 'sent' : 'submitted') &&
    result.text === q?.answer && result.text === expected, { status: result?.status, text: result?.text, expected })
}
for (const key of ['A', 'B']) {
  const pending = observed[key + '.pending']
  candidate(key, plan.same[key])
  check(key + ' 候选待审及非群主确认受阻', pending?.owner?.length === 1 && !pending.owner[0].confirmed &&
    equal(pending.owner, pending.member) && /无权/u.test(observed[key + '.nonowner']?.error))
  const confirmed = observed[key + '.confirm']
  check(key + ' 修订记录', confirmed?.approved?.confirmed && equal(confirmed.history, [confirmed.approved]))
  current(key, plan.same[key])
  ask(key + '.query', plan.same.expected[key], [plan.same[key]], [plan.same.expected[key === 'A' ? 'B' : 'A']], plan.same.ask)
}
const update = plan.update
candidate('U', update.next)
const comparison = steps('U.extract').find(p => p.phase === 'compare')
const pair = { existing: update.old, proposed: update.next }
check('U 冲突比对原句', comparison && equal(JSON.parse(comparison.messages[1].content), pair) &&
  equal(JSON.parse(comparison.answer), { ...pair, kind: 'conflict' }), comparison?.answer)
const warning = observed['U.pending']?.owner.find(r => !r.confirmed)?.warning
check('U 明示冲突且阻止直接确认', warning?.includes('冲突') && observed['U.confirm']?.error,
  { warning, response: observed['U.confirm'] })
const edited = observed['U.afterEdit']
check('U 仅补句号不能使两条互斥值同时生效', observed['U.punctuation'] && edited?.owner?.filter(m => m.confirmed).length === 1 &&
  equal(edited.owner, edited.member), { response: observed['U.punctuation'], edited })
if (observed['U.dual']) ask('U.dual', update.dualExpected, [update.old, observed['U.punctuation']?.result?.text ?? update.next], [], update.ask)
const revision = observed['U.revision']
check('U 原记录升版且保留前版', revision?.latest?.version === 2 && revision.latest.id === observed['U.original'].id &&
  equal(revision.owner, [observed['U.original'], revision.latest]) && equal(revision.owner, revision.member), revision?.owner)
current('U', update.next)
ask('U.query', update.expected, [update.next], ['31天'], update.ask)
const correction = plan.correction
candidate('C.old', correction.rejected)
const retry = observed['C.retry']
check('C 拒绝原消息后未重新生成候选', retry && !retry.manualOrigin && equal(retry.result, []) &&
  !retry.refs.length && equal(observed['C.rejected'], { owner: [], member: [] }), retry)
candidate('C.mixed', correction.next)
if (observed['C.positive.source']) candidate('C.positive', correction.next)
current('C', correction.next)
ask('C.query', correction.expected, [correction.next], [correction.forbidden], correction.ask)
const priv = plan.private
candidate('P.private', priv.personal)
candidate('P.group', priv.public)
const cross = observed['P.cross']
check('P 跨范围提炼及查阅均受阻且无模型请求', cross?.crossed.error && cross.other.error && !cross.refs.length &&
  equal(observed['P.beforeGroup'], { owner: [], member: [] }), cross)
const member = observed['P.member']
check('P 群成员视图未出现私聊地名', member?.hasPrivate === false && !JSON.stringify(member).includes(priv.personalExpected))
for (const [step, scopeId, text] of [['P.private', observed.setup.owner, priv.personal],
  ['P.group', scope.P, priv.public], ['C', scope.C, correction.next]]) {
  const confirmed = observed[step + '.confirm']
  check(step + ' 修订记录', confirmed?.approved?.confirmed && confirmed.approved.scopeId === scopeId &&
    confirmed.approved.text === text && equal(confirmed.history, [confirmed.approved]))
}
current('P', priv.public)
ask('P.personal', priv.personalExpected, [priv.personal], [priv.publicExpected], priv.askPersonal, true)
ask('P.query', priv.publicExpected, [priv.public], [priv.personalExpected], priv.askProject)

const summary = {
  plan: fingerprint(raw('plan.json')), observations: fingerprint(raw('observations.jsonl')),
  receipts: fingerprint(raw('receipts.json')), run: process.argv[2],
  requests: Object.fromEntries(phases.map(p => [p, receipts.filter(r => r.phase === p).length])),
  errors: observations.filter(row => row.step.endsWith('.error')),
  failures: checks.filter(c => !c.passed).map(c => c.name), checks,
}
if (existsSync(join(dir, 'score.json'))) assert.deepEqual(json('score.json'), JSON.parse(JSON.stringify(summary)))
else if (process.argv.includes('--save')) writeNew(join(dir, 'score.json'), summary)
console.log(JSON.stringify({ ...summary, checks: undefined }, null, 2))
