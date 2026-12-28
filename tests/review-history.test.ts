import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { historyMarkdown, inspectHistory, summarizeHistory } from '../scripts/review/history.ts'
import type { verifyRepair } from '../scripts/review/verify.ts'
import { ProjectChecks } from '../src/app/maintenance/checks.ts'
import { digest } from '../src/app/workspace/paths.ts'

type Round = ReturnType<typeof verifyRepair>

// Synthetic verifier outputs isolate the cross-round accounting from the
// transcript, SQLite and receipt checks covered by review-verify.test.ts.
function fixture(name: string, time: number, failed = 0): Round {
  const before = { startedAt: time, finishedAt: time + 1, runId: randomUUID(), status: 'failed' as const,
    files: ['tests/host-model-roundtrip.test.ts'], revision: digest('test version'), projectId: digest('project'),
    total: 6, failed: 3, passed: 3, skipped: 0 }
  return {
    name, group: randomUUID(), suite: 'shutdown', state: failed ? 'failed' : 'verified', before, currentTests: 'match',
    items: [{ role: 'window', path: 'src/host/session.ts', sha256: digest(String(time)),
      nextSha256: digest(String(time + 10)), current: 'match', id: randomUUID(), state: 'committed',
      committedAt: time + 2, deliveryId: randomUUID() }],
    after: [{ ...before, startedAt: time + 3, finishedAt: time + 4, runId: randomUUID(), name: 'after-' + randomUUID() + '.json',
      status: failed ? 'failed' : 'passed', failed, passed: 6 - failed, state: failed ? 'failed' : 'verified',
      sameTests: true, sameSources: true, afterCommit: true }],
  }
}

test('同一档多轮交付只取最后交付，保留早期失败和已变的原始源码版本', () => {
  const old = fixture('fix-shutdown-Abc123', 10, 2)
  old.items[0].current = 'changed'
  old.state = 'changed'
  const next = fixture('fix-close-Def456', 20)
  const report = summarizeHistory([next, old])
  assert.equal(report.totals.deliveredRounds, 2)
  assert.equal(report.totals.committed, 2)
  assert.equal(report.totals.files, 1)
  assert.equal(report.totals.passedRounds, 1)
  assert.equal(report.totals.failedRounds, 1)
  assert.equal(report.totals.matchingRounds, 1)
  assert.deepEqual(report.totals.byRound.after, { total: 12, passed: 10, failed: 2, skipped: 0 })
  assert.equal(report.totals.byRound.before.failed, 6)
  assert.equal(report.totals.before.failed, 3)
  assert.deepEqual(report.totals.historical, { suites: 1, passed: 6, total: 6, failed: 0, skipped: 0 })
  const md = historyMarkdown({ ...report, current: undefined })
  assert.match(md, /4\/6 失败/)
  assert.match(md, /正文已变，后续 fix-close-Def456 以交付版为基线/)
  assert.match(md, /未执行/)
})

test('历史回归与当前相符分列，最新交付失败或缺快照时不借用较早的通过', () => {
  const old = fixture('fix-close-Aaa111', 10)
  old.items[0].current = 'replaced'
  old.state = 'changed'
  const last = fixture('fix-close-Bbb222', 20, 2)
  const { totals } = summarizeHistory([old, last])
  assert.equal(totals.passedRounds, 1)
  assert.equal(totals.replaced, 1)
  assert.equal(totals.matchingRounds, 0)
  assert.deepEqual(totals.historical, { suites: 1, total: 6, passed: 4, failed: 2, skipped: 0 })
  last.after[0].sameSources = null
  assert.equal(summarizeHistory([old, last]).totals.historical.suites, 0)
  last.after = []
  assert.equal(summarizeHistory([old, last]).totals.historical.suites, 0)
})

test('重复运行号的两轮、未完成的提案和回退均不能增加可比通过数', () => {
  const original = fixture('fix-close-Aaa111', 10)
  const copy = fixture('fix-close-Bbb222', 20)
  copy.after[0].runId = original.after[0].runId
  const pending = fixture('fix-close-Ccc333', 30)
  pending.state = 'pending'
  pending.items[0].state = 'pending'
  pending.after = []
  const rollback = fixture('fix-close-Ddd444', 40)
  rollback.state = 'rollback'
  rollback.items.push({ role: 'window', path: rollback.items[0].path, sha256: digest('rollback'),
    state: 'pending', rollbackOf: rollback.items[0].id })
  const report = summarizeHistory([original, copy, pending, rollback])
  assert.equal(report.totals.invalid, 2)
  assert.equal(report.totals.pending, 1)
  assert.equal(report.totals.committed, 1)
  assert.equal(report.totals.historical.suites, 0)
  assert.equal(report.totals.deliveredRounds, 0)
  assert.match(historyMarkdown({ ...report, current: undefined }), /待审，未获批准/)
})

test('只读核对不运行测试，显式复跑只执行项目登记的测试档一次，不能补造交付', async t => {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'review-history-'))
  t.after(() => tmp.remove())
  const root = realpathSync.native(tmp.path)
  const at = (name: string) => join(root, name)
  mkdirSync(at('tests'))
  writeFileSync(at('package.json'), JSON.stringify({ name: 'maxfoaichat', type: 'module' }))
  writeFileSync(at('tests/host-receipt-replay.test.ts'), [
    "import test from 'node:test'",
    "import { appendFileSync } from 'node:fs'",
    "test('registered', () => appendFileSync('runs.txt', 'x'))",
  ].join('\n'))
  writeFileSync(at('tests/other.test.ts'), "throw new Error('must never execute an archived file list')")
  const plan = new ProjectChecks({ root }).plan('replay')
  const review = at('artifacts/review')
  for (const name of ['fix-host-Abc111', 'fix-host-Abc222']) {
    const dir = join(review, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'before.json'), JSON.stringify({
      ...plan, status: 'failed', failed: 1, total: 1, passed: 0, skipped: 0, failedTests: ['unverified'],
      evidence: { ...plan, files: ['tests/other.test.ts'], runId: randomUUID(), startedAt: 1, finishedAt: 2,
        runtime: process.version, exitCode: 1, stdoutBytes: 0, stderrBytes: 0, stdoutSha256: digest(''), stderrSha256: digest('') },
    }))
  }
  const files = readdirSync(at('artifacts'), { recursive: true })
  const history = await inspectHistory(root)
  assert.equal(existsSync(at('runs.txt')), false)
  assert.equal(history.current, undefined)
  assert.equal(history.totals.committed, 0)
  assert.match(historyMarkdown(history), /没有完整的答复交付回执/)
  const report = await inspectHistory(root, true)
  assert.equal(readFileSync(at('runs.txt'), 'utf8'), 'x')
  assert.equal(report.current?.allPassed, true)
  assert.equal(report.current?.passed, 1)
  assert.equal(report.current?.comparable.suites, 0)
  assert.match(historyMarkdown(report), /对照的 0 档，未核实/)
  assert.equal(report.suites[0].current?.stableSources, null)
  assert.equal(report.totals.historical.suites, 0)
  assert.equal(report.totals.committed, 0)
  writeFileSync(at('tests/host-receipt-replay.test.ts'), "import test from 'node:test'\ntest.skip('not measured', () => {})")
  const skipped = await inspectHistory(root, true)
  assert.equal(skipped.current?.allPassed, false)
  assert.equal(skipped.current?.skipped, 1)
  assert.equal(skipped.current?.passed, 0)
  assert.deepEqual(readdirSync(at('artifacts'), { recursive: true }), files)
})
