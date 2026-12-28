import { isDeepStrictEqual } from 'node:util'
import type { EvalCase, EvalTool } from '../types.ts'
import { answers, questions, readData } from './source.ts'

// Reviewed, contiguous sample of the non-live Multiple category. Never auto-expand this list.
export const sample = Object.freeze([0, 1, 2, 3, 4, 5, 6, 7].map(n => `multiple_${n}`))

interface Field {
  type: string
  description?: string
  default?: unknown
  items?: Field
}
export interface Question {
  id: string
  question: { role: string, content: string }[][]
  function: {
    name: string
    description: string
    parameters: { type: string, properties: Record<string, Field>, required: string[] }
  }[]
}
export interface Key {
  id: string
  ground_truth: Record<string, Record<string, unknown[]>>[]
}

function fieldSchema(field: Field): Record<string, unknown> {
  const type = field.type === 'float' ? 'number' : field.type === 'tuple' ? 'array' : field.type
  if (!['integer', 'number', 'boolean', 'string', 'array'].includes(type)) {
    throw new Error(`Unsupported BFCL field: ${field.type}`)
  }
  return {
    type,
    ...(field.description ? { description: field.description } : {}),
    ...(field.default !== undefined ? { default: field.default } : {}),
    ...(field.items ? { items: fieldSchema(field.items) } : {}),
  }
}

// Dotted Python function names need a stable alias on the project's chat-completions transport.
const alias = (name: string) => name.replaceAll('.', '_')
const receipt = () => ({ simulated: true, recorded: true })
export function toTool(fn: Question['function'][number]): EvalTool {
  const properties = Object.entries(fn.parameters.properties).map(([key, field]) => [key, fieldSchema(field)])
  return {
    name: alias(fn.name),
    description: fn.description,
    inputSchema: {
      type: 'object', properties: Object.fromEntries(properties),
      required: [...fn.parameters.required], additionalProperties: false,
    },
    execute: receipt,
  }
}

// Match the BFCL string comparison on the scalar/ordered-list subset in this sample.
const normalize = (s: string) => s.toLowerCase().replace(/[ ,./_*^-]/g, '').replaceAll("'", '"')
function matches(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length &&
      expected.every((item, index) => matches(actual[index], item))
  }
  if (typeof expected === 'string') return typeof actual === 'string' && normalize(actual) === normalize(expected)
  return actual === expected
}

export function buildCase(row: Question, key: Key): EvalCase {
  const turn = row.question[0]
  const entries = Object.entries(key.ground_truth[0] ?? {})
  if (row.id !== key.id || row.question.length !== 1 || turn.length !== 1 || turn[0].role !== 'user' ||
      key.ground_truth.length !== 1 || entries.length !== 1) {
    throw new Error(`Unsupported BFCL case: ${row.id}`)
  }
  const [target, options] = entries[0]
  const definition = row.function.find(fn => fn.name === target)
  const tools = row.function.map(toTool)
  if (!definition || definition.parameters.required.some(field => !Object.hasOwn(options, field)) ||
      Object.keys(options).some(field => !Object.hasOwn(definition.parameters.properties, field)) ||
      new Set(tools.map(tool => tool.name)).size !== tools.length) {
    throw new Error(`Unsupported BFCL case: ${row.id}`)
  }
  const required = new Set(definition.parameters.required)
  return {
    id: row.id,
    prompt: turn[0].content + '\n\nSelect and invoke exactly one of the supplied functions. ' +
      'This simulation records the call only. Stop after the receipt, without inventing results.',
    tools,
    score(_answer, trace) {
      if (trace.length !== 1) return { passed: false, reason: 'call_count', details: { count: trace.length } }
      const call = trace[0]
      const { name, args } = call
      if (name !== alias(target)) return { passed: false, reason: 'wrong_function' }
      if (('status' in call && call.status !== 'succeeded') || !isDeepStrictEqual(call.output, receipt())) {
        return { passed: false, reason: 'missing_receipt' }
      }
      for (const field of Object.keys(args)) {
        if (!Object.hasOwn(options, field)) return { passed: false, reason: 'unexpected_argument', details: { field } }
      }
      for (const [field, choices] of Object.entries(options)) {
        const optional = !required.has(field) && choices.includes('')
        if (!Object.hasOwn(args, field)) {
          if (optional) continue
          return { passed: false, reason: 'missing_argument', details: { field } }
        }
        if (!choices.some(value => value !== '' && matches(args[field], value))) {
          return { passed: false, reason: 'wrong_argument', details: { field } }
        }
      }
      return { passed: true, reason: 'function_and_arguments_match' }
    },
  }
}

export function cases(): EvalCase[] {
  const prompts = readData(questions)
  const keys = readData(answers)
  return sample.map((id, index) => {
    const row: Question = JSON.parse(prompts[index])
    const key: Key = JSON.parse(keys[index])
    if (row.id !== id || key.id !== id) throw new Error(`BFCL sample ID mismatch: ${id}`)
    return buildCase(row, key)
  })
}
