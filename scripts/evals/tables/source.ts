import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

export const revision = '67ee785c2ccd364892e021ccc3e32cd23fe6344d'
export const bytes = 30_061_624
const sha256 = '621931a1fe9d2fed6d7d910bb67070b08b0bf368b715f843911a062d33a4b0f5'
export const cache = new URL('../../../.cache/evals/tables/TableEval-test.jsonl', import.meta.url)

export function verify(data: Uint8Array) {
  if (data.length !== bytes || createHash('sha256').update(data).digest('hex') !== sha256) {
    throw new Error('TableEval 文件校验失败，请重新运行 node scripts/evals/tables/download.ts')
  }
}

export function readData() {
  if (!existsSync(cache)) throw new Error('缺少 TableEval 数据，请运行 node scripts/evals/tables/download.ts')
  const data = readFileSync(cache)
  verify(data)
  return data
}

interface SourceRow {
  id: string
  table_id: string
  context: { context_markdown: string }
  question_list: string[]
  golden_answer_list: { 问题列表: { 最终答案: string[] }[] }[]
}

/** The pinned JSONL's IDs start at one. Decode only the reviewed records. */
export function select(data: Buffer, id: string) {
  let start = 0
  for (let line = 1; line < Number(id); line++) {
    start = data.indexOf(10, start) + 1
    if (!start) throw new Error(`TableEval 找不到题号 ${id}`)
  }
  const end = data.indexOf(10, start)
  const row: SourceRow = JSON.parse(data.toString('utf8', start, end < 0 ? data.length : end))
  if (row.id !== id || row.question_list.length !== 1 || row.golden_answer_list.length !== 1 ||
      row.golden_answer_list[0].问题列表.length !== 1 || row.golden_answer_list[0].问题列表[0].最终答案.length !== 1) {
    throw new Error(`TableEval 题号或标注结构不符 ${id}`)
  }
  return {
    id, tableId: row.table_id, question: row.question_list[0],
    table: row.context.context_markdown, expected: row.golden_answer_list[0].问题列表[0].最终答案[0],
  }
}
