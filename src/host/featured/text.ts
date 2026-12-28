import type { Tool, ToolArgs, ToolResponse } from '../../harness/tools/index.ts'

const maxText = 200_000
const maxBytes = 64 * 1024
const maxCells = 1_000_000
const maxChanges = 500
const newline = /\r\n?|\n/
const split = (value: string) => value ? value.split(newline) : []
const fail = (code: string): ToolResponse => ({ outcome: 'not_started', code })
const size = (data: unknown) => Buffer.byteLength(JSON.stringify(data))
const result = (output: unknown): ToolResponse => size(output) <= maxBytes ? { output } : fail('TEXT_OUTPUT_LIMIT')

// JSON Schema maxLength counts Unicode code points. Keep the same limits on a direct call.
function bounded(value: unknown, max = maxText): value is string {
  return typeof value === 'string' && (value.length <= max ||
    (value.length <= 2 * max && Array.from(value).length <= max))
}
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}
function numbered(lines: string[], from: number, to: number) {
  return lines.slice(from, to).map((text, index) => ({line: from + index + 1, text}))
}

/** Never split a line, a Unicode character or a match across pages. */
function page(field: 'lines' | 'matches', rows: Iterable<{line: number}>, totalLines: number, limit: number) {
  const items = []
  let remaining = maxBytes - 128
  for (const row of rows) {
    remaining -= size(row) + 1
    if (items.length === limit || remaining < 0) {
      return items.length ? result({totalLines, [field]: items, nextLine: row.line}) : fail('TEXT_OUTPUT_LIMIT')
    }
    items.push(row)
  }
  return result({totalLines, [field]: items})
}

function readLines({text, startLine = 1, endLine}: ToolArgs) {
  if (!bounded(text)) return fail('INVALID_TEXT')
  const lines = split(text)
  if (!integer(startLine, 1, lines.length || 1) ||
    (endLine !== undefined && !integer(endLine, startLine, maxText + 1))) return fail('INVALID_LINE_RANGE')
  const last = Math.min(endLine ?? lines.length, startLine + 200)
  return page('lines', numbered(lines, startLine - 1, last), lines.length, 200)
}

function* matching(lines: string[], query: string, start: number, context: number) {
  for (let i = start; i < lines.length; i++) {
    const text = lines[i]
    const found = text.indexOf(query)
    if (found === -1) continue
    yield {
      line: i + 1, column: Array.from(text.slice(0, found)).length + 1, text,
      before: numbered(lines, Math.max(0, i - context), i),
      after: numbered(lines, i + 1, i + 1 + context),
    }
  }
}

function searchText({text, query, context = 1, startLine = 1, limit = 50}: ToolArgs) {
  if (!bounded(text) || !bounded(query, 4096) || !query || newline.test(query)) return fail('INVALID_SEARCH_TEXT')
  if (!integer(context, 0, 3) || !integer(limit, 1, 50)) return fail('INVALID_SEARCH_LIMIT')
  const lines = split(text)
  if (!integer(startLine, 1, lines.length || 1)) return fail('INVALID_LINE_RANGE')
  return page('matches', matching(lines, query, startLine - 1, context), lines.length, limit)
}

function diffText({text, newText}: ToolArgs) {
  if (!bounded(text) || !bounded(newText)) return fail('INVALID_TEXT')
  const a = split(text), b = split(newText)
  let prefix = 0, endA = a.length, endB = b.length
  while (prefix < endA && prefix < endB && a[prefix] === b[prefix]) prefix++
  while (endA > prefix && endB > prefix && a[endA - 1] === b[endB - 1]) { endA--; endB-- }

  // Only the changed middle enters the longest common subsequence table.
  // Its maximum common length is <= sqrt(maxCells), so 16 bits suffice.
  const n = endA - prefix, m = endB - prefix
  if (n * m > maxCells) return fail('DIFF_TOO_COMPLEX')
  if (Math.abs(n - m) > maxChanges) return fail('TEXT_OUTPUT_LIMIT')
  const width = m + 1
  const lengths = new Uint16Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const k = i * width + j
      lengths[k] = a[prefix + i] === b[prefix + j]
        ? 1 + lengths[k + width + 1] : Math.max(lengths[k + width], lengths[k + 1])
    }
  }
  const removed = n - lengths[0], added = m - lengths[0]
  if (removed + added > maxChanges) return fail('TEXT_OUTPUT_LIMIT')
  const changes = []
  let i = 0, j = 0
  while (i < n || j < m) {
    const k = i * width + j
    if (i < n && j < m && a[prefix + i] === b[prefix + j]) { i++; j++ }
    else if (j === m || (i < n && lengths[k + width] >= lengths[k + 1])) {
      changes.push({kind: 'remove', oldLine: prefix + i + 1, text: a[prefix + i]})
      i++
    } else {
      changes.push({kind: 'add', newLine: prefix + j + 1, text: b[prefix + j]})
      j++
    }
  }
  return result({added, removed, changes, lineEndingsOnly: !changes.length && text !== newText})
}

