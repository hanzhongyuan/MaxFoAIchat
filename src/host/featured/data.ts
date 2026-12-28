import type { Tool, ToolArgs, ToolResponse } from '../../harness/tools/index.ts'

const textLimit = 200_000
const pointerLimit = 2_048
const maxWarnings = 20

class InvalidData extends Error {}
function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new InvalidData(code)
}

function fits(text: string, limit: number) {
  // JSON Schema counts code points. Avoid splitting non-BMP characters.
  return text.length <= limit || (text.length <= limit * 2 && Array.from(text).length <= limit)
}

type Row = { line: number, cells: string[], error?: string }
function separator(text: string) {
  let quoted = false, started = false
  for (const c of text) {
    if (c === '"') quoted = !quoted
    if (!quoted && c === '\t') return '\t'
    if (!quoted && c === '\n' && started) break
    if (c.trim()) started = true
  }
  return ','
}

// line always refers to the first physical line of a record, including when
// quoted fields contain newlines. A malformed record cannot shift later cells.
function* records(text: string, delimiter: string, maxColumns: number): Generator<Row> {
  let row: Row = { line: 1, cells: [] }
  let line = 1, value = '', quoted = false, closed = false
  for (let i = 0; i <= text.length; i++) {
    const c = text[i] ?? '\n'
    if (quoted && i < text.length) {
      if (c === '"') {
        if (text[i + 1] === '"') { value += '"'; i++ }
        else { quoted = false; closed = true }
      } else {
        if (c === '\n') line++
        value += c
      }
    } else if (c === delimiter || c === '\n') {
      if (quoted) row.error = '引号未闭合'
      check(row.cells.length < maxColumns, 'TABLE_TOO_MANY_COLUMNS')
      row.cells.push(value)
      value = ''
      closed = false
      if (c === '\n') {
        if (row.error || row.cells.some(cell => cell.trim())) yield row
        row = { line: ++line, cells: [] }
      }
    } else if (closed) {
      if (c !== ' ' && c !== '\t') row.error = '闭合引号后有多余字符'
    } else if (c === '"') {
      if (value.length) row.error = '未引用字段中出现双引号'
      else quoted = true
    } else value += c
  }
}

export function table(text: string, args: ToolArgs, maxRows: number, maxColumns: number) {
  check(args.header === undefined || typeof args.header === 'boolean', 'INVALID_ARGUMENTS')
  check(args.format === undefined || args.format === 'csv' || args.format === 'tsv', 'INVALID_ARGUMENTS')
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const delimiter = args.format === 'tsv' ? '\t' : args.format === 'csv' ? ',' : separator(source)
  const rows: Row[] = []
  let header: string[] | undefined
  for (const row of records(source, delimiter, maxColumns)) {
    if (!header) {
      check(!row.error, 'TABLE_INVALID_HEADER_LINE_' + row.line)
      header = row.cells.map((cell, i) => (args.header !== false && cell.trim()) || '列 ' + (i + 1))
      if (args.header !== false) continue
    }
    check(rows.length < maxRows, 'TABLE_TOO_MANY_ROWS')
    if (row.cells.length !== header.length) row.error ??= '应有 ' + header.length + ' 列，实际有 ' + row.cells.length + ' 列'
    rows.push(row)
  }
  check(header, 'TABLE_EMPTY')
  return { header, rows, format: delimiter === ',' ? 'csv' : 'tsv' }
}

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const power = (n: number) => 10n ** BigInt(n)

// Sum base-ten fields with a shared decimal scale so 0.1 + 0.2 yields 0.3.
// Only bounded finite values reach the accumulator, never blank cells or IDs
// whose integer value would be rounded by JavaScript.
class Column {
  numeric = 0
  nonNumeric = 0
  missing = 0
  min = Infinity
  max = -Infinity
  total = 0n
  scale = 0
  readonly textLines: number[] = []

  add(raw: string, line: number) {
    const value = raw.trim()
    if (!value) { this.missing++; return '缺失值' }
    if (!decimal.test(value)) {
      this.nonNumeric++
      this.textLines.push(line)
      return
    }
    const n = Number(value)
    const [digits, exponent] = value.split(/[eE]/)
    if (value.length > 128 || !Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n)) ||
        (n === 0 && /[1-9]/.test(digits))) {
      this.nonNumeric++
      return '数值超出支持范围，未计入汇总'
    }
    this.numeric++
    this.min = Math.min(this.min, n)
    this.max = Math.max(this.max, n)
    if (n === 0) return
    const places = (digits.split('.')[1]?.length ?? 0) - Number(exponent ?? 0)
    if (places > this.scale) {
      this.total *= power(places - this.scale)
      this.scale = places
    }
    this.total += BigInt(digits.replace('.', '')) * power(this.scale - places)
  }

  report(name: string, index: number) {
    const { numeric, nonNumeric, missing, min, max } = this
    const sum = Number(this.total + 'e-' + this.scale)
    check(!Number.isInteger(sum) || Number.isSafeInteger(sum), 'CSV_SUM_OUT_OF_RANGE')
    return { index: index + 1, name, numeric, nonNumeric, missing,
      sum: numeric ? sum : null, average: numeric ? sum / numeric : null,
      min: numeric ? min : null, max: numeric ? max : null }
  }
}

