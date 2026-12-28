import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { questions as bfcl } from './bfcl/source.ts'
import { groups as callmix } from './callmix/source.ts'
import { revision as coding } from './coding/source.ts'
import { url as dbbench } from './dbbench/source.ts'
import { businessRef, catalogRef, validLookup } from './engine.ts'
import { revision as ifeval } from './ifeval/data.ts'
import { sources as planning } from './planning/source.ts'
import { revision as retail } from './retail/source.ts'
import { revision as tables } from './tables/source.ts'
import { questions as toolqa, corpus } from './toolqa/source.ts'
import type { DeliveryMode } from './types.ts'
import { ids as workflowIds, revision as workflows, sources as workflowFiles } from './workflows/source.ts'

const raw = 'https://raw.githubusercontent.com/'
const sources: Record<string, { title: string, urls: string[] }> = {
  bfcl: { title: 'BFCL V4 Multiple', urls: [bfcl.raw] },
  callmix: { title: 'BFCL V4 混合留出题', urls: Object.values(callmix).map(group=>group.questions.raw) },
  coding: { title: 'CRUXEval-O', urls: [raw + `facebookresearch/cruxeval/${coding}/data/cruxeval.jsonl`] },
  dbbench: { title: 'AgentBench DBBench', urls: [dbbench] },
  dbhard: { title: 'AgentBench DBBench 留出题', urls: [dbbench] },
  dbtransfer: { title: 'AgentBench DBBench 第二批留出题（含本地复算项）', urls: [dbbench] },
  fntransfer: { title: 'BFCL V4 第二批留出题', urls: Object.values(callmix).map(group=>group.questions.raw) },
  retailtransfer: { title: 'τ²-bench Retail 第二批留出题', urls: ['tasks.json', 'db.json'].map(file =>
    raw + `sierra-research/tau2-bench/${retail}/data/tau2/domains/retail/${file}`) },
  ifeval: { title: 'IFEval', urls: [
    raw + `google-research/google-research/${ifeval}/instruction_following_eval/data/input_data.jsonl`,
  ] },
  planning: { title: 'BIG-bench', urls: planning.map(file => file.raw) },
  plantransfer: { title: 'BIG-bench 规划推理留出题', urls: planning.filter(file => file.size === 7).map(file => file.raw) },
  codetransfer: { title: 'CRUXEval-O 代码阅读留出题', urls: [raw + `facebookresearch/cruxeval/${coding}/data/cruxeval.jsonl`] },
  tabletransfer: { title: 'TableEval 表格留出题', urls: [raw + `wenge-research/TableEval/${tables}/data/TableEval-test.jsonl`] },
  retail: { title: 'τ²-bench Retail', urls: ['tasks.json', 'db.json'].map(file =>
    raw + `sierra-research/tau2-bench/${retail}/data/tau2/domains/retail/${file}`) },
  tables: { title: 'TableEval', urls: [raw + `wenge-research/TableEval/${tables}/data/TableEval-test.jsonl`] },
  toolqa: { title: 'ToolQA / SciREX', urls: [toolqa.raw, corpus.raw] },
  workflows: { title: 'Apple ToolSandbox 多步任务（本地适配）',
    urls: [workflowFiles.tasks, workflowFiles.base].map(file =>
      raw + `apple-aiml-research/ToolSandbox/${workflows}/${file.path}`) },
  strictflow: { title: 'Apple ToolSandbox 多步任务（本地严格变体，单独计分）',
    urls: [workflowFiles.tasks, workflowFiles.base].map(file =>
      raw + `apple-aiml-research/ToolSandbox/${workflows}/${file.path}`) },
}

