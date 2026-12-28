import type { checkedSet, Method } from './cases.ts'
import type { Scored } from './lookup.ts'
import type { evaluate } from './metrics.ts'

const names: Record<Method, string> = { k60: '等权 k=60', k5cos: '余弦加权 k=5', bm25: 'BM25' }
const topics: Record<string, string> = { O: '办公室行政', B: '品牌和设计', P: '项目和客户', T: '内部学习' }
const row = (...cells: (string | number)[]) => '| ' + cells.join(' | ') + ' |'
const pct = (x: number) => (x * 100).toFixed(1) + '%'
const fmt = (x: number) => x.toFixed(2)
const join = (values: string[]) => values.join('、') || '无'
type Summary = ReturnType<typeof evaluate> & {
  lock: ReturnType<typeof checkedSet>['lock'], lookups: number,
}

export function markdown(report: Summary, items: Scored[]) {
  function recall(cut: number) {
    return report.all.filter(r => r.cut === cut).map(r =>
      names[r.method] + ' ' + r.hits + '/' + r.total).join('，')
  }
  const positions = (q: Scored, m: Method) => q.results[m].evidenceRanks.map(n => n ?? '无').join('、')
  return [
    '# 日常中文业务记忆查询',
    '',
    '在同一份 80 条记忆中回答 24 个问题。前 3 条的证据命中为 ' + recall(3) +
      '。扩大到前 10 条后，' + recall(10) + '。',
    '',
    '四位独立出题者分别撰写 20 条虚构工作群记忆和 6 个问题，未向其提供项目源码、旧题或词表。合并后保留全部问题，先核验逐字证据片段、冻结文本和对应关系，再运行检索。各组不单独建库。题目由熟悉材料的撰写者提出，结果不能代表真实流量，也不能和专门构造干扰的题库合并计算。',
    '',
    '## 检索结果',
    '',
    '主指标按每个问题所需的每条证据等权。宏平均先算每题证据召回率再平均。一题的全部证据必须都出现，才计入完整题。平均字数和 P95 只统计返回正文的 Unicode 码点，含标点和空格，全部记忆共 ' +
      report.totalChars + ' 字。',
    '',
    row('候选上限', '方案', '证据', '证据召回', '宏平均', '完整题', '平均条数', '平均字数', '字数 P95'),
    '|---:|---|---:|---:|---:|---:|---:|---:|---:|',
    ...report.all.map(r => row(r.cut, names[r.method], r.hits + '/' + r.total, pct(r.microRecall),
      pct(r.macroRecall), r.complete + '/' + r.questions, fmt(r.meanTurns), fmt(r.meanChars), r.p95Chars)),
    '',
    '### 逐条比较新增与遗漏',
    '',
    '以等权 k=60 为参照，斜线左侧是题号，右侧是记忆编号。题目共享同一份材料，个别证据的差异不足以证明某种算法在新材料上更优。',
    '',
    row('候选上限', '方案', '新增证据', '遗漏证据'),
    '|---:|---|---|---|',
    ...report.all.filter(r => r.method !== 'k60').map(r => row(r.cut, names[r.method], join(r.gained), join(r.lost))),
    '',
    '### 业务范围',
    '',
    row('题组', '等权前 3', '加权前 3', 'BM25 前 3', '等权前 10', '加权前 10', 'BM25 前 10'),
    '|---|---:|---:|---:|---:|---:|---:|',
    ...Object.entries(report.byAuthor).map(([author, rows]) => row(topics[author],
      ...rows.map(r => r.hits + '/' + r.total))),
    '',
    '## 逐题复核',
    '',
    '各列列出对应证据在完整候选中的名次，从 1 开始，顺序与证据编号一一对应。“无”表示所有命中都没有该条。需要多条证据的题号为 ' + join(report.lock.multi) +
      '。内置词表无法给提问编码、改走关键词的题号为 ' + join(report.unencoded) + '。',
    '',
    row('题号', '问题', '参考答案', '证据编号', '等权名次', '加权名次', 'BM25 名次'),
    '|---|---|---|---|---|---|---|',
    ...items.map(q => row(q.id, q.query, q.answer, join(q.gold), positions(q, 'k60'),
      positions(q, 'k5cos'), positions(q, 'bm25'))),
    '',
    '## 运行与核验',
    '',
    '- [预先登记的测试协议](../../scripts/scenarios/zh-normal/protocol.json)与[冻结清单](../../scripts/scenarios/zh-normal/frozen.json)记载各源文件哈希。合并 SHA-256 为 ' + report.lock.mergedSha256 + '。',
    '- 在项目根目录运行 `node scripts/scenarios/zh-normal/run.ts`。按正文哈希顺序将 80 条记忆逐条提议、确认，只向默认主题写入原始正文。外部编号、题目和标注不参与建库。',
    '- 同一内存 SQLite 依次切换查询策略。三种方案共完成 ' + report.lookups +
      ' 次 MemoryManager.lookup，核验前 3、默认前 10 和完整候选的顺序及分页状态，并用独立的融合函数复核。只使用内置词表，不读取自选向量文件。',
    '- 等权方案将关键词与向量各自的 1/(60+名次) 相加。加权方案将关键词的 1/(5+名次) 与向量的正余弦/(5+名次) 相加。两条路径各保留正分结果，融合前不截断。BM25 仅按关键词排序。',
    '- [汇总指标与源码指纹](summary.json)和[逐条记忆、引用原文及三种完整排名](details.json)可直接复核。本次只测试已确认记忆的检索，未评估自动提取或生成答案。',
    '',
  ].join('\n')
}
