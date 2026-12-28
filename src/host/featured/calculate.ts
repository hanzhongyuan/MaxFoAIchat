import type { Tool, ToolArgs, ToolResponse } from '../../harness/tools/index.ts'

const maxLength = 512
const maxDepth = 32
const precision = 15
const limit = 10n ** BigInt(precision)
const fail = (code: string): ToolResponse => ({ outcome: 'not_started', code })

type Fraction = [numerator: bigint, denominator: bigint]
class CalculationError extends Error {}

// Keep every intermediate as a fraction. Each digit or postfix % appears only once
// in the expression tree, so the length cap also bounds the size of both integers.
function evaluate(expression: string): Fraction {
  const tokens = expression.match(/\d+(?:\.\d+)?|\.\d+|\S/g) ?? []
  let position = 0
  function take(token: string) {
    if (tokens[position] !== token) return false
    position++
    return true
  }
  function operand(depth: number): Fraction {
    const negative = take('-')
    if (!negative) take('+')
    let value: Fraction
    if (take('(')) {
      if (depth >= maxDepth) throw new CalculationError('EXPRESSION_TOO_COMPLEX')
      value = sum(depth + 1)
      if (!take(')')) throw new CalculationError('INVALID_EXPRESSION')
    } else {
      const token = tokens[position++]
      if (!token || !/^(?:\d|\.\d)/.test(token)) throw new CalculationError('INVALID_EXPRESSION')
      const [whole, fraction = ''] = token.split('.')
      const digits = (whole + fraction).replace(/^0+/, '')
      if (digits.length > precision || fraction.length > precision) throw new CalculationError('NUMBER_PRECISION_LIMIT')
      value = [BigInt(digits || '0'), 10n ** BigInt(fraction.length)]
    }
    if (negative) value[0] = -value[0]
    if (take('%')) value[1] *= 100n
    return value
  }
  function product(depth: number): Fraction {
    let [a, b] = operand(depth)
    while (tokens[position] === '*' || tokens[position] === '/') {
      const divide = tokens[position++] === '/'
      const [c, d] = operand(depth)
      if (divide && c === 0n) throw new CalculationError('DIVISION_BY_ZERO')
      a *= divide ? d : c
      b *= divide ? c : d
    }
    return [a, b]
  }
  function sum(depth: number): Fraction {
    let [a, b] = product(depth)
    while (tokens[position] === '+' || tokens[position] === '-') {
      const subtract = tokens[position++] === '-'
      const [c, d] = product(depth)
      a = a * d + (subtract ? -c : c) * b
      b *= d
    }
    return [a, b]
  }
  const value = sum(0)
  if (position !== tokens.length) throw new CalculationError('INVALID_EXPRESSION')
  return value
}

function calculate({ expression }: ToolArgs): ToolResponse {
  if (typeof expression !== 'string') return fail('INVALID_EXPRESSION')
  if (expression.length > maxLength) return fail('EXPRESSION_TOO_LONG')
  try {
    const [numerator, denominator] = evaluate(expression)
    const a = numerator < 0n ? -numerator : numerator
    const b = denominator < 0n ? -denominator : denominator
    if (a >= b * limit || (a !== 0n && a * limit < b)) return fail('RESULT_OUT_OF_RANGE')
    // Round once, with ties away from zero. The scaled integer fits exactly in a JS number.
    const places = precision - (a < b ? 0 : (a / b).toString().length)
    const scale = 10n ** BigInt(places)
    const units = (2n * a * scale + b) / (2n * b)
    if (units >= limit * scale) return fail('RESULT_OUT_OF_RANGE')
    const negative = (numerator < 0n) !== (denominator < 0n)
    const result = Number(negative ? -units : units) / Number(scale)
    return { output: { expression, result, rounded: a * scale % b !== 0n } }
  } catch (error) {
    if (error instanceof CalculationError) return fail(error.message)
    throw error
  }
}

function midnight(value: unknown) {
  if (typeof value !== 'string' || value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      value.startsWith('0000')) return
  const iso = value + 'T00:00:00.000Z'
  const date = new Date(iso)
  // Reject normalized dates such as February 30. ISO parsing preserves years 0001–0099.
  if (Number.isFinite(date.getTime()) && date.toISOString() === iso) return date
}

function dateDifference({ start, end }: ToolArgs): ToolResponse {
  const first = midnight(start), last = midnight(end)
  if (!first || !last) return fail('INVALID_DATE')
  const days = (last.getTime() - first.getTime()) / 86_400_000
  const inclusiveDays = Math.abs(days) + 1
  const weekday = (days < 0 ? last : first).getUTCDay()
  let workdays = Math.floor(inclusiveDays / 7) * 5
  for (let i = 0; i < inclusiveDays % 7; i++) {
    const day = (weekday + i) % 7
    if (day !== 0 && day !== 6) workdays++
  }
  return { output: { start, end, days, inclusiveDays, workdays } }
}

export function calculateTools(): Tool[] {
  function tool(name: string, description: string, properties: ToolArgs, execute: Tool['execute']): Tool {
    return {
      name, description, service: 'maxfo.featured', bindingRef: 'maxfo.featured.' + name,
      version: '1.0.0', effect: 'read', execute,
      inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    }
  }
  const date = { type: 'string', minLength: 10, maxLength: 10, pattern: '^\\d{4}-\\d{2}-\\d{2}$' }
  return [
    tool('calculate', '本地计算器，支持括号、加减乘除 (+ - * /)、负数、小数和百分比。12.5% 表示 0.125。' +
      '每个数和结果最多 15 位有效数字及 15 位小数，rounded 表示是否舍入。Calculator arithmetic percentage.',
      { expression: { type: 'string', minLength: 1, maxLength } }, calculate),
    tool('date_difference', '计算公历日期差 (YYYY-MM-DD)。days 为结束日减开始日，inclusiveDays 和工作日数 workdays ' +
      '均含首尾，工作日仅扣除周六周日。Date difference calendar days weekdays.',
      { start: date, end: date }, dateDifference),
  ]
}
