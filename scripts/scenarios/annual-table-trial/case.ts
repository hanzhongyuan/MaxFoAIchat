import { isDeepStrictEqual as same } from 'node:util'
import { businessRef, type EvalResult } from '../../evals/engine.ts'
import type { EvalCase, EvalTool } from '../../evals/types.ts'
import type { Item } from './data.ts'

const schema = (properties: Record<string, unknown>) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
})
const scales = ['', 'thousand', 'million', 'billion', 'percent']
export const instruction = [
  'Use the read_report tool to consult the original report (table and/or notes). An optional calculator is available.',
  'Return only a JSON array [number, scale, evidence]. Use the units of the report unless the question specifies another unit.',
  'Round only the final number to two decimal places as needed. Use whole percentage units for percentages.',
  'Scale must be one of "", "thousand", "million", "billion", "percent". Use "" for years, counts or unscaled numbers.',
  'Evidence must be an array of row or paragraph IDs from the tool. Cite all rows or paragraphs containing the numbers you used, including both sides of comparisons. No need to cite header rows.',
].join(' ')
export function decode(text: string) {
  try {
    const value = JSON.parse(text)
    if (!Array.isArray(value) || !Number.isFinite(value[0]) || !scales.includes(value[1])) return
    const [number, scale, citations] = value
    const ids: string[] = Array.isArray(citations) && citations.every(x => typeof x === 'string') ? citations : []
    return { number: number as number, scale: scale as string, ids, length: value.length }
  } catch { return }
}
export function makeCase(item: Item): EvalCase {
  const { target, q, table, notes, required } = item
  const tools: EvalTool[] = [{
    name: 'read_report',
    description: 'Read one part of this financial report. table returns original rows R1 onward, notes returns all accompanying paragraphs P1 onward. You may request both parts as separate calls.',
    inputSchema: schema({ part: { type: 'string', enum: ['table', 'notes'] } }),
    execute: ({ part }) => structuredClone(part === 'table' ? table : notes),
  }, {
    name: 'calculator',
    description: 'Calculator for two finite numbers a and b. subtract means a minus b and divide means a divided by b.',
    inputSchema: schema({ operation: { type: 'string', enum: ['add', 'subtract', 'multiply', 'divide'] },
      a: { type: 'number' }, b: { type: 'number' } }),
    execute({ operation, a, b }) {
      const x = Number(a), y = Number(b)
      const value = operation === 'add' ? x+y : operation === 'subtract' ? x-y : operation === 'multiply' ? x*y : x/y
      return Number.isFinite(value) ? { value } : { error: 'undefined' }
    },
  }]
  return {
    id: q.uid, prompt: q.question + '\n\n' + instruction, tools,
    async score(text, trace) {
      const prediction = decode(text)
      if (!prediction || prediction.length !== 3) return { passed: false, reason: 'invalid_format' }
      const seen = new Set<string>()
      for (const call of trace as EvalResult['trace']) {
        if (call.kind === 'catalog') continue
        const tool = tools.find(t => t.name === call.name)
        if (!tool || !call.operationId || call.operationId !== call.receipt || call.status !== 'succeeded' ||
          call.ref !== businessRef(tool.name) || !same(call.output, await tool.execute(call.args))) {
          return { passed: false, reason: 'invalid_operation' }
        }
        if (tool.name === 'read_report') for (const id of Object.keys(call.output as object)) seen.add(id)
      }
      const numeric = prediction.number === target
      const scale = prediction.scale === q.scale
      const evidence = prediction.ids.every(id => seen.has(id)) && required.every(id => prediction.ids.includes(id))
      const passed = numeric && scale && evidence
      return { passed, reason: !numeric ? 'number' : !scale ? 'scale' : !evidence ? 'evidence' : 'matched',
        details: { numeric, scale, evidence } }
    },
  }
}