const notes = [
  '本机盲答采用固定小样本和本地评分规则，属于非官方成绩，不能推算完整题库表现或用于榜单比较。',
  '首轮和复测由调用者指定。每次启动运行器都会重新编号，复测按次单列，可能重复同一题，不回填首轮。',
  '完成数包含已答错题。通过率按通过数除以总题数计算，未完成计零分。合计按题数加权。',
  '工具请求数来自逐题操作记录，包含被拦截及未结束的请求。成功调用只计状态为 succeeded 的记录。工具模拟在本地执行，未访问真实业务系统。',
  '数据源链接按项目适配器固定的版本列出。运行记录未保存数据版本，汇总时不联网、不重新判分。',
]

const discoveryNotes = [
  'direct 直接提供工具，首轮成绩为主分。discover 按需检索工具，单独汇总，两个模式的得分均不混计。',
  'discover 完整轨迹保留目录和业务操作。仅评业务时，对业务调用和最终答复应用原评分规则，目录异常或缺少业务回执计零分。',
  '报告按原始记录核对操作编号、工具引用与回执。目录查询和加载定义均计入目录请求，不产生业务回执。',
]

class ReportError extends Error {}

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ReportError(message)
}

const usage = '用法 node scripts/evals/report.ts [--discover] --first <运行目录名...> [--retest <运行目录名...>]'

function selection(input: string[]) {
  const args = input.filter(arg => arg !== '--discover')
  requireValid(input.length - args.length <= 1, usage)
  const split = args.indexOf('--retest')
  const first = args.slice(1, split < 0 ? undefined : split)
  const retest = split < 0 ? [] : args.slice(split + 1)
  requireValid(args[0] === '--first' && first.length && (split < 0 || retest.length), usage)
  const all = [...first, ...retest]
  for (const name of all) {
    requireValid(/^[a-z]+-[a-zA-Z0-9]{6}$/u.test(name) && Object.hasOwn(sources, name.split('-')[0]), usage)
  }
  requireValid(new Set(all.map(name => name.toLowerCase())).size === all.length, '运行目录重复')
  return { first, retest, discoverOnly: args.length !== input.length }
}

function checkedDirectory(path: string) {
  requireValid(lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && realpathSync.native(path) === path,
    '评测目录缺失或包含链接')
  return path
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readRecord(path: string, location: string) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  requireValid(file?.isFile() && file.nlink === 1 && realpathSync.native(path) === path, location + ' 缺失或包含链接')
  let value: unknown
  try { value = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, '')) }
  catch { throw new ReportError(location + ' 无法读取 JSON') }
  requireValid(record(value), location + ' 格式错误')
  return value
}

// Neither free-form grader messages nor arbitrary case IDs are safe to publish.
const reasons = new Map([
  ['wrong_function', '选错函数'], ['call_count', '调用次数不符'], ['missing_receipt', '缺少成功回执'],
  ['invalid_catalog_call', '工具目录查询或加载失败，或返回了无效定义'],
  ['调用、回执、读取结果或设备状态不符', '调用、回执、读取结果或设备状态不符'],
  ['unexpected_argument', '存在多余参数'], ['missing_argument', '缺少参数'], ['wrong_argument', '参数值不符'],
  ['invalid_answer_format', '作答格式不符'], ['answer_mismatch', '最终结果不符'],
  ['missing_matching_query', '缺少匹配的完整查询'], ['missing_search', '缺少检索记录'],
  ['missing_evidence', '读取的证据不足'], ['wrong_method', '选错方法'],
  ['此题要求独立推断，禁止调用工具', '调用了禁用工具'],
  ['答案须为单个 JSON 字符串、整数或整数数组', '作答格式不符'],
  ['模拟订单变更缺失、多余或参数不符', '订单变更或参数不符'],
  ...['返回值或类型不符', '未成功读取本题表格', '数值或作答格式不符', '回答为空', '评测初始化失败',
    '评测运行失败', '离线评分失败', '评测清理失败', '未收到最终答复'].map(text => [text, text] as const),
])

