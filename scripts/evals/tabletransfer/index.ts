import { createHash } from 'node:crypto'
import { buildCase, sample as original } from '../tables/index.ts'
import { readData, revision, select } from '../tables/source.ts'
import type { EvalCase } from '../types.ts'

// Frozen in hash order before the blind run. Only local graders see the source IDs.
export const sample = Object.freeze(['140', '23', '6', '920', '137', '344'])
const units = ['%', '百万元', '元', '家', '百万元人民币', '百万元']
const numeric = /^[-+]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?(?:%|[\p{Script=Han}]{1,8})?$/u

/** Rank by source ID alone, then skip repeated tables or questions in rank order. */
export function draw(data: Buffer) {
  const used = original.map(id => select(data, id))
  function repeated(id: string, tableId: string, table: string, question: string) {
    return used.some(row => row.id === id || row.tableId === tableId || row.table === table || row.question === question)
  }
  const candidates: { id: string, rank: string }[] = []
  for (const line of data.toString('utf8').trimEnd().split('\n')) {
    const { id, table_id, context, question_list, golden_answer_list } = JSON.parse(line)
    const questions = golden_answer_list[0]?.问题列表
    const answers = questions?.[0]?.最终答案
    if (!['简体中文', '繁体中文'].includes(context.table_language) || question_list.length !== 1 ||
      golden_answer_list.length !== 1 || questions?.length !== 1 || answers?.length !== 1 ||
      typeof answers[0] !== 'string' || !numeric.test(answers[0]) ||
      repeated(id, table_id, context.context_markdown, question_list[0])) continue
    const rank = createHash('sha256').update(`tabletransfer:v1:${revision}:${id}`).digest('hex')
    candidates.push({ id, rank })
  }
  candidates.sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0)
  const rows = []
  for (const { id } of candidates) {
    const row = select(data, id)
    if (repeated(id, row.tableId, row.table, row.question)) continue
    rows.push(row)
    used.push(row)
    if (rows.length === sample.length) break
  }
  return { eligible: candidates.length, rows }
}

export function cases(): EvalCase[] {
  const { rows } = draw(readData())
  if (rows.length !== sample.length || rows.some((row, i) => row.id !== sample[i])) {
    throw new Error('TableEval 留出题抽样结果已变化')
  }
  return rows.map((row, i) => buildCase({
    ...row, id: 'tabletransfer-' + String(i + 1).padStart(2, '0'), unit: units[i],
  }))
}
