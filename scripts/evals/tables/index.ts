import { isDeepStrictEqual } from 'node:util'
import type { EvalCase } from '../types.ts'
import { readData, select } from './source.ts'

interface Question {
  id: string
  question: string
  table: string
  expected: string
  unit: string
  places?: number
}

// Canonicalize decimal notation without rounding to binary floating point.
function decimal(text: string, unit: string) {
  if (text.length > 128) return
  let value = text.trim().replace(/[０-９＋－％，．]/gu, ch => ch.normalize('NFKC')).replace(/^−/u, '-')
  if (unit && value.endsWith(unit)) value = value.slice(0, -unit.length).trimEnd()
  const parts = /^([+-]?)(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/u.exec(value)
  if (!parts) return
  const integer = parts[2].replaceAll(',', '').replace(/^0+(?=\d)/u, '')
  const fraction = (parts[3] ?? '').replace(/0+$/u, '')
  const negative = parts[1] === '-' && (integer !== '0' || fraction !== '')
  return (negative ? '-' : '') + integer + '.' + fraction
}

export function buildCase({ id, question, table, expected, unit, places }: Question): EvalCase {
  const key = decimal(expected, unit)
  if (!question.trim() || !table.trim() || !key) throw new Error(`TableEval 不支持的题型 ${id}`)
  const name = 'read_table'
  const format = unit === '%' ? '以百分数作答，省略百分号。' : unit ? `以“${unit}”为单位作答。` : ''
  return {
    id,
    prompt: question + '\n请先调用 read_table 读取本题表格。' + format +
      (places ? `结果四舍五入到小数点后 ${places} 位。` : '') + '仅回复一个十进制数值，省略单位和解释。',
    tools: [{
      name,
      description: '读取本题的原始 Markdown 表格及其上下文。无需参数。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute(args) {
        if (Object.keys(args).length) throw new Error('读取本题表格无需参数')
        return { table }
      },
    }],
    score(answer, trace) {
      const read = trace.some(call => call.name === name && !Object.keys(call.args).length &&
        (!('status' in call) || call.status === 'succeeded') && isDeepStrictEqual(call.output, { table }))
      if (!read) return { passed: false, reason: '未成功读取本题表格' }
      const passed = decimal(answer, unit) === key
      return { passed, reason: passed ? '表格读取成功且数值一致' : '数值或作答格式不符' }
    },
  }
}

// Units describe the answer format. Values are read only from the verified cache.
const formats: Record<string, Pick<Question, 'unit' | 'places'>> = {
  '34': { unit: '%' },
  '496': { unit: '' },
  '1119': { unit: '股' },
  '1129': { unit: '', places: 2 },
  '1131': { unit: '人' },
  '1134': { unit: '%', places: 2 },
  '1146': { unit: '%', places: 2 },
  '1156': { unit: '%', places: 2 },
}
export const sample = Object.freeze(Object.keys(formats))

export function cases(): EvalCase[] {
  const data = readData()
  const selected = sample.map(id => select(data, id))
  if (new Set(selected.map(row => row.tableId)).size !== sample.length) throw new Error('TableEval 样本表格重复')
  return selected.map(row => buildCase({ ...row, ...formats[row.id] }))
}