function describe(reason: string, incomplete: boolean) {
  if (reasons.has(reason)) return reasons.get(reason)!
  if (reason.startsWith('未通过 ')) return '指令约束未满足'
  if (/^第 \d+ 轮任务已停止/u.test(reason)) return '任务已停止'
  if (/^第 \d+ 轮等待有效答复超时/u.test(reason)) return '答复超时或已取消'
  if (/^第 \d+ 轮/u.test(reason)) return '未能读取有效答复'
  if (reason.startsWith('Harness ')) return '运行器未正常结束'
  return incomplete ? '未完成，详见本地记录' : '评分未通过，详见本地记录'
}

const publicId = /^(?:(?:multiple_|sample_|dbbench-dev-|ifeval-|hard-scirex-)?\d{1,5}|(?:task-|dbhard-|dbtransfer-|fntransfer-|tabletransfer-|plantransfer-|codetransfer-)\d{2})$/u
const planningId = /^(?:logical_deduction|tracking_shuffled_objects)\/(?:three|five|seven)_objects\/task\.json#examples\[\d{1,5}\]$/u
const statuses = new Set(['succeeded', 'approval', 'blocked', 'failed', 'unknown', 'cancelled', 'pending', 'unsettled'])
const operationPattern = /^[a-f0-9]{64}$/u

interface Counts {
  total: number
  passed: number
  incomplete: number
  calls: number
  succeededCalls: number
}

function totals(rows: Counts[]) {
  const sum = (key: keyof Counts) => rows.reduce((n, row) => n + row[key], 0)
  const total = sum('total'), incomplete = sum('incomplete'), passed = sum('passed')
  return { total, completed: total - incomplete, incomplete, passed, score: total ? passed / total : null,
    calls: sum('calls'), succeededCalls: sum('succeededCalls') }
}

interface DiscoveryCounts {
  catalogCalls: number
  succeededCatalogCalls: number
  businessCalls: number
  succeededBusinessCalls: number
  businessPassed: number
}

function discoveryTotals(rows: (Counts & DiscoveryCounts)[]) {
  const counts = totals(rows)
  const sum = (key: keyof DiscoveryCounts) => rows.reduce((n, row) => n + row[key], 0)
  const businessPassed = sum('businessPassed')
  return { ...counts, catalogCalls: sum('catalogCalls'), succeededCatalogCalls: sum('succeededCatalogCalls'),
    businessCalls: sum('businessCalls'), succeededBusinessCalls: sum('succeededBusinessCalls'),
    businessPassed, businessScore: counts.total ? businessPassed / counts.total : null }
}

const splitFields = ['catalogCalls', 'succeededCatalogCalls', 'businessCalls', 'succeededBusinessCalls'] as const
function directOnly(row: Record<string, unknown>) {
  return [...splitFields, 'businessPassed', 'businessScore', 'businessReason'].every(key => !(key in row))
}