function summary(text: string, args: ToolArgs) {
  const data = table(text, args, 10_000, 64)
  const stats = data.header.map(() => new Column())
  const warnings: { line: number, message: string, column?: number }[] = []
  let rows = 0, warningCount = 0
  function warn(line: number, message: string, column?: number) {
    warningCount++
    if (warnings.length < maxWarnings) warnings.push({ line, message, ...(column && { column }) })
  }
  for (const { line, cells, error } of data.rows) {
    if (error) { warn(line, error + '，已跳过整行'); continue }
    rows++
    cells.forEach((cell, i) => {
      const issue = stats[i].add(cell, line)
      if (issue) warn(line, issue, i + 1)
    })
  }
  const columns = stats.map((col, i) => {
    if (col.numeric) {
      for (const line of col.textLines) warn(line, '非数值，未计入该列汇总', i + 1)
    }
    return col.report(data.header[i], i)
  })
  warnings.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0))
  return { format: data.format, rows, skippedRows: data.rows.length - rows, columns, warnings, warningCount }
}

function markdown(text: string, args: ToolArgs) {
  const { header, rows, format } = table(text, args, 200, 32)
  const escape = (cell: string) => cell.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\|`\[\]*~]/g, '\\$&').replace(/\n/g, '<br>')
  const row = (cells: string[]) => '| ' + cells.map(escape).join(' | ') + ' |'
  const lines = [row(header), row(header.map(() => '---'))]
  for (const item of rows) {
    check(!item.error, 'TABLE_INVALID_ROW_LINE_' + item.line)
    lines.push(row(item.cells))
  }
  return { format, rows: rows.length, columns: header.length, markdown: lines.join('\n') }
}

// JSON.parse validates the grammar but silently keeps the last duplicate key.
// Inspect only string tokens and structural delimiters in the validated source.
function checkKeys(text: string) {
  const objects: Set<string>[] = []
  let depth = 0
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') {
      check(++depth <= 48, 'JSON_TOO_DEEP')
      if (token === '{') objects.push(new Set())
    } else if (token === '}' || token === ']') {
      depth--
      if (token === '}') objects.pop()
    } else if (token.endsWith(':')) {
      const name: string = JSON.parse(token.slice(0, -1))
      const seen = objects.at(-1)!
      check(!seen.has(name), 'JSON_DUPLICATE_KEY')
      seen.add(name)
    }
  }
}

function query(text: string, { pointer = '' }: ToolArgs) {
  check(typeof pointer === 'string' && fits(pointer, pointerLimit) &&
    (!pointer || pointer.startsWith('/')) && !/~(?![01])/.test(pointer), 'INVALID_JSON_POINTER')
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new InvalidData('INVALID_JSON') }
  checkKeys(text)
  for (const part of pointer.split('/').slice(1)) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(value)) check(/^(0|[1-9]\d*)$/.test(key), 'INVALID_ARRAY_INDEX')
    check(value !== null && typeof value === 'object' && Object.hasOwn(value, key), 'JSON_POINTER_NOT_FOUND')
    value = (value as Record<string, unknown>)[key]
  }
  return { pointer, value }
}

function dataTool(name: string, description: string, compute: (text: string, args: ToolArgs) => unknown): Tool {
  const maxBytes = name === 'json_query' ? 16_384 : 65_536
  const options = name === 'json_query'
    ? { pointer: { type: 'string', maxLength: pointerLimit, description: 'RFC 6901 指针，如 /items/0/name。省略或空串查询根值。' } }
    : {
      format: { type: 'string', enum: ['csv', 'tsv'], description: '逗号或制表符分隔，省略时按首行自动识别。' },
      header: { type: 'boolean', description: '默认首条非空记录为表头，无表头时设为 false。' },
    }
  return {
    service: 'maxfo.featured', bindingRef: 'maxfo.featured.' + name, name,
    version: '1.0.0', description, effect: 'read',
    inputSchema: {
      type: 'object', required: ['text'], additionalProperties: false,
      properties: { text: { type: 'string', minLength: 1, maxLength: textLimit }, ...options },
    },
    execute(args): ToolResponse {
      try {
        check(typeof args.text === 'string' && args.text.length && fits(args.text, textLimit), 'INVALID_SIZE')
        const output = compute(args.text, args)
        const result = JSON.stringify(output, (_, item) => {
          if (typeof item === 'number') {
            check(Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item)), 'NUMBER_OUT_OF_RANGE')
          }
          return item
        })
        check(Buffer.byteLength(result, 'utf8') <= maxBytes, 'OUTPUT_TOO_LARGE')
        return { output }
      } catch (error) {
        if (error instanceof InvalidData) return { outcome: 'not_started', code: error.message }
        throw error
      }
    },
  }
}

export function dataTools(): Tool[] {
  return [
    dataTool('csv_summary', 'CSV 数值汇总。按列统计数量、总和、平均值、最小值和最大值，列出缺失和异常行号。忽略空行，最多 10000 行、64 列，显示 20 条提示。CSV TSV summary sum average missing values.', summary),
    dataTool('json_query', 'JSON 指针查询。按 RFC 6901 定位字段或数组元素，不执行表达式。拒绝重名键和超过 48 层的文档，结果最多 16 KiB。JSON Pointer query lookup.', query),
    dataTool('table_to_markdown', '表格转 Markdown。CSV 或 TSV 转为 Markdown 表格，转义管道符和单元格换行。最多 200 行、32 列。Convert CSV TSV to Markdown table.', markdown),
  ]
}
