// node scripts/review/history.ts [--recheck] [--json]
// By default only inspect the archives. Never append to a round or emit a new verification directory.
import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { CheckResult, CheckSuite } from '../../src/app/maintenance/checks.ts'
import { capture, descriptor, sameFile } from '../../src/app/workspace/paths.ts'
import { verifyRepair } from './verify.ts'
import { answerCounts, answerNote, answerSummary } from './fresh.ts'

type Round = ReturnType<typeof verifyRepair>
type Item = Round['items'][number]
type Counts = Pick<CheckResult, 'passed' | 'failed' | 'skipped' | 'total'>
type Recheck = Counts & {
  status: CheckResult['status']
  evidence?: CheckResult['evidence']
  stableSources: boolean | null
  sameTests: boolean | null
}

const phases = {
  committed: '已交付', pending: '待审，未获批准', approved: '已审批，未确认提交',
  unresolved: '提交未结', proposed: '仅有建议', rejected: '未形成有效提案',
}
const sourceState = { match: '相符', changed: '正文已变', replaced: '同文换件', unavailable: '未核实' }
const testState = { match: '相符', changed: '测试已变', project: '项目标记已变', unavailable: '未核实' }
const states = {
  verified: '通过', historical: '通过，缺源码快照', changed: '交付后现场有变化', testsChanged: '测试档或用例数已变',
  sourcesChanged: '快照与交付版本不符', noFailure: '未复现失败', failed: '失败', cancelled: '取消',
  interrupted: '中断或有跳过', pending: '待审', proposed: '仅有建议', rejected: '提案无效',
  unresolved: '未核实', rollback: '含回退，另核', invalid: '证据未核实',
}
const empty = () => ({ passed: 0, failed: 0, skipped: 0, total: 0 })
function sum(rows: Counts[]) {
  const counts = empty()
  for (const row of rows) for (const key of Object.keys(counts) as (keyof Counts)[]) counts[key] += row[key]
  return counts
}

// verifyRepairs also writes a new report. Use its per-round verifier and apply its
// duplicate-ID rule here so that this command can run on a read-only checkout.
function distinctRounds(input: readonly Round[]) {
  const seen = new Map<string, number>()
  const duplicate = new Set<number>()
  input.forEach((r, index) => {
    for (const id of [r.group, r.before?.runId, ...r.after.map(a => a.runId),
      ...r.items.flatMap(i => [i.request, i.id, i.deliveryId])]) {
      if (!id) continue
      const previous = seen.get(id)
      if (previous !== undefined) duplicate.add(previous).add(index)
      else seen.set(id, index)
    }
  })
  return input.map((r, index): Round => {
    if (duplicate.has(index) || r.state === 'invalid') {
      return { name: r.name, suite: r.suite, items: [], after: [], state: 'invalid',
        problem: duplicate.has(index) ? '项目、请求、运行、提案或交付编号重复，相关轮次均排除' : r.problem }
    }
    return r
  }).sort((a, b) => (a.before?.startedAt ?? Infinity) - (b.before?.startedAt ?? Infinity))
}

const delivered = (r: Round) => r.items.length > 0 && r.items.every(i => !i.rollbackOf && i.state === 'committed')
const deliveryTime = (r: Round) => Math.max(...r.items.map(i => i.committedAt ?? 0))
function regression(r: Round) {
  const last = r.after.at(-1)
  if (!delivered(r) || !last?.sameTests || !last.afterCommit || !last.sameSources ||
      !['verified', 'failed'].includes(last.state)) return undefined
  return last
}

function compare(rounds: Round[]) {
  const comparable = rounds.filter(r => regression(r))
  return { before: sum(comparable.map(r => r.before!)), after: sum(comparable.map(r => regression(r)!)) }
}

export function summarizeHistory(input: readonly Round[]) {
  const rounds = distinctRounds(input)
  const items = rounds.flatMap(r => r.items.filter(i => !i.rollbackOf))
  const commits = items.filter(i => i.state === 'committed')
  const complete = rounds.filter(delivered)
  const suites = [...new Set(rounds.filter(r => r.state !== 'invalid' && r.before).map(r => r.suite))]
    .sort().map(suite => {
      const group = rounds.filter(r => r.suite === suite && r.state !== 'invalid')
      // Pick by delivery time, not directory order or the age of a later rerun of an old version.
      const [first, second] = group.filter(delivered).sort((a, b) => deliveryTime(b) - deliveryTime(a))
      const latest = first && (!second || deliveryTime(first) > deliveryTime(second)) ? first : undefined
      return { suite, rounds: group.map(r => r.name), latest: latest?.name, historical: latest && regression(latest),
        current: undefined as Recheck | undefined }
    })
  const selected = complete.filter(r => suites.some(s => s.latest === r.name && s.historical))
  const distinct = compare(selected)
  const totals = {
    rounds: rounds.length, invalid: rounds.filter(r => r.state === 'invalid').length,
    answerEvidence: answerCounts(items),
    deliveredRounds: complete.length, committed: commits.length, files: new Set(commits.map(i => i.path)).size,
    pending: items.filter(i => i.state === 'pending').length,
    unresolved: rounds.filter(r => r.state === 'unresolved').length,
    legacyRequests: rounds.filter(r => r.requestBinding === 'legacy').flatMap(r => r.items.filter(i => !i.rollbackOf)).length,
    recomputedRequests: rounds.filter(r => r.requestBinding === 'recomputed').flatMap(r => r.items.filter(i => !i.rollbackOf)).length,
    matched: commits.filter(i => i.current === 'match').length, changed: commits.filter(i => i.current === 'changed').length,
    replaced: commits.filter(i => i.current === 'replaced').length,
    unavailable: commits.filter(i => !i.current || i.current === 'unavailable').length,
    passedRounds: complete.filter(r => regression(r)?.state === 'verified').length,
    failedRounds: complete.filter(r => regression(r)?.state === 'failed').length,
    matchingRounds: rounds.filter(r => r.state === 'verified').length,
    byRound: compare(complete), before: distinct.before,
    historical: { suites: selected.length, ...distinct.after },
  }
  return { rounds, suites, totals }
}

