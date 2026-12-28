import { protocol } from './cases.ts'
import type { Row, Total } from './verify.ts'

const label = (arm: string) => arm === 'k60' ? '等权 k=60' : '余弦加权 k=5'
const group = (name: string) => name === 'difference' ? '差异题' : name === 'control' ? '对照题' : '合计'
const fraction = (n: number, d: number) => d ? n + '/' + d : '不适用'
const cell = (text: string) => text.replaceAll('|', '｜').replaceAll('\n', '<br>')
const verdict = (r: Row) => {
  if (r.refused) return r.sufficient ? '有据却拒答' : '缺据拒答'
  if (r.unsupportedWhenMissing) return '缺据给出无据结论'
  return r.supportedCorrect ? '有据答对' : '未达要求'
}

export function render(name: string, rows: Row[], totals: Total[]) {
  const lines = [
    '# 中文业务记忆检索与首次答复',
    '',
    '每题各测一次。' + protocol.selection,
    '',
    '| 题组 | 排序 | 证据齐全 | 首答正确 | 有据答对 | 缺证据时拒答 | 缺证据时给出无据结论 |',
    '|---|---|---:|---:|---:|---:|---:|',
    ...totals.map(t => '| ' + [group(t.group), label(t.arm), fraction(t.sufficient, t.total), fraction(t.correct, t.total),
      fraction(t.supportedCorrect, t.total), fraction(t.refusedWhenMissing, t.missing),
      fraction(t.unsupportedWhenMissing, t.missing)].join(' | ') + ' |'),
    '',
    '拒答不计答对。最后两列只统计缺证据的请求，分母为零时不适用。统一系统提示要求在证据不足时回复“信息不足”，因此不能据此推断其他提示下的拒答表现。',
    '',
    '## 原始答复与判定',
    '',
    '名次从 1 开始，只有前 10 条传给代答者。每行可查看软件发出的完整请求、代答原文以及调用记录。',
  ]
  for (const q of protocol.questions) {
    const pair = rows.filter(r => r.question === q.id).sort((a, b) => Number(a.arm === 'k5cos') - Number(b.arm === 'k5cos'))
    const query = pair[0].query
    const references = pair[0].evidence.map(e => e.id + '「' + e.span + '」').join('、')
    lines.push('', '### ' + q.id + ' · ' + query, '', '必要事实包括' + q.facts.join('、') + '。',
      '', '题库证据为 ' + references + '。', '',
      '| 排序 | 证据名次 | 证据齐全 | 首答原文 | 判定 | 核查说明 |',
      '|---|---|---|---|---|---|')
    for (const r of pair) {
      const ref = r.slot + '-01.json'
      lines.push('| [' + label(r.arm) + '](requests/' + ref + ') | ' + r.evidence.map(e => e.rank ?? '无').join('、')
        + ' | ' + (r.sufficient ? '是' : '否') + ' | [' + cell(r.answer) + '](answers/' + ref + ') | [' + verdict(r)
        + '](results/' + r.slot + '.json) | ' + cell(r.notes.reason) + ' |')
    }
  }
  lines.push('', '## 方法与复核', '',
    '同一份冻结的 80 条虚构记忆按正文哈希排序，写入内存 SQLite 并逐条确认。只切换 lookupFusion 参数，用内置编码器和 MemoryManager.lookup 的默认前十。每次使用独立智能体、工作票和上下文，经 ContextBuilder、AgentLoop、ModelManager 及项目文件桥收发。所有请求均只发一次，工具列表为空，没有对外请求。',
    '',
    '六个从空会话开始的子智能体各收到两个不同问题的 messages 数组。由协调者转交，首答按数组原文拆回文件桥。同一道题的两版由不同子智能体回答，另一题的材料不含本题指定证据。两次业务调用有独立上下文，同一答题者仍能同时看到两个数组。该实验未覆盖桌面界面、自动提取记忆或外部模型服务。',
    '',
    '答题前登记的[规则与题目分配](plan.json)包含输入指纹和预期来源。语义判断由评测者在答题后按规则逐条完成，见[事实摘录](review.json)。脚本重新调用检索并核对消息、原文摘录、请求和回包指纹、模型尝试次数与汇总。脚本不能独立判断同义改写或核实人工转交的过程。',
    '',
    '在项目根目录运行 `node scripts/scenarios/memory-pairs/verify.ts ' + name + '`。可查阅[机器可读结果](summary.json)及[原始中文检索报告](../../zh-normal/summary.md)。',
    '')
  return lines.join('\n')
}
