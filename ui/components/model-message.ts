// A display-only subset. The source message stays untouched for search, copying and revision.
type Alignment = 'left' | 'center' | 'right'
type Block =
  | { kind: 'literal' | 'paragraph', text: string }
  | { kind: 'heading', level: number, text: string }
  | { kind: 'list', start?: number, items: string[] }
  | { kind: 'code', language: string, text: string }
  | { kind: 'table', header: string[], align: Alignment[], rows: string[][] }

type Span = string | { kind: 'code', text: string } | { kind: 'strong', content: Span[] }

// Limit nesting to code inside strong. Never interpret links, HTML, images or attributes.
const tokens = /\\[|_*`]|``[^`\n]+(?:`[^`\n]+)*``|`[^`\n]+`|\*\*(?!\s)[^*\n]+(?<!\s)\*\*|(?<!\w)__(?!\s)[^_\n]+(?<!\s)__(?!\w)/g
export function modelSpans(text: string, bold = true): Span[] {
  const result: Span[] = []
  let at = 0
  for (const match of text.matchAll(tokens)) {
    const value = match[0]
    if (match.index > at) result.push(text.slice(at, match.index))
    if (value.startsWith('\\')) result.push(value[1])
    else if (value.startsWith('`')) {
      const width = value.startsWith('``') ? 2 : 1
      result.push({kind:'code', text:value.slice(width, -width)})
    } else if (bold) result.push({kind:'strong', content:modelSpans(value.slice(2,-2), false)})
    else result.push(value)
    at = match.index + value.length
  }
  if (at < text.length) result.push(text.slice(at))
  return result
}

// The outer pipes are optional. An escaped pipe or a pipe in code belongs to its cell.
function cells(line: string) {
  const value = line.trim()
  const parts: string[] = []
  let at = 0
  for (const match of value.matchAll(/\\[\\|`]|``[^`\n]+(?:`[^`\n]+)*``|`[^`\n]+`|\|/g)) {
    if (match[0] !== '|') continue
    if (match.index) parts.push(value.slice(at, match.index).trim().replaceAll('\\|','|'))
    at = match.index + 1
  }
  if (at && at < value.length) parts.push(value.slice(at).trim().replaceAll('\\|','|'))
  return parts
}
function tableAt(lines: string[], at: number) {
  const divider = lines[at+1]
  if (!divider?.includes('|') || !lines[at].includes('|')) return
  const separators = cells(divider)
  if (!separators.length || !separators.every(s=>/^:?-+:?$/.test(s))) return
  const header = cells(lines[at])
  if (header.length !== separators.length) return
  const align = separators.map((s): Alignment => !s.endsWith(':') ? 'left' : s.startsWith(':') ? 'center' : 'right')
  const rows: string[][] = []
  for (let i = at+2; i < lines.length && lines[i].includes('|'); i++) {
    const row = cells(lines[i])
    // Do not truncate an unexpected column or shift the remaining rows.
    if (row.length !== header.length) break
    rows.push(row)
  }
  return {kind:'table' as const, header, align, rows}
}

const item = /^ {0,3}(?:[-+*]|(\d{1,9})[.)])[ \t]+(\S.*)$/
const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/
export function modelBlocks(text: string): Block[] {
  // Task drafts can be several megabytes. Keep oversized or markup-heavy documents
  // readable as selectable text without creating a component for every marker.
  if (text.length > 256_000 || (text.match(/\r\n|[\r\n|*_`]/g)?.length ?? 0) > 16_384) {
    return [{kind:'literal', text}]
  }
  const lines = text.replace(/\r\n?/g,'\n').split('\n')
  const blocks: Block[] = []
  const paragraph: string[] = []
  function flush() {
    if (paragraph.length) blocks.push({kind:'paragraph', text:paragraph.join('\n')})
    paragraph.length=0
  }
  for (let i=0; i<lines.length;) {
    const line = lines[i]
    if (!line.trim()) { flush(); i++; continue }
    const open = fence.exec(line)
    if (open) {
      flush()
      const start = ++i
      while (i < lines.length) {
        const close = fence.exec(lines[i])
        if (close && close[1].startsWith(open[1]) && !close[2].trim()) break
        i++
      }
      blocks.push({kind:'code', language:open[2].trim(), text:lines.slice(start,i).join('\n')})
      if (i < lines.length) i++
      continue
    }
    const table = tableAt(lines,i)
    if (table) {
      flush()
      blocks.push(table)
      i += table.rows.length+2
      continue
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line)
    if (heading) {
      flush()
      blocks.push({kind:'heading', level:heading[1].length, text:heading[2].trimEnd().replace(/(?<=[ \t])#+$/,'').trimEnd()})
      i++
      continue
    }
    const first = item.exec(line)
    if (first) {
      flush()
      const start = first[1] === undefined ? undefined : Number(first[1])
      const items = [first[2]]
      i++
      while (i < lines.length) {
        const next = item.exec(lines[i])
        if (!next || (next[1] === undefined) !== (start === undefined)) break
        items.push(next[2])
        i++
      }
      blocks.push({kind:'list', start, items})
      continue
    }
    paragraph.push(line)
    i++
  }
  flush()
  return blocks
}
