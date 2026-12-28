import { evidenceRanks, type aggregate } from './metrics.ts'
import type { Limit, Policy, Result } from './ranking.ts'
import type { verifiedCases } from './cases.ts'

type Summary = ReturnType<typeof aggregate>
type Row = Summary['all'][number]
const pct = (n: number) => (n * 100).toFixed(1) + '%'
const number = (n: number) => n.toFixed(2)
const ids = (cases: string[]) => cases.join('、') || '无'
const names: Record<Policy, string> = {
  current: '实际默认', bm25: 'BM25', k60: 'k=60', k1: 'k=1', k5: 'k=5',
  k1cos: 'k=1 加权', k5cos: 'k=5 加权',
}
const row = (...cells: (string | number)[]) => '| ' + cells.join(' | ') + ' |'
const get = (rows: Row[], method: Policy, cut: Limit) => rows.find(r => r.method === method && r.cut === cut)!
const ranks = (t: Result, method: Policy) => evidenceRanks(t, method).map(r => r ?? '无').join('、')

export function markdown(items: Result[], s: Summary, lock: ReturnType<typeof verifiedCases>['lock']) {
  const standard = get(s.all, 'current', 10)
  const broad = get(s.all, 'current', 20)
  const lexical = get(s.all, 'bm25', 10)
  const lines = [
    '# 中文工作群检索保留集',
    '',
    '默认前 10 条找齐 ' + standard.complete + '/' + standard.count + ' 题，覆盖 ' + standard.hits +
      '/' + standard.gold + ' 条证据，平均 ' + number(standard.meanChars) + ' 字。纯 BM25 找齐 ' +
      lexical.complete + ' 题，平均 ' + number(lexical.meanChars) + ' 字。默认扩大到前 20 条后找齐 ' +
      broad.complete + ' 题，平均 ' + number(broad.meanChars) + ' 字。',
    '',
    '每题有 15 条专属干扰，另混入同类其他话题的 15 条背景消息。错误项目、旧时点、相反要求和重复提问常比答案更贴近原问。样本刻意集中于难例，不能据此估计真实用户的答题正确率。每类仅 4 题，单题差异不足以证明某个融合参数更优。',
    '',
    '## 前 10 条的对照',
    '',
    '主指标是同一问题的全部必要证据都出现。至少命中计入只取到部分证据的题。微平均按每条证据等权，宏平均先计算各题召回率再平均。增减以固定 k=60 为基准，只计完整命中的题号。',
    '',
    row('方案', '完整题', '至少命中', '证据', '微平均', '宏平均', '平均条数', '平均字数', '字数 P95', '新增', '丢失'),
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|',
    ...s.all.filter(r => r.cut === 10).map(r => row(names[r.method], r.complete, r.any,
      r.hits + '/' + r.gold, pct(r.microRecall), pct(r.macroRecall), number(r.meanTurns), number(r.meanChars),
      r.p95Chars, ids(r.gainedFromK60), ids(r.lostFromK60))),
    '',
    '## 候选长度与完整召回',
    '',
    '单元格依次为完整题数、平均候选字数。全部命中只包括检索实际返回的消息。完整输入平均每题 ' +
      number(s.snapshot.meanTurns) + ' 条、' + number(s.snapshot.meanChars) +
      ' 字。字数按原消息 Unicode 码点计算，含标点与空格，未计内部字段和提示词。',
    '',
    row('方案', '前 1', '前 3', '前 5', '前 10', '前 20', '全部命中'),
    '|---|---:|---:|---:|---:|---:|---:|',
    ...s.all.filter(r => r.cut === 10).map(r => row(names[r.method],
      ...s.all.filter(x => x.method === r.method).map(x => x.complete + ' 题 / ' + number(x.meanChars) + ' 字'))),
    '',
    '## 各类问题',
    '',
    row('类别', '默认前 3 完整题', '默认前 10 完整题', '默认前 10 证据', 'BM25 前 10 完整题', '默认前 20 完整题', '默认前 10 平均字数'),
    '|---|---:|---:|---:|---:|---:|---:|',
    ...Object.entries(s.byCategory).map(([category, rows]) => {
      const r = get(rows, 'current', 10)
      return row(category, get(rows, 'current', 3).complete, r.complete,
        r.hits + '/' + r.gold, get(rows, 'bm25', 10).complete,
        get(rows, 'current', 20).complete, number(r.meanChars))
    }),
    '',
    '## 证据在两条检索路径中的位置',
    '',
    '内置词表无法为 ' + s.fallback.length + ' 个问题生成向量，题号为 ' + ids(s.fallback) +
      '。全部必要证据中，仅关键词命中 ' + s.goldChannel.lexicalOnly + ' 条，仅向量命中 ' +
      s.goldChannel.vectorOnly + ' 条，两者同时命中 ' + s.goldChannel.both + ' 条，两者都未命中 ' +
      s.goldChannel.neither + ' 条。调整融合权重无法找回两个通道都未命中的证据。',
    '',
    '名次从 1 开始。“无”表示返回所有命中仍缺失。多条证据按消息哈希顺序列出，两个名次列一一对应。首条展示默认返回的原消息，用于复核相反结论、近名项目和追问造成的干扰。',
    '',
    row('题号', '提问', '参考答案', '默认名次', 'BM25 名次', '默认第一条'),
    '|---|---|---|---|---|---|',
    ...items.map(t => row(t.id, t.query, t.answer, ranks(t, 'current'), ranks(t, 'bm25'),
      t.candidates[t.ranked.current[0]]?.body ?? '无')),
    '',
    '## 复核方式',
    '',
    '- 原文及标注见 [holdout.txt](../../scripts/scenarios/zh-retrieval/holdout.txt)。题库哈希和指标约定见 [封存清单](../../scripts/scenarios/zh-retrieval/holdout.lock.json)。出题前阅读过项目接口与内置词表，首次检索前已固定题库。',
    '- 原始 SHA-256 为 ' + lock.rawSha256 + '。展开后为 ' + lock.expandedSha256 + '。',
    '- 在项目根目录运行 `node scripts/scenarios/zh-retrieval/run.ts`。脚本先核验题库，再为每题创建独立的内存 SQLite。每条消息经 propose 和 confirm 写入，只向排序器提供普通正文、默认主题和不含标注的编号。',
    '- 实际默认和纯 BM25 的六档输出经 MemoryManager.lookup 校验，默认前十使用省略 limit 的调用。与实际默认全排序一致的离线方案为 ' +
      (s.defaultMatches.map(m => names[m]).join('、') || '无') + '。',
    '- 其余方案对完整正分候选离线重排。每路按 1/(k+名次) 累加。加权方案把向量路贡献乘以正余弦，保留单路命中。向量为空的查询回退到关键词。这里只验证已确认消息的检索，未检验自动提取、生成答案或真实群聊。',
    '- [汇总及版本指纹](summary.json) 包括各截断档位与各类结果。[逐题记录](details.json) 的 ranked 使用从零开始的 candidates 下标，answerSlots 列出必要证据，spans 标出可复核的原文片段。',
    '',
  ]
  return lines.join('\n')
}
