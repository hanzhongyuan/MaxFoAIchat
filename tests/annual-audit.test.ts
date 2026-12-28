import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

// Audit only this archived pair of requests and answers. Do not invoke the app,
// use its ledger/checker, or follow any path supplied by a receipt.
const round = new URL('../artifacts/annual/round-K4XBr9/', import.meta.url)
const read = (name: string) => readFileSync(new URL(name, round), 'utf8')
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const skip = !existsSync(round) && '未提供本地 P27 归档 round-K4XBr9'

function cents(text: string) {
  assert.match(text, /^\d+\.\d{2}$/)
  return BigInt(text.replace('.', ''))
}

test('P27 归档 · 独立复算两份正文、授权摘录、两道任务和最终交付', { skip }, () => {
  const receipt = JSON.parse(read('receipts.json'))
  const csv = read('青禾文具季度明细.csv')
  const final = read('青禾文具2026双语年报.md')
  const [header, ...lines] = csv.trimEnd().split('\n')
  assert.equal(header, '季度,营业收入（元）,营业成本（元）,内部批次')
  assert.equal(lines.length, 4)
  const rows = lines.map((line, i) => {
    const columns = line.split(',')
    assert.equal(columns.length, 4)
    const [period, revenue, cost] = columns
    assert.equal(period, ['一季度', '二季度', '三季度', '四季度'][i])
    const income = cents(revenue)
    const expenses = cents(cost)
    return [income, expenses, income - expenses]
  })
  assert.ok(rows.slice(0, 3).every(row => row[0] < rows[3][0]))
  rows.push([0, 1, 2].map(i => rows.reduce((sum, row) => sum + row[i], 0n)))
  assert.equal(rows[4][2], rows[4][0] - rows[4][1])

  const stages = [
    ['writer', 'writer-2b47fb5211ce709d', receipt.writer, ['一季度', '二季度', '三季度', '四季度', '全年'],
      '## 青禾文具 2026 年度经营简报（虚构）', '四季度营业收入为全年最高。', '| 期间 | 营业收入（元） | 营业成本（元） | 毛利（元） |'],
    ['translator', 'translator-49a9ba45945fdf27', receipt.translation, ['Q1', 'Q2', 'Q3', 'Q4', 'Full year'],
      '## Qinghe Stationery 2026 Annual Report (Fictional)', 'Revenue was highest in the fourth quarter.', '| Period | Revenue (CNY) | Cost of sales (CNY) | Gross profit (CNY) |'],
  ] as const
  const answers: string[] = []
  for (const [role, stem, stage, periods, title, summary, headings] of stages) {
    const request = JSON.parse(read(`${role}/requests/${stem}.json`))
    const body = read(`${role}/answers/${stem}.md`).trimEnd()
    assert.equal(request.role, role)
    assert.equal(stage.model.role, role)
    assert.equal(stage.version, 'v1')
    assert.equal(request.ref, stage.model.ref)
    assert.equal(stem, role + '-' + request.ref.slice(0, 16))
    assert.equal(request.reply, stem + '.md')
    assert.equal(sha(JSON.stringify(request.input)), stage.model.inputDigest)
    assert.equal(sha(body), stage.model.digest)
    const messages = request.input.messages
    if (role === 'writer') {
      assert.ok(messages[1].content.endsWith('\n' + csv))
    } else {
      assert.equal(messages.length, 2)
      assert.equal(messages[1].content.split('\n获准摘录\n')[1], answers[0])
      assert.equal(sha(messages[1].content), stage.materialVersion)
      assert.doesNotMatch(JSON.stringify(request.input), /内部批次|QH-|\.csv/u)
    }
    const checks = rows.map((row, i) => {
      const [revenue, cost, grossProfit] = row.map(n => `${n / 100n}.${String(n % 100n).padStart(2, '0')}`)
      return { period: periods[i], revenue, cost, grossProfit }
    })
    const table = checks.map(row => '| ' + Object.values(row).join(' | ') + ' |')
    assert.equal(body, [title, '', summary, '', headings, '| --- | ---: | ---: | ---: |', ...table].join('\n'))
    assert.deepEqual(stage.checks, checks)
    answers.push(body)
  }
  assert.equal(final, answers.join('\n\n'))
  assert.equal(receipt.source.name, '青禾文具季度明细.csv')
  assert.equal(receipt.delivery.path, '青禾文具2026双语年报.md')
  assert.equal(Buffer.byteLength(csv), receipt.source.bytes)
  assert.equal(sha(csv), receipt.source.digest)
  assert.equal(sha(csv), '4f2e642c775bc6eff10ae309a51a1f92250f3f3a9412874b56e8b1b65a39d8d1')
  assert.equal(receipt.delivery.sourceMessageId, receipt.source.messageId)
  assert.equal(receipt.delivery.taskId, receipt.writer.taskId)
  assert.notEqual(receipt.translation.taskId, receipt.writer.taskId)
  assert.equal(receipt.translation.status, 'finished')
  assert.equal(receipt.delivery.version, 'v2')
  assert.deepEqual(receipt.delivery.notices.map(({ label, seq }: { label: string, seq: number }) => [label, seq]),
    [['已验收', 5], ['已正式交付', 6]])
  assert.equal(Buffer.byteLength(final), receipt.backup.bytes)
  assert.equal(sha(final), receipt.backup.digest)
  assert.equal(sha(final), receipt.backup.retrievedDigest)
  assert.equal(receipt.transport, 'embedded')
  assert.equal(receipt.responseMode, 'local-file')
  assert.equal(receipt.outboundItems, 0)
})