function checkTrace(trace: unknown[], mode: DeliveryMode | undefined, operations: Set<string>, error: string) {
  let succeededCalls = 0, catalogCalls = 0, succeededCatalogCalls = 0
  let invalidCatalog = false
  const loaded = new Set<string>()
  for (const call of trace) {
    requireValid(record(call) && typeof call.status === 'string' && statuses.has(call.status), error)
    const succeeded = call.status === 'succeeded'
    if (succeeded) succeededCalls++
    if (mode !== 'discover') {
      requireValid(call.kind === undefined && call.ref === undefined && call.operationId === undefined, error)
      // Historic snapshots only guarantee a status. Direct runs do not persist operation IDs.
      if (mode === 'direct') {
        if (call.name === 'find_tool') requireValid(call.receipt === undefined, error)
        else if (succeeded || call.receipt !== undefined) {
          requireValid(typeof call.receipt === 'string' && operationPattern.test(call.receipt) &&
            !operations.has(call.receipt), error)
          operations.add(call.receipt)
        }
      }
      continue
    }
    const { operationId, name, args, ref, status, output, receipt } = call
    requireValid(typeof operationId === 'string' && operationPattern.test(operationId) && !operations.has(operationId) &&
      typeof name === 'string' && name.trim() && name.length <= 1024 && record(args) && typeof ref === 'string', error)
    operations.add(operationId)
    if (call.kind === 'catalog') {
      requireValid(ref === catalogRef && name === 'find_tool' && receipt === undefined, error)
      catalogCalls++
      if (succeeded) {
        succeededCatalogCalls++
        if (args.ref === catalogRef) {
          // The host can load its own definition. The grader rejects that as a business selection.
          requireValid(Object.keys(args).length === 1 && record(output) && output.name === name &&
            output.ref === catalogRef && output.service === 'local.tools' && record(output.inputSchema), error)
          invalidCatalog = true
        } else {
          requireValid(validLookup({ name, args, ref, status, output, receipt }), error)
          if (typeof args.ref === 'string') loaded.add(args.ref)
        }
      } else invalidCatalog = true
    } else {
      // A search result alone never exposes a callable definition to the model.
      requireValid(call.kind === 'business' && name !== 'find_tool' && ref === businessRef(name) && loaded.has(ref) &&
        (receipt === operationId || (!succeeded && receipt === undefined)), error)
    }
  }
  return { calls: trace.length, succeededCalls, catalogCalls, succeededCatalogCalls, invalidCatalog,
    businessCalls: trace.length - catalogCalls, succeededBusinessCalls: succeededCalls - succeededCatalogCalls }
}

function readRun(base: string, name: string) {
  const suite = name.split('-')[0]
  const root = checkedDirectory(join(base, name))
  const results = checkedDirectory(join(root, 'results'))
  const summary = readRecord(join(root, 'summary.json'), name + '/summary.json')
  const invalid = name + ' 汇总与逐题记录不符'
  const mode = summary.deliveryMode
  const discover = mode === 'discover'
  requireValid(discover || ((mode === 'direct' || mode === undefined) && directOnly(summary)), invalid)
  requireValid(summary.suite === suite && summary.attempt === 1 && Array.isArray(summary.cases) &&
    summary.cases.length > 0 && summary.cases.length === summary.total &&
    readdirSync(results).filter(file => file.endsWith('.json')).length === summary.total, invalid)
  const ids = new Set<string>()
  const operations = new Set<string>()
  const rows = summary.cases.map((row: unknown, i) => {
    const number = i + 1
    const file = String(number).padStart(4, '0') + '.json'
    const location = `artifacts/evals/${name}/results/${file}`
    const result = readRecord(join(results, file), location)
    const error = invalid + '，请核对 ' + location
    requireValid(record(row) && row.number === number && typeof row.id === 'string' && row.id && !ids.has(row.id) &&
      typeof row.passed === 'boolean' && typeof row.incomplete === 'boolean' && !(row.incomplete && row.passed) &&
      row.score === Number(row.passed) && typeof row.reason === 'string' && typeof row.turns === 'number' &&
      Number.isSafeInteger(row.turns) && row.turns >= 0 &&
      result.suite === suite && result.deliveryMode === mode && result.id === row.id &&
      result.attempt === 1 && result.number === number &&
      result.turns === row.turns && result.incomplete === row.incomplete && record(result.score) &&
      result.score.passed === row.passed && result.score.reason === row.reason && Array.isArray(result.trace), error)
    ids.add(row.id)
    const trace = checkTrace(result.trace, mode, operations, error)
    const { calls, succeededCalls, businessCalls, succeededBusinessCalls, catalogCalls } = trace
    // Early snapshots omit succeededCalls in both summary and case rows.
    requireValid(row.calls === calls && (row.succeededCalls === succeededCalls ||
      (mode === undefined && row.succeededCalls === undefined)), error)
    const publishId = publicId.test(row.id) || planningId.test(row.id) ||
      ((suite === 'workflows'||suite === 'strictflow') && workflowIds.some(id => id === row.id))
    const id = publishId ? row.id : undefined
    const entry = { number, ...(id && { id }), location, incomplete: row.incomplete }
    const failures = row.passed ? [] : [{ ...entry, reason: describe(row.reason, row.incomplete), calls, succeededCalls }]
    const businessFailures: typeof failures = []
    if (discover) {
      requireValid(splitFields.every(key => trace[key] === row[key]) && record(result.businessScore) &&
        typeof row.businessPassed === 'boolean' && row.businessScore === Number(row.businessPassed) &&
        typeof row.businessReason === 'string' && result.businessScore.passed === row.businessPassed &&
        result.businessScore.reason === row.businessReason &&
        (catalogCalls > 0 || (row.businessPassed === row.passed && row.businessReason === row.reason)) &&
        (!row.businessPassed || (!row.incomplete && businessCalls === succeededBusinessCalls)) &&
        (!trace.invalidCatalog || (!row.businessPassed && !row.passed)), error)
      if (!row.businessPassed) businessFailures.push({ ...entry, reason: describe(row.businessReason, row.incomplete),
        calls: businessCalls, succeededCalls: succeededBusinessCalls })
    } else requireValid(directOnly(row) && directOnly(result), error)
    return { total: 1, passed: Number(row.passed), incomplete: Number(row.incomplete), ...trace, failures,
      businessPassed: Number(row.businessPassed === true), businessFailures }
  })
  const counts = totals(rows)
  requireValid(summary.passed === counts.passed && summary.incomplete === counts.incomplete &&
    summary.score === counts.score && summary.calls === counts.calls &&
    (summary.succeededCalls === counts.succeededCalls ||
      (mode === undefined && summary.succeededCalls === undefined)), invalid)
  const run = { suite, directory: name, failures: rows.flatMap(row => row.failures) }
  if (!discover) return { ...run, deliveryMode: 'direct' as const, ...counts }
  const additional = discoveryTotals(rows)
  requireValid(splitFields.every(key => summary[key] === additional[key]) &&
    summary.businessPassed === additional.businessPassed && summary.businessScore === additional.businessScore, invalid)
  return { ...run, deliveryMode: 'discover' as const, ...additional, businessFailures: rows.flatMap(row => row.businessFailures) }
}