function replacePreview({text, match, replacement, startLine, endLine = startLine}: ToolArgs) {
  if (!bounded(text) || !bounded(replacement) ||
    (match !== undefined && (!bounded(match) || !match))) return fail('INVALID_REPLACEMENT')
  if (match === undefined && startLine === undefined) return fail('MISSING_TARGET')
  let from = 0, to = text.length
  if (startLine !== undefined || endLine !== undefined) {
    const lines = split(text)
    if (!integer(startLine, 1, lines.length) || !integer(endLine, startLine, lines.length)) {
      return fail('INVALID_LINE_RANGE')
    }
    // Keep the exact original separators outside the selection, including mixed CRLF/LF.
    let offset = 0
    for (let i = 1; i <= endLine; i++) {
      if (i === startLine) from = offset
      to = offset + lines[i - 1].length
      offset = to + (text.startsWith('\r\n', to) ? 2 : 1)
    }
  }
  if (match !== undefined) {
    const scope = text.slice(from, to)
    const index = scope.indexOf(match)
    if (index < 0) return fail('MATCH_NOT_FOUND')
    // Advance just one code unit so overlapping candidates are ambiguous too.
    if (scope.indexOf(match, index + 1) >= 0) return fail('AMBIGUOUS_MATCH')
    from += index
    to = from + match.length
  }
  const preview = text.slice(0, from) + replacement + text.slice(to)
  return result({preview, changed: preview !== text})
}

export function textTools(): Tool[] {
  const text = {type: 'string', maxLength: maxText}
  const line = {type: 'integer', minimum: 1, maximum: maxText + 1}
  function tool(name: string, description: string, properties: ToolArgs, required: string[],
    execute: Tool['execute'], constraints: ToolArgs = {}): Tool {
    return {
      name, description, service: 'maxfo.featured', bindingRef: 'maxfo.featured.' + name,
      version: '1.0.0', effect: 'read', execute,
      inputSchema: {type: 'object', properties: {text, ...properties}, required: ['text', ...required],
        additionalProperties: false, ...constraints},
    }
  }
  return [
    tool('read_lines', '按行读取文本并显示行号。行号从 1 开始，包含首尾，默认从首行读取，每页最多 200 行，按 nextLine 续读。Read numbered lines.',
      {startLine: line, endLine: line}, [], readLines),
    tool('search_text', '字面搜索单行文本，区分大小写，不执行正则。每个命中行返回首个匹配的行列号及上下文，默认前后各一行，按 nextLine 续查。Literal search grep context.',
      {query: {type: 'string', minLength: 1, maxLength: 4096, pattern: '^[^\\r\\n]+$'},
        context: {type: 'integer', minimum: 0, maximum: 3}, startLine: line,
        limit: {type: 'integer', minimum: 1, maximum: 50}}, ['query'], searchText),
    tool('diff_text', '文本对比，按行列出原文 text 删除和新版 newText 新增的行号及内容。最多 500 处增删，跨度过大请分段。Compare line diff additions deletions.',
      {newText: text}, ['newText'], diffText),
    tool('replace_preview', '替换预览，不写文件。指定唯一原文 match 或从 1 开始的行范围 startLine 到 endLine（默认单行）。同时提供则仅在范围内精确匹配，歧义时拒绝。Exact replace preview.',
      {match: {...text, minLength: 1}, replacement: text, startLine: line, endLine: line},
      ['replacement'], replacePreview, {
        anyOf: [{properties: {match: {}}, required: ['match']}, {properties: {startLine: {}}, required: ['startLine']}],
        dependentRequired: {endLine: ['startLine']},
      }),
  ]
}
