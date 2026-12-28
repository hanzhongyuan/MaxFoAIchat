import type { loadTrials } from './cases.ts'
import type { aggregate } from './metrics.ts'

type Suite = ReturnType<typeof aggregate>
type Summary = { selection: ReturnType<typeof loadTrials>['selection'],
  lookupChecks: number, native: Suite, pressure: Suite, node: string, icu: string | undefined }
const pct = (n: number) => (100 * n).toFixed(1) + '%'
const names: Record<string, string> = {
  snapshot: '全量快照', default: '默认混合', bm25: '纯 BM25', split: '英文细分',
  focused: '细分并去查询停用词', matched: '再要求词面命中',
}
function table(results: Suite) {
  const header = ['| 策略 | 上限 | 至少一条 | 全部证据齐全 | 证据轮次 | 宏召回 | 平均条数 | 平均字符 | P95 字符 | 字符占快照 |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|']
  return [...header, ...Object.entries(results.all).map(([key, m]) => {
    const [method, cap] = key.split('@')
    return '| ' + [names[method], cap === 'all' ? '全部命中' : cap ?? '全部历史', m.any,
      m.complete + '/' + m.n, m.hits + '/' + m.gold, pct(m.macroRecall), m.meanTurns.toFixed(2),
      Math.round(m.meanChars), m.p95Chars, pct(m.charsShare)].join(' | ') + ' |'
  })].join('\n')
}
export function markdown(report: Summary) {
  const { selection: s, native, pressure } = report
  const subgroups = ['all', 'long', 'short', 'encoded', 'fallback', 'multi-session', 'temporal-reasoning',
    'knowledge-update', 'single-session-assistant', 'single-session-user', 'single-session-preference']
  const rows = subgroups.map(group => {
    const cells = [native, pressure].flatMap(suite => ['default@10', 'default@20', 'bm25@10', 'bm25@20']
      .map(key => suite[group][key].complete))
    return '| ' + [group, native[group].snapshot.n, ...cells].join(' | ') + ' |'
  })
  const h10 = pressure.all['default@10']
  const h20 = pressure.all['default@20']
  const b10 = pressure.all['bm25@10']
  return [
    '# Harness 英文历史检索压力测试',
    '在同一组 ' + s.selected + ' 道题的扩展历史中，默认混合检索从 10 条增至 20 条，证据齐全的题数由 ' +
      h10.complete + ' 增至 ' + h20.complete + '，平均正文字符数变为原来的 ' +
      (h20.meanChars / h10.meanChars).toFixed(2) + ' 倍。纯 BM25 取 10 条时有 ' + b10.complete +
      ' 题齐全。逐题与默认 10 条对照，纯 BM25 有 ' + b10.gainedComplete + ' 题补全，' + b10.lostComplete + ' 题退步。',
    '这次只统计标注证据的检索覆盖。没有运行回答模型、上下文裁剪或生成评分。合成干扰会话可能与题意重叠，' +
      '本次只认原题标注。数据来自分层抽样的英文 Oracle 历史，无法据此推断完整榜单、中文任务或其他编码器的表现。',
    '## 原始 Oracle 历史', table(native),
    '## 补入其他会话后的历史', table(pressure),
    '## 各组证据齐全题数',
    ['| 分组 | 题数 | 原混合 10 | 原混合 20 | 原 BM25 10 | 原 BM25 20 | 扩展混合 10 | 扩展混合 20 | 扩展 BM25 10 | 扩展 BM25 20 |',
      '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|', ...rows].join('\n'),
    '## 抽样和复核',
    '从本地 LongMemEval Oracle 的 ' + s.total + ' 条记录依次排除 ' + s.abstentions +
      ' 条拒答、' + s.keywordOrContact + ' 条命中敏感关键词或联系方式规则的记录、' + s.futureHistory +
      ' 条历史晚于提问的记录。余 ' + s.eligible + ' 条，六类各抽 ' + s.perType +
      ' 条。每类按固定种子与问题编号的 SHA-256 排序，先保留最多 ' + s.reserveLong +
      ' 道长题，再按哈希顺序补足。共 ' + s.long + ' 道长题，门槛为 ' + s.longWords + ' 个英文词。各分组存在交叠。',
    '原历史按日期排序，每轮一条记忆。' + report.lookupChecks +
      ' 次内存 SQLite 核对覆盖默认 10 条、20 条及全部匹配，均与生产 MemoryManager.lookup 的排序、是否还有结果及向量回退状态一致。' +
      '扩展历史仅调用生产 rankHybrid。干扰会话按哈希从未入样的其他记录中选取，排除同编号、重复会话及提问后的历史。' +
      s.withFullExtra + ' 题补足 ' + s.otherSessions + ' 个会话，其余只用可用会话。保留原历史编号以固定同分排序。',
    '参考答案在解析时丢弃。has_answer 只用于离线计分。内置词表可编码的题列为 encoded，其余 fallback 题退回 BM25。' +
      '英文细分只调整词法输入中的驼峰、英文缩写及连接符，去停用词只改词法查询，再筛选保留 BM25 分数大于零的命中。向量输入始终使用原题和原记忆。',
    '宏召回是逐题证据轮次召回率的均值。全部命中可能跳过零分记录，全量快照直接包含每条历史，作为开销和覆盖上界。' +
      '字符按带日期、角色的记忆正文 UTF-16 长度累计，不计检索用主题、系统提示和消息包装。P95 使用向上取整的最近秩。字符占比为全样本累计值之比，不能换算成模型调用费用。',
    '复现时在仓库根目录运行 node scripts/scenarios/retrieval-pressure/run.ts，使用现有本地数据缓存和内置词表。' +
      '本轮为 Node ' + report.node + '、ICU ' + report.icu + '。样本编号摘要为 ' + s.sampleSha256 +
      '。数据和代码摘要、各组全部统计见 [summary.json](summary.json)。',
  ].join('\n\n') + '\n'
}
