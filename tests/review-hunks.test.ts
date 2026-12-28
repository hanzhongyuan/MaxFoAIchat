import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { localAnswers, writeNew, type Responder } from '../scripts/review/bridge.ts'
import { compileHunks, hunkFormat, hunkSuffix } from '../scripts/review/hunks.ts'
import { repairRequest, type Repair } from '../scripts/review/repair.ts'
import { runRound } from '../scripts/review/round.ts'
import { verifyRepair } from '../scripts/review/verify.ts'
import { ProjectChecks } from '../src/app/maintenance/checks.ts'
import { SourceMaintenance } from '../src/app/maintenance/index.ts'
import { digest } from '../src/app/workspace/paths.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const path = 'src/host/desk.ts'
const file = (text: string) => ({ path, sha256: digest(text), text })
const edit = (before: string, after: string) => ({ before, after })
const payload = (text: string, hunks: unknown[]) => ({ path, sha256: digest(text), hunks })
const compile = (text: string, hunks: unknown[]) => compileHunks(JSON.stringify(payload(text, hunks)), file(text))

test('所有定位均使用同一份原文，允许相邻、乱序、删除及包含引号和替换符的字面值', () => {
  const text = '前甲乙丙后'
  const edits = [edit('丙', ''), edit('甲', '乙'), edit('乙', '"x":$&$1\\😀')]
  const expected = { path, sha256: digest(text), before: '甲乙丙', after: '乙"x":$&$1\\😀' }
  assert.deepEqual(compile(text, edits), expected)
  assert.deepEqual(compile(text, edits.toReversed()), expected)
  assert.throws(() => compile(text, [edit('甲', '新'), edit('新', '错')]), /恰好出现一次/)
  assert.throws(() => compile(text, [edit('甲', '甲乙'), edit('乙', '')]), /没有实际修改/)
})

test('缺失、空白、重复、重叠、非法文本、无改动或跨版本的替换整份拒绝', () => {
  const text = '甲乙丙丁　aaa'
  const a = edit('甲乙', '新')
  const b = edit('丙丁', '另')
  for (const invalid of [null, [], {}, { before: '丙丁' }, { after: '下一条' }, { ...b, after: 3 },
    edit('', '增'), edit('　', '空'), edit('丙丁', '丙丁'), edit('查无', '错'), edit('aa', '重'),
    a, edit('乙丙', '交'), edit('甲', '内'), edit('丙丁', '\0'), edit('丙丁', '\ud800'),
    { ...b, sha256: digest(text) }, { ...b, path }, { ...b, extra: true }]) {
    assert.throws(() => compile(text, [a, invalid]))
  }
  const valid = payload(text, [a, b])
  for (const value of [null, [], { ...valid, path: 'src/else.ts' }, { ...valid, sha256: digest('旧') },
    { ...valid, hunks: {} }, { ...valid, hunks: [] }, { ...valid, hunks: [a] }, { ...valid, confirmed: true },
    { ...valid, ...a }]) {
    assert.throws(() => compileHunks(JSON.stringify(value), file(text)))
  }
  const raw = JSON.stringify(valid)
  assert.throws(() => compileHunks(raw, { ...file(text), text: text + '改' }))
  assert.throws(() => compileHunks(raw.replace('{', '{"path":"其他",'), file(text)), /重复/)
  assert.throws(() => compileHunks(raw.replace('"after":', '"\\u0061fter":"隐藏","after":'), file(text)), /重复/)
  const letters = 'abcdefghijklmnopq'
  const edits = Array.from(letters, c => edit(c, c.toUpperCase()))
  assert.equal(compile(letters, edits.slice(0, 16)).after, 'ABCDEFGHIJKLMNOP')
  assert.throws(() => compile(letters, edits), /段数/)
})

test('单段的 64 KiB 上限包括两处之间未改的原文，前后像各按 UTF-8 字节计', () => {
  const gap = 'x'.repeat(65_534)
  const edits = [edit('A', 'a'), edit('B', 'b')]
  assert.equal(Buffer.byteLength(compile('A' + gap + 'B', edits).after), 65_536)
  assert.throws(() => compile('A' + gap + 'xB', edits), /字节上限/)
  assert.throws(() => compile('A' + gap + 'B', [edit('A', '甲'), edits[1]]), /字节上限/)
})