function aggregate(base: string, names: string[], first: boolean, discoverOnly: boolean) {
  const selected = names.map(name => readRun(base, name))
  const runs = selected.filter(run => run.deliveryMode === 'direct')
  const discovered = selected.filter(run => run.deliveryMode === 'discover')
  requireValid(!discoverOnly || !runs.length, '--discover 只能指定按需检索工具的运行目录')
  if (first) requireValid(new Set(selected.map(run => run.deliveryMode + '/' + run.suite)).size === selected.length,
    '同一题库同一模式只能指定一次首轮')
  return { direct: { runs, totals: totals(runs) }, discover: { runs: discovered, totals: discoveryTotals(discovered) } }
}

type Groups = ReturnType<typeof aggregate>

function section(title: string, group: Groups['direct'] | Groups['discover']) {
  const lines = ['## ' + title, '']
  if (!group.runs.length) return [...lines, '未指定运行目录。', '']
  const metrics = (row: typeof group.totals) => [row.total, row.completed, row.incomplete, row.passed,
    (100 * row.score!).toFixed(2) + '%', row.calls, row.succeededCalls].join(' | ')
  lines.push('| 运行目录 | 总题数 | 已完成 | 未完成 | 通过 | 通过率 | 工具请求 | 成功调用 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...group.runs.map(run => `| \`${run.directory}\` | ${metrics(run)} |`),
    `| **合计** | ${metrics(group.totals)} |`, '')
  return [...lines, ...failureSection(title, group.runs.flatMap(run => run.failures))]
}

