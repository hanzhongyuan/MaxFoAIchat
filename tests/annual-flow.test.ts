import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fingerprint, writeNew, type Responder } from '../scripts/review/bridge.ts'
import { fileAnswers } from '../scripts/scenarios/annual/files.ts'
import { runAnnual } from '../scripts/scenarios/annual/flow.ts'
import { checkReport, ledger, translationRequest } from '../scripts/scenarios/annual/report.ts'

// Literal independent fixtures. The terminal entrypoint has no import of this
// simulated model and cannot silently substitute these answers.
const chinese = [
  '## 青禾文具 2026 年度经营简报（虚构）', '', '第四季度营业收入最高。', '',
  '| 期间 | 营业收入（元） | 营业成本（元） | 毛利（元） |',
  '| --- | ---: | ---: | ---: |',
  '| 一季度 | 128460.35 | 83412.20 | 45048.15 |',
  '| 二季度 | 154900.10 | 95110.55 | 59789.55 |',
  '| 三季度 | 147230.55 | 90612.05 | 56618.50 |',
  '| 四季度 | 181005.80 | 110388.50 | 70617.30 |',
  '| 全年 | 611596.80 | 379523.30 | 232073.50 |',
].join('\n')
const english = [
  '## Qinghe Stationery 2026 Annual Report (Fictional)', '', 'Revenue peaked in the fourth quarter.', '',
  '| Period | Revenue (CNY) | Cost of sales (CNY) | Gross profit (CNY) |',
  '| --- | ---: | ---: | ---: |',
  '| Q1 | 128460.35 | 83412.20 | 45048.15 |',
  '| Q2 | 154900.10 | 95110.55 | 59789.55 |',
  '| Q3 | 147230.55 | 90612.05 | 56618.50 |',
  '| Q4 | 181005.80 | 110388.50 | 70617.30 |',
  '| Full year | 611596.80 | 379523.30 | 232073.50 |',
].join('\n')

test('P27 · 仅模拟模型答复，两个真实临时账号在三台独立安装上完成双语年报并取回加密备份', async t => {
  const calls: string[] = []
  const simulated: Responder = async ({ role, input }) => {
    calls.push(role)
    const users = input.messages.filter(m => m.role === 'user')
    assert.equal(input.tools, undefined)
    if (role === 'writer') {
      assert.ok(users[0].content.includes(ledger.trimEnd()))
      assert.ok(!JSON.stringify(input).includes('attachment-'))
      return chinese
    }
    assert.equal(role, 'translator')
    assert.deepEqual(users, [{ role: 'user', content: translationRequest(chinese) }])
    assert.doesNotMatch(JSON.stringify(input), /批次|QH-|旧校样|入群前|\.csv/u)
    return english
  }
  const { evidence, report } = await runAnnual(simulated, t.signal)
  assert.deepEqual(calls, ['writer', 'translator'])
  assert.equal(report, chinese + '\n\n' + english)
  assert.equal(evidence.writer.taskId, evidence.delivery.taskId)
  assert.equal(evidence.source.messageId, evidence.delivery.sourceMessageId)
  assert.equal(evidence.translation.status, 'finished')
  assert.equal(evidence.backup.retrievedDigest, fingerprint(report))
  assert.equal(evidence.delivery.backup, 'verified')
  assert.deepEqual(evidence.modelCalls, calls)
  assert.equal(evidence.outboundItems, 0)
})

test('P27 · 受托译稿的全年毛利错一分钱，真实回传后必须中止验收', async t => {
  const wrong = english.replace('232073.50', '232073.51')
  const simulated: Responder = async q => q.role === 'writer' ? chinese : wrong
  await assert.rejects(runAnnual(simulated, t.signal), /en Full year 与源表不符/)
})

test('P27 · 原表和两个候选独立核对，拒绝错位、变更金额、遗漏小数、额外数字及错用单位', () => {
  assert.throws(() => checkReport(chinese, 'zh', ledger.replace('83412.20', '83412.21')), /源表/)
  assert.throws(() => checkReport(chinese.replace('一季度 |', '二季度 |'), 'zh', ledger), /期间/)
  assert.throws(() => checkReport(chinese.replace('45048.15', '45048.16'), 'zh', ledger), /源表/)
  assert.throws(() => checkReport(english.replace('232073.50', '232073.51'), 'en', ledger), /源表/)
  assert.throws(() => checkReport(english.replace('154900.10', '154900.1'), 'en', ledger), /小数/)
  assert.throws(() => checkReport(english.replace('Revenue peaked', 'Revenue 100 peaked'), 'en', ledger), /摘要/)
  assert.throws(() => checkReport(english.replace('CNY', 'USD'), 'en', ledger), /单位/)
  assert.throws(() => checkReport(chinese.replace('最高', '最低'), 'zh', ledger))
  assert.throws(() => checkReport(english.replace('peaked', 'was lowest'), 'en', ledger))
})

test('P27 · 文件代答逐个隔离，输入只读且答复按指定编号回收', async t => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'p27-answer-'))
  const directory = realpathSync.native(temp.path)
  const respond = fileAnswers(directory)
  for (const role of ['writer', 'translator']) {
    const input = { model: '模拟模型', messages: [{ role: 'user', content: role }] }
    const ref = fingerprint(JSON.stringify(input))
    const stem = role + '-' + ref.slice(0, 16)
    const question = { role, input, ref, reply: stem + '.md' }
    const result = respond(question, t.signal)
    const request = join(directory, role, 'requests', stem + '.json')
    assert.deepEqual(JSON.parse(readFileSync(request, 'utf8')), question)
    assert.equal(statSync(request).mode & 0o222, 0)
    const expected = role === 'writer' ? chinese : english
    writeNew(join(directory, role, 'answers', question.reply), expected)
    assert.equal(await result, expected)
  }
})