test('三处短改只产生一份候选、一次独立审批及一次交付，核验重算后仍可单独回退', async t => {
  const network = t.mock.method(globalThis, 'fetch', async () => assert.fail('禁止外发'))
  t.after(() => assert.equal(network.mock.callCount(), 0))
  using tmp = mkdtempDisposableSync(join(tmpdir(), 'review-hunks-'))
  const root = realpathSync.native(tmp.path)
  const name = 'fix-host-Hunks3'
  const dir = join(root, 'artifacts/review', name)
  const at = (part: string) => join(dir, part)
  const source = join(root, path)
  const ownerId = 'local-source-reviewer'
  const role = 'dispatch'
  const gap = '\r\n' + '// 保留中间行\r\n'.repeat(300)
  const code = (a: string, b: string, c: string) => '\ufeffexport const a="' + a + '"' + gap +
    'export const b="' + b + '"' + gap + 'export const c="' + c + '"'
  const original = code('旧甲', '旧乙', '旧丙')
  const updated = code('新甲', '$&二', '三')
  const answer = JSON.stringify(payload(original, [edit('旧丙', '三'), edit('旧甲', '新甲'), edit('旧乙', '$&二')]))
  for (const d of [dir, join(root, 'src/host'), join(root, 'tests')]) mkdirSync(d, { recursive: true })
  writeNew(join(root, 'package.json'), { name: 'maxfoaichat', type: 'module' })
  writeNew(source, original)
  writeNew(join(root, 'tests/host-receipt-replay.test.ts'), [
    "import test from 'node:test'", "import assert from 'node:assert/strict'",
    "import {a,b,c} from '../src/host/desk.ts'", "test('显示三处文案',()=>assert.deepEqual([a,b,c],['新甲','$&二','三']))",
  ].join('\n'))
  const checks = new ProjectChecks({ root, authorize: g => g.suite === 'replay' && g.actorId === ownerId })
  const run = () => checks.run('replay', { actorId: ownerId, taskId: role, operationId: randomUUID(),
    expectedRevision: checks.plan('replay').revision })
  const before = await run()
  assert.equal(before.failed, 1)
  writeNew(at('before.json'), before)
  const summary = '本机测试 replay 未通过 1/1。' + before.failedTests.join('、')
  const job: Repair = { role, path, subject: '修改三处文案。', context: '保留未选中行。', ranges: [[1, 1], [302, 302], [603, 603]] }
  const legacy = repairRequest(job, file(original), summary)
  job.hunks = true
  const request = repairRequest(job, file(original), summary)
  delete job.hunks
  assert.ok(!legacy.dispatch.title.includes(hunkFormat))
  assert.ok(request.dispatch.title.endsWith(hunkSuffix))
  const mailbox = localAnswers(dir)
  const respond: Responder = (q, signal, stage) => {
    const result = mailbox(q, signal, stage)
    writeNew(at('answers/' + q.reply), answer)
    return result
  }
  const [output] = await runRound(dir, [request.dispatch], Object.assign(respond, mailbox), AbortSignal.timeout(30_000))
  const raw = readFileSync(at(output.output), 'utf8')
  assert.equal(raw, answer)
  function open<T>(use: (m: SourceMaintenance) => T) {
    const store = new SqliteStore(at('plans.sqlite'))
    try { return use(new SourceMaintenance(store, { root, ownerId, allowedPaths: [path] })) }
    finally { store.close() }
  }
  const verify = () => verifyRepair(root, name)
  const plan = open(m => {
    assert.throws(() => m.prepare(legacy.parse(raw)), /请求字段/)
    assert.throws(() => request.parse(JSON.stringify({ path, sha256: digest(original), ...edit('旧甲', '新甲') })))
    const p = m.prepare(request.parse(raw))
    assert.equal(m.preview(p.id), updated)
    assert.equal(p.nextSha256, digest(updated))
    return p
  })
  writeNew(at('pending.json'), [plan])
  writeNew(at(role + '.diff'), plan.diff)
  const approval = { actorId: ownerId, confirmed: true, digest: plan.digest, evidence: '仅供夹具核对' }
  open(m => {
    assert.throws(() => m.commit(plan.id, { ...approval, confirmed: false }))
    assert.throws(() => m.commit(plan.id, { ...approval, digest: digest(answer) }))
  })
  assert.equal(readFileSync(source, 'utf8'), original)
  assert.equal(verify().state, 'pending')
  const receipt = open(m => m.commit(plan.id, approval))
  writeNew(at('delivery-' + plan.id + '.json'), { ...receipt, verifiedAt: Date.now() })
  assert.deepEqual(open(m => m.commit(plan.id, approval)), receipt)
  assert.throws(() => open(m => m.prepare(request.parse(raw))), /文件版本不符/)
  assert.equal(readFileSync(source, 'utf8'), updated)
  const after = await run()
  assert.equal(after.passed, 1)
  writeNew(at('after-' + randomUUID() + '.json'), { ...after, sameTests: after.revision === before.revision,
    sources: [{ path, sha256: digest(updated) }], stableSources: true })
  const verified = verify()
  assert.equal(verified.state, 'verified', verified.problem)
  assert.equal(verified.items.length, 1)
  assert.equal(verified.items[0].deliveryId, receipt.deliveryId)
  const archived = readFileSync(at('plan.json'), 'utf8')
  for (const format of [undefined, null, 'unknown']) {
    const plan = JSON.parse(archived)
    plan.materials[0].sources[0].proposalFormat = format
    writeFileSync(at('plan.json'), JSON.stringify(plan))
    assert.equal(verify().state, 'invalid')
  }
  writeFileSync(at('plan.json'), archived)
  // Even mutually consistent reply, capture, report and receipt bytes must
  // reconstruct the same exact replacement as the one approved in SQLite.
  const receipts = JSON.parse(readFileSync(at('receipts.json'), 'utf8'))
  const reply = role + '-' + output.request.slice(0, 16) + '.md'
  function replaceAnswer(value: string) {
    for (const name of ['answers/' + reply, 'captured/' + reply, output.output]) writeFileSync(at(name), value)
    receipts.captures[output.request] = receipts.output[0].hash = digest(value)
    writeFileSync(at('receipts.json'), JSON.stringify(receipts))
  }
  replaceAnswer(answer.replace('新甲', '非原审批'))
  assert.equal(verify().state, 'invalid')
  replaceAnswer(JSON.stringify({ path, sha256: plan.sha256, before: plan.before, after: plan.after }))
  assert.equal(verify().state, 'invalid')
  replaceAnswer(answer)
  assert.equal(verify().state, 'verified')
  const rollback = open(m => m.rollbackPlan(plan.id))
  writeNew(at('rollback-' + rollback.id + '.json'), rollback)
  assert.throws(() => open(m => m.commit(rollback.id, approval)), /审批摘要/)
  assert.equal(readFileSync(source, 'utf8'), updated)
  open(m => m.commit(rollback.id, { ...approval, digest: rollback.digest }))
  assert.equal(readFileSync(source, 'utf8'), original)
  assert.equal(verify().state, 'rollback')
})