type History = ReturnType<typeof summarizeHistory>
async function recheckSuite(root: string, suite: string, group: Round[], latest?: string): Promise<Recheck> {
  const { CHECK_SUITES, ProjectChecks } = await import('../../src/app/maintenance/checks.ts')
  const unavailable: Recheck = { ...empty(), status: 'unavailable', stableSources: null, sameTests: null }
  if (!Object.hasOwn(CHECK_SUITES, suite)) return unavailable
  // Both suite names and target paths originate in verifyRepair's fixed scope table.
  // Never pass a file list, command or code from a receipt to the runner.
  const paths = [...new Set(group.flatMap(r => r.items.map(i => i.path)))]
  const snapshot = () => paths.map(path => descriptor(capture(join(root, path), 1024 * 1024)))
  try {
    const actorId = 'local-source-reviewer'
    const checks = new ProjectChecks({ root, authorize: g => g.actorId === actorId && g.suite === suite })
    const plan = checks.plan(suite as CheckSuite)
    const original = snapshot()
    const result = await checks.run(plan.suite, { actorId, taskId: 'history-' + suite, operationId: randomUUID(),
      expectedRevision: plan.revision })
    const after = snapshot()
    const before = group.find(r => r.name === latest)?.before
    const { status, passed, total, failed, skipped, revision, evidence } = result
    return { status, passed, total, failed, skipped, evidence,
      stableSources: paths.length ? original.every((file, i) => file !== null && sameFile(file, after[i])) : null,
      sameTests: before && total ? before.revision === revision && before.total === total &&
        isDeepStrictEqual(before.files, plan.files) : null }
  } catch { return unavailable }
}

export async function inspectHistory(root: string, recheck = false) {
  const review = join(root, 'artifacts', 'review')
  if (!lstatSync(review).isDirectory() || realpathSync.native(review) !== review) throw new Error('无法核实审查目录')
  const names = readdirSync(review).filter(name => name.startsWith('fix-')).sort()
  const history = summarizeHistory(names.map(name => verifyRepair(root, name)))
  if (recheck) {
    for (const s of history.suites) {
      const group = history.rounds.filter(r => r.state !== 'invalid' && r.suite === s.suite)
      s.current = await recheckSuite(root, s.suite, group, s.latest)
    }
  }
  const runs = history.suites.flatMap(s => s.current ? [s.current] : [])
  const measured = runs.filter(r => r.evidence && r.total && r.stableSources !== false)
  const comparable = history.suites.flatMap(s => s.historical && s.current?.sameTests &&
    s.current.stableSources && s.current.evidence ? [s.current] : [])
  const current = recheck ? { requested: runs.length, suites: measured.length, ...sum(measured),
    comparable: { suites: comparable.length, ...sum(comparable) },
    allPassed: runs.length > 0 && measured.length === runs.length && runs.every(r => r.status === 'passed' && !r.skipped) } : undefined
  return { ...history, current }
}

