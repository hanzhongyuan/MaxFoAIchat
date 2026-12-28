import type { aggregate } from '../zh-retrieval/metrics.ts'
import type { evaluate } from './metrics.ts'
import type { Method } from './cases.ts'

type RankList = (number | null)[]
type Pair<T> = { builtin: T, external: T }
interface FileReport {
  normalLock: { evidence: number }
  pressureLock: { evidence: number }
  normal: Pair<ReturnType<typeof evaluate>>
  pressure: Pair<ReturnType<typeof aggregate>>
  fullCatalog: { normal: number, pressure: number }
  lookups: { normal: number, pressure: number }
  ranks: Record<'normal' | 'pressure', Array<{
    id: string, query: string, prior: RankList, k60: RankList, k5cos: RankList, bm25: RankList
  }>>
}

const row = (...cells: (string | number)[]) => '| ' + cells.join(' | ') + ' |'
const pct = (n: number) => (100 * n).toFixed(1) + '%'
const rank = (list: (number | null)[]) => list.map(n => n ?? '无').join('、')
const setups: ['builtin' | 'external', Method, string][] = [
  ['builtin', 'k60', '内置等权'], ['builtin', 'k5cos', '内置加权'],
  ['external', 'k60', '本机表等权'], ['external', 'k5cos', '本机表加权'],
  ['external', 'bm25', '纯 BM25'],
]

export function formatComparison(report: FileReport): string {
  const suites = [['normal', '日常业务'], ['pressure', '密集干扰']] as const
  const results = suites.flatMap(([key, topic]) => {
    const group = report[key]
    const cuts = key === 'normal' ? [3, 10] : [3, 10, 20, 'all']
    const added: string[] = [], lost: string[] = []
    for (const t of report.ranks[key]) {
      for (const [i, value] of t.k60.entries()) {
        const before = (t.prior[i] ?? Infinity) <= 10
        const after = (value ?? Infinity) <= 10
        if (before !== after) (after ? added : lost).push(t.id + '/' + (i + 1))
      }
    }
    return [
      '## ' + topic, '',
      row('上限', '方案', '证据', '微平均', '完整题', '平均候选条数', '平均字数', '字数 P95'),
      '|---:|---|---:|---:|---:|---:|---:|---:|',
      ...cuts.flatMap(cut => setups.map(([model, method, label]) => {
        const r = group[model].all.find(x => x.cut === cut && x.method === method)!
        return row(cut === 'all' ? '全部命中' : cut, label, r.hits + '/' + ('gold' in r ? r.gold : r.total), pct(r.microRecall),
          r.complete + '/24', r.meanTurns.toFixed(2), r.meanChars.toFixed(2), r.p95Chars)
      })),
      '',
      '固定等权融合改用本机表，前 10 条新增 ' + added.length + ' 条证据（' + (added.join('、') || '无') +
        '），同时丢失 ' + lost.length + ' 条（' + (lost.join('、') || '无') + '）。斜线后为该题证据序号，按下表名次顺序从 1 起计。',
      '',
      '每条证据在完整命中中的名次如下。多条证据按同一顺序排列。“无”表示未命中。', '',
      row('题号', '问题', '内置等权', '本机表等权', '本机表加权', 'BM25'),
      '|---|---|---|---|---|---|',
      ...report.ranks[key].map(t => row(t.id, t.query, rank(t.prior), rank(t.k60), rank(t.k5cos), rank(t.bm25))),
      '',
    ]
  })
  const text = suites.map(([key, topic]) => {
    const count = (kind: 'builtin' | 'external', limit: number) =>
      report[key][kind].all.find(r => r.cut === limit && r.method === 'k60')!.hits
    const total = key === 'normal' ? report.normalLock.evidence : report.pressureLock.evidence
    const early = count('builtin', 3) === count('external', 3)
      ? '前 3 条均命中 ' + count('builtin', 3) + ' 条'
      : '前 3 条从 ' + count('builtin', 3) + ' 条变为 ' + count('external', 3) + ' 条'
    return topic + '共 ' + total + ' 条必要证据。等权融合从内置换成本机表后，' + early +
      '，前 10 条从 ' + count('builtin', 10) + ' 条变为 ' + count('external', 10) + ' 条。'
  })
  return [
    '# 中文静态词向量表独立对照', '', text.join('\n\n'), '',
    '沿用两份已封存的题库，分别统计。主比较固定 k=60 等权，更换编码器。k=5 余弦加权只作附加观察。纯 BM25 的完整排序经核对，48 题都与内置实验一致。正文长度按 Unicode 码点计数。',
    '',
    '取消数量限制后，本机表等权在日常业务 ' + report.fullCatalog.normal + '/24 题、密集干扰 ' +
      report.fullCatalog.pressure + '/24 题返回了输入中的每一条记忆。这些查询没有缩短候选文本。零字面重合题 A1 到 A4 的证据名次分别为 ' +
      report.ranks.pressure.slice(0, 4).map(t => rank(t.k60)).join('、') + '。',
    '',
    ...results,
    '## 数据边界与复核', '',
    '- 本机表是 [fastText 预训练词向量](https://fasttext.cc/docs/en/pretrained-vectors.html) 中 wiki.zh.vec 的频率前缀，去除重复或不兼容词项并调整表头，剩余 19,971 个词，每词 300 维。来源与处理记录见 [本机元数据](../../vector-source/source.json)，标注为 [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/)。',
    '- 本次使用宿主自带的词向量读取与汇聚逻辑。没有加载完整词库、子词模型或句向量模型，不能据此推断它们的效果。运行时校验文件 SHA-256 和宿主实际加载的编号，报告不包含向量表。',
    '- 运行 `node scripts/scenarios/zh-normal/external.ts` 会启动独立 Node 进程。需预先具备匹配摘要的本机表以及原始[日常报告](../summary.md)和[密集干扰报告](../../zh-retrieval/summary.md)。脚本不下载文件，结果只写入 external 子目录。',
    '- 日常业务共 ' + report.lookups.normal + ' 次真实查询，等权、加权和 BM25 均通过 MemoryManager.lookup。密集干扰共 ' +
      report.lookups.pressure + ' 次真实查询，等权和 BM25 通过 MemoryManager.lookup，加权在相同完整候选上离线重排。两组均验证实际等权排序。',
    '- [版本指纹和指标](summary.json)与[逐题完整候选](details.json)可复核证据位置。密集干扰使用每题独立的 31 到 33 条记录，日常业务使用同一份 80 条记忆。两组不能合并为总体正确率。',
    '',
  ].join('\n')
}
