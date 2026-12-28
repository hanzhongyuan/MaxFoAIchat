import { createHash } from 'node:crypto'

// AgentBench result_processor.py, pinned in ../dbbench/source.ts.
// Accept only the local JSON array protocol. Never evaluate Python or SQL from a response.
type Value = string | number | null
const zero = new Set(['', 'none', 'null', 'undefined', 'nan', 'inf', 'infinity', '-inf', '-infinity'])

function clean(value: Value) {
  let text = String(value).trim().replace(/^['"]+|['"]+$/gu, '').trim()
  if (text.endsWith('%')) return text.slice(0, -1).trim()
  if (!text.startsWith('[') && !text.endsWith(']')) text = text.replaceAll(',', '')
  return zero.has(text.toLowerCase()) ? '0' : text
}

function numeric(value: string) {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(value)
}

export function equivalent(actual: Value[], label: Value[]) {
  const a = actual.map(clean), b = label.map(clean)
  if (a.every(numeric) && b.every(numeric)) {
    if (a.length !== b.length) return false
    // Upstream uses first unmatched within absolute tolerance, including for duplicates.
    const remaining = b.map(Number)
    return a.every(value => {
      const index = remaining.findIndex(target => Math.abs(Number(value) - target) <= 0.01)
      if (index < 0) return false
      remaining.splice(index, 1)
      return true
    })
  }
  const left = new Set(a), right = new Set(b)
  return left.size === right.size && [...left].every(value => right.has(value))
}

export function parseAnswer(text: string): Value[] | undefined {
  try {
    const values: unknown = JSON.parse(text)
    if (Array.isArray(values) && values.every(v => v === null || typeof v === 'string' ||
      (typeof v === 'number' && Number.isFinite(v)))) return values
  } catch { /* Invalid answers must not become an empty result. */ }
}

// The upstream task imports each column as TEXT. All selected tables fit below
// MySQL's default GROUP_CONCAT limit. This checksum is for benchmark compatibility only.
function md5(value: string) {
  return createHash('md5').update(value, 'utf8').digest('hex')
}

export function tableDigest(rows: string[][]) {
  return md5(rows.map(row => md5(row.join(',')).slice(0, 5)).sort().join(','))
}