function failureSection(title: string, failures: ReturnType<typeof readRun>['failures']) {
  const lines: string[] = []
  if (failures.length) {
    lines.push('### ' + title + '未通过及未完成题目', '',
      '| 题号 | 原始 ID | 状态 | 原因 | 成功调用 / 请求 | 本地记录 |', '| ---: | --- | --- | --- | ---: | --- |',
      ...failures.map(row => '| ' + [row.number, row.id ? '`' + row.id + '`' : '—', row.incomplete ? '未完成' : '未通过',
        row.reason, `${row.succeededCalls} / ${row.calls}`, '`' + row.location + '`'].join(' | ') + ' |'), '')
  }
  return lines
}

function discoverySection(title: string, group: Groups['discover']) {
  const lines = section(title + '（discover，完整轨迹）', group)
  if (!group.runs.length) return lines
  const businessTitle = title + '（discover，仅评业务轨迹）'
  const metrics = (row: typeof group.totals) => [row.total, row.businessPassed,
    (100 * row.businessScore!).toFixed(2) + '%', `${row.succeededCatalogCalls} / ${row.catalogCalls}`,
    `${row.succeededBusinessCalls} / ${row.businessCalls}`].join(' | ')
  lines.push('## ' + businessTitle, '',
    '| 运行目录 | 总题数 | 业务通过 | 业务通过率 | 目录成功 / 请求 | 业务成功 / 请求 |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...group.runs.map(run => `| \`${run.directory}\` | ${metrics(run)} |`),
    `| **合计** | ${metrics(group.totals)} |`, '',
    ...failureSection(businessTitle, group.runs.flatMap(run => run.businessFailures)))
  return lines
}

export function writeReport(args: string[], workspace = resolve(import.meta.dirname, '../..')) {
  const selected = selection(args)
  const artifacts = checkedDirectory(join(realpathSync.native(workspace), 'artifacts'))
  const base = checkedDirectory(join(artifacts, 'evals'))
  const { direct: first, discover: firstDiscovery } = aggregate(base, selected.first, true, selected.discoverOnly)
  const { direct: retest, discover: retestDiscovery } = aggregate(base, selected.retest, false, selected.discoverOnly)
  const hasDiscovery = firstDiscovery.runs.length > 0 || retestDiscovery.runs.length > 0
  const suites = new Set([...selected.first, ...selected.retest].map(name => name.split('-')[0]))
  const data = Object.fromEntries([...suites].map(suite => [suite, sources[suite]]))
  const report = { notes: hasDiscovery ? [...notes, ...discoveryNotes] : notes, first, retest,
    ...(hasDiscovery && { discover: { first: firstDiscovery, retest: retestDiscovery } }), sources: data }
  const directLabel = hasDiscovery ? '（direct，直接提供工具）' : ''
  const markdown = ['# 本机盲答评测汇总', '',
    ...section('首轮' + directLabel, first), ...section('复测' + directLabel, retest),
    ...(hasDiscovery ? [...discoverySection('首轮', firstDiscovery), ...discoverySection('复测', retestDiscovery)] : []),
    '## 统计说明', '', ...report.notes.map(note => '- ' + note), '', '## 固定版本数据源', '',
    ...Object.entries(data).flatMap(([suite, source]) => [
      `### ${source.title}（${suite}）`, '', ...source.urls.map(url => `- <${url}>`), '',
    ])].join('\n')
  const out = join(artifacts, 'eval-reports')
  mkdirSync(out, { recursive: true, mode: 0o700 })
  const folder = mkdtempSync(join(checkedDirectory(out), 'report-'))
  const options = { encoding: 'utf8', flag: 'wx', mode: 0o600 } as const
  writeFileSync(join(folder, 'report.json'), JSON.stringify(report, null, 2) + '\n', options)
  writeFileSync(join(folder, 'report.md'), markdown, options)
  return { directory: folder, report }
}

if (import.meta.main) {
  try {
    const result = writeReport(process.argv.slice(2))
    console.log(join('artifacts', 'eval-reports', basename(result.directory)))
  } catch (error) {
    console.error(error instanceof ReportError ? error.message : '无法读写评测文件')
    process.exitCode = 1
  }
}
