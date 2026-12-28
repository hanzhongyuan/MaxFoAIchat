import { join, resolve } from 'node:path'
import { parallel } from '../bench/metrics.ts'
import { runEvaluation } from './engine.ts'
import { checkSuite, createQueue } from './queue.ts'
import type { CaseLoader, EvalOptions } from './types.ts'

interface Options extends EvalOptions {
  suite: string
  limit?: number
}

export function options(args: string[]): Options {
  const opts: Options = { suite: checkSuite(args[0]) }
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--discover' && !opts.deliveryMode) opts.deliveryMode = 'discover'
    else if (args[i] === '--limit' && !opts.limit && /^[1-9]\d*$/u.test(args[i + 1]) &&
      Number.isSafeInteger(Number(args[i + 1]))) opts.limit = Number(args[++i])
    else throw new Error('用法 node scripts/evals/run.ts <suite> [--limit N] [--discover]')
  }
  return opts
}

function cell(value: string) {
  return value.replaceAll('|', '\\|').replace(/[\r\n]+/gu, ' ')
}

export async function runSuite({ suite, limit, deliveryMode = 'direct' }: Options, load: CaseLoader,
  workspace = resolve(import.meta.dirname, '../..'), stop?: AbortSignal) {
  const queue = createQueue(suite, workspace)
  const scenarios = await load()
  const selected = scenarios.slice(0, limit)
  for (const scenario of scenarios.slice(selected.length)) scenario.close?.()
  if (!selected.length) throw new Error('题库为空')
  console.log(queue.directory)
  const discover = deliveryMode === 'discover'
  const label = discover ? '按需检索' : '直接提供'
  console.log(label + '工具，本次盲答共', selected.length, '题。请将答复写入 answers/ 下的同名 JSON 文件。')
  const cases = await parallel(selected.length, 10, async index => {
    const number = index + 1
    const scenario = selected[index]
    let problem = ''
    let answered = false
    const result = await runEvaluation(suite, scenario, async (packet, signal) => {
      if (problem) throw new Error(problem)
      const active = stop ? AbortSignal.any([stop, signal]) : signal
      try {
        const reply = await queue.ask(number, packet, active)
        answered = 'answer' in reply
        return reply
      } catch (error) {
        const reason = stop?.aborted ? '任务已停止' : signal.aborted ? '等待有效答复超时或已取消'
          : error instanceof Error ? error.message : '答复读取失败'
        problem = '第 ' + packet.turn + ' 轮' + reason
        throw error
      }
    }, { deliveryMode })
    const incomplete = !!problem || !answered || !result.answer.trim()
    if (incomplete) {
      result.score = { passed: false, reason: problem || result.score.reason || '未收到最终答复' }
      if (discover) result.businessScore = result.score
    }
    queue.save(number, { attempt: 1, number, incomplete, deliveryMode, ...result })
    const { id, turns, trace, score: { passed, reason } } = result
    const succeededCalls = trace.filter(call => call.status === 'succeeded').length
    const catalog = trace.filter(call => call.kind === 'catalog')
    const succeededCatalogCalls = catalog.filter(call => call.status === 'succeeded').length
    return {
      number, id, turns, calls: trace.length, succeededCalls, passed, score: Number(passed), incomplete, reason,
      ...(result.businessScore && {
        catalogCalls: catalog.length, succeededCatalogCalls,
        businessCalls: trace.length - catalog.length, succeededBusinessCalls: succeededCalls - succeededCatalogCalls,
        businessPassed: result.businessScore.passed, businessScore: Number(result.businessScore.passed),
        businessReason: result.businessScore.reason,
      }),
    }
  })
  const total = cases.length
  const passed = cases.filter(row => row.passed).length
  const incomplete = cases.filter(row => row.incomplete).length
  const calls = cases.reduce((sum, row) => sum + row.calls, 0)
  const succeededCalls = cases.reduce((sum, row) => sum + row.succeededCalls, 0)
  const catalogCalls = cases.reduce((sum, row) => sum + (row.catalogCalls ?? 0), 0)
  const succeededCatalogCalls = cases.reduce((sum, row) => sum + (row.succeededCatalogCalls ?? 0), 0)
  const businessPassed = cases.filter(row => row.businessPassed).length
  const summary = {
    suite, attempt: 1, deliveryMode, total, passed, incomplete, score: passed / total, calls, succeededCalls, cases,
    ...(discover && {
      catalogCalls, succeededCatalogCalls, businessCalls: calls - catalogCalls,
      succeededBusinessCalls: succeededCalls - succeededCatalogCalls, businessPassed, businessScore: businessPassed / total,
    }),
  }
  queue.summarize(summary, [
    '# ' + suite + ' 首轮盲答（' + label + '工具）',
    '',
    `完整轨迹得分 ${passed}/${total}。未完成 ${incomplete} 题，按 0 分计入总题数。每题可多轮调用工具，只计本次运行的首次评测。`,
    `系统记录了 ${calls} 次工具调用请求，其中成功 ${succeededCalls} 次。请求数包含被拦截和未完成的调用。`,
    ...(discover ? [
      `按需检索的业务得分为 ${businessPassed}/${total}。目录调用成功 ${succeededCatalogCalls}/${catalogCalls} 次，业务调用成功 ${summary.succeededBusinessCalls}/${summary.businessCalls} 次。`,
      '业务得分单列，仅对业务调用和最终答复应用原题评分规则。目录异常或缺少业务回执计零分。两项得分均为本地评测结果。',
    ] : []),
    '',
    '| 题号 | 原始 ID | 模型轮次 | 工具请求数 | 成功调用数 | 得分 | 状态 | 原因 |',
    '| --- | --- | ---: | ---: | ---: | ---: | --- | --- |',
    ...cases.map(row => '| ' + [row.number, cell(row.id), row.turns, row.calls, row.succeededCalls, row.score,
      row.incomplete ? '未完成' : row.passed ? '通过' : '未通过', cell(row.reason)].join(' | ') + ' |'),
    ...(discover ? [
      '', '## 按需检索业务评分', '',
      '| 题号 | 目录成功 / 请求 | 业务成功 / 请求 | 业务得分 | 原因 |',
      '| --- | ---: | ---: | ---: | --- |',
      ...cases.map(row => '| ' + [row.number, `${row.succeededCatalogCalls} / ${row.catalogCalls}`,
        `${row.succeededBusinessCalls} / ${row.businessCalls}`, row.businessScore, cell(row.businessReason!)].join(' | ') + ' |'),
    ] : []),
    '',
  ].join('\n'))
  console.log(`完整轨迹得分 ${passed}/${total}，` + (discover ? `业务得分 ${businessPassed}/${total}，` : '') +
    `未完成 ${incomplete} 题。详见`, join(queue.directory, 'summary.md'))
  return summary
}

if (import.meta.main) {
  try {
    const opts = options(process.argv.slice(2))
    const { cases } = await import('./' + opts.suite + '/index.ts')
    const controller = new AbortController()
    process.once('SIGINT', () => controller.abort())
    const summary = await runSuite(opts, cases, undefined, controller.signal)
    if (summary.incomplete) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : '评测运行失败')
    process.exitCode = 1
  }
}