function reason(r: Round) {
  if (r.problem) return '未核实，' + r.problem
  if (r.state === 'rollback' || !r.items.length) return states[r.state]
  const gaps = r.items.filter(i => i.state !== 'committed').map(i => i.role + ' ' + phases[i.state])
  return gaps.length ? gaps.join('、') : '已交付'
}
function sourceNote(item: Item, rounds: History['rounds']) {
  const state = sourceState[item.current ?? 'unavailable']
  if (item.current !== 'changed') return state
  const next = rounds.find(r => r.items.some(i => i.state === 'committed' && i.path === item.path &&
    (i.committedAt ?? 0) > (item.committedAt ?? 0) && i.sha256 === item.nextSha256))
  return state + (next ? '，后续 ' + next.name + ' 以交付版为基线' : '，后续变更来源未核实')
}
const counts = (x: Counts) => x.total ? x.passed + '/' + x.total + ' 通过，失败或取消 ' + x.failed + '，跳过 ' + x.skipped : '未核实'
const row = (...cells: (string | number)[]) => '| ' + cells.join(' | ') + ' |'
export function historyMarkdown({ rounds, suites, totals: t, current }: Awaited<ReturnType<typeof inspectHistory>>) {
  const lines = ['# 自修交付与回归核对', '',
    '共 ' + t.rounds + ' 轮，全部岗位完成源码交付 ' + t.deliveredRounds + ' 轮。核实 ' + t.committed +
    ' 次源码交付，涉及 ' + t.files + ' 个文件。待审 ' + t.pending + ' 份，未结 ' + t.unresolved + ' 轮，证据失配排除 ' + t.invalid + ' 轮。',
    '逐次比较交付版本，当前仍相符 ' + t.matched + ' 次，正文已变 ' + t.changed + ' 次，同文换件 ' +
    t.replaced + ' 次，未核实 ' + t.unavailable + ' 次。同一文件可以有多次交付。',
    '逐轮取末次回归，有交付版本和原测试档支持的结果中，全通过 ' + t.passedRounds + ' 轮，失败 ' +
    t.failedRounds + ' 轮。现场仍与原通过记录相符 ' + t.matchingRounds + ' 轮。',
    '按轮次累计含重复测试，修复前失败或取消 ' + t.byRound.before.failed + ' 项次。修复后 ' + counts(t.byRound.after) + '。',
    '', '## 按测试档去重', '',
    '每档取最后一次完整交付及该轮末次回归。可比 ' + t.historical.suites + ' 档，所选各轮修复前失败或取消 ' +
      t.before.failed + ' 项。修复后 ' + counts(t.historical) + '。',
    current ? '当前申请复跑 ' + current.requested + ' 档，可计数 ' + current.suites + ' 档，' + counts(current) + '。' +
      (current.comparable.suites < current.suites ? '其中可与历史交付按原测试档对照的 ' + current.comparable.suites +
        ' 档，' + counts(current.comparable) + '。' : '') :
      '本次仅读取档案。使用 `node scripts/review/history.ts --recheck` 复跑当前项目登记的测试。',
    '', row('测试档', '轮数', '最近完整交付', '历史通过', '当前实跑'), row('---', '---:', '---', '---', '---')]
  for (const s of suites) {
    const run = s.current
    const live = run ? (run.total ? counts(run) : '未核实') + ' · ' + run.status +
      (run.sameTests === false ? ' · 测试已变' : '') + (run.stableSources === false ? ' · 源码不稳，未计入' :
        run.stableSources === null ? ' · 缺交付目标快照' : '') : '未执行'
    lines.push(row(s.suite, s.rounds.length, s.latest ?? '未核实', s.historical ? counts(s.historical) : '未核实', live))
  }
  lines.push('', '## 各轮记录', '', row('轮次', '测试档', '修复前失败或取消', '源码交付', '当前测试档', '历史回归（按时间）', '交付情况'),
    row('---', '---', '---:', '---:', '---', '---', '---'))
  for (const r of rounds) {
    const items = r.items.filter(i => !i.rollbackOf)
    const runs = r.after.map(a => a.passed + '/' + a.total + ' ' + states[a.state]).join(' → ')
    lines.push(row(r.name, r.suite || '未知', r.before?.total ? r.before.failed + '/' + r.before.total : '—',
      items.length ? items.filter(i => i.state === 'committed').length + '/' + items.length : '—',
      testState[r.currentTests ?? 'unavailable'], runs || '未核实', reason(r)))
  }
  lines.push('', '## 实收答复与当前文件', '', answerSummary(t.answerEvidence),
    '有实收原件时，当前 answers/ 的差异单列，不影响已核实的交付。', '')
  for (const r of rounds) for (const i of r.items) {
    if (i.answerEvidence?.origin === 'captured' && i.answerEvidence.current !== 'match') {
      lines.push('- ' + r.name + ' · ' + i.role + ' · ' + answerNote(i.answerEvidence))
    }
  }
  lines.push('', '## 源码交付与当前文件', '')
  for (const r of rounds) for (const i of r.items) {
    if (i.state === 'committed') lines.push('- ' + r.name + ' · ' + i.path + (i.rollbackOf ? ' · 回退' : '') +
      ' · ' + sourceNote(i, rounds) + (i.verifiedAt ? '' : ' · 仅库内回执'))
  }
  lines.push('', '独立重算请求引用 ' + t.recomputedRequests + ' 项，旧档缺传输编号的 ' + t.legacyRequests +
    ' 项仅能交叉核对。回归快照仅覆盖本轮目标文件。' +
    '当前复跑不补写历史凭证，也无法证明某一处改动独自解决了问题。', '')
  return lines.join('\n')
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.some(s => !['--json', '--recheck'].includes(s))) {
    console.error('用法 node scripts/review/history.ts [--recheck] [--json]')
    process.exitCode = 1
  } else try {
    const root = realpathSync.native(fileURLToPath(new URL('../../', import.meta.url)))
    const history = await inspectHistory(root, args.includes('--recheck'))
    console.log(args.includes('--json') ? JSON.stringify(history, null, 2) : historyMarkdown(history))
    if (!history.rounds.length || history.totals.invalid || history.current?.allPassed === false) process.exitCode = 1
  } catch {
    console.error('无法核实自修档案或运行当前检查。')
    process.exitCode = 1
  }
}
