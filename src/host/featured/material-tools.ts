import { sanitizeText } from '../../harness/copies/index.ts'
import type { Tool, ToolArgs, ToolExecutionContext, ToolResponse } from '../../harness/tools/index.ts'
import { dataTools, table } from './data.ts'

type Material = { text: string, version: string }
type Part = { start: number, value: object, nextColumn?: number }
const maxText = 200_000
const maxBytes = 16 * 1024
const summary = dataTools().find(tool => tool.name === 'csv_summary')!
const invalid = (): ToolResponse => ({outcome:'not_started', code:'INVALID_ARGUMENTS'})
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const integer = (v: unknown, max: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= max
const version = {type:'string', minLength:1, maxLength:256, description:'续读时填写上次返回的材料版本，防止跨版本拼接。'}
const pageOptions = {
  version,
  start:{type:'integer', minimum:1, maximum:maxText+1, description:'从 1 开始，续读使用上页 nextStart。'},
  limit:{type:'integer', minimum:1, maximum:50, description:'每页最多返回几条，默认 20。'},
}
const keyword = {type:'string', minLength:1, maxLength:256, pattern:'^[^\\r\\n]+$', description:'按原样匹配，区分大小写，不执行正则。'}

function accepts(name: string, args: ToolArgs, fields: ToolArgs) {
  if (Object.keys(args).some(key => !Object.hasOwn(fields, key))) return false
  const {start=1, limit=20, column, keyword, action='rows', format, header, version} = args
  if (!integer(start, maxText+1) || !integer(limit, 50)) return false
  if (version !== undefined && (typeof version !== 'string' || !version.trim() || version.length > 256)) return false
  if (name === 'material_table') {
    if (action !== 'rows' && action !== 'summary' && action !== 'filter') return false
    if (action === 'summary' && ('start' in args || 'limit' in args)) return false
    if (column !== undefined && (action !== 'filter' || !integer(column, 64))) return false
    if (format !== undefined && format !== 'csv' && format !== 'tsv') return false
    if (header !== undefined && typeof header !== 'boolean') return false
  } else if (column !== undefined && !integer(column, maxText + 1)) return false
  if (name !== 'material_find' && action !== 'filter') return keyword === undefined
  return typeof keyword === 'string' && !!keyword && !/[\r\n]/.test(keyword) && Array.from(keyword).length <= 256
}

function restricted(text: string) {
  if (sanitizeText(text, {source:'text'}).status !== 'complete') return true
  // A CSV credential column may have no key/value delimiter in its data rows.
  // Check each distinct heading once, including when reading the file as lines.
  const first = text.trimStart().split(/\r\n?|\n/u, 1)[0]
  for (const raw of new Set(first.split(/[,\t;]/u))) {
    const field = raw.trim().replace(/^"|"$/g, '')
    if (field && sanitizeText('x', {field}).status !== 'complete') return true
  }
  return false
}

function page(field: string, parts: Iterable<Part>, limit: number) {
  const items: object[] = []
  let bytes = 0
  for (const {start, value, nextColumn} of parts) {
    bytes += size(value) + 1
    if (items.length === limit || bytes > 12 * 1024) {
      if (!items.length) return {[field]:items, truncated:true, notice:'单条记录过长，请用 material_read 按行分段读取。'}
      return {[field]:items, truncated:true, nextStart:start, notice:'还有结果，请用 nextStart 和本次 version 续读。'}
    }
    items.push(value)
    if (nextColumn) return {[field]:items, truncated:true, nextStart:start, nextColumn,
      notice:'本行未读完，请按 nextStart、nextColumn 和本次 version 续读。'}
  }
  return {[field]:items, truncated:false}
}

function textPage(text: string, args: ToolArgs) {
  const lines = text.split(/\r\n?|\n/u)
  const {start=1, limit=20, column=1, keyword} = args as {start?:number, limit?:number, column?:number, keyword?:string}
  if (start > lines.length || column > Array.from(lines[start-1]).length + 1) {
    return {totalLines:lines.length, notice:'起始行或列超出材料范围，请核对位置。'}
  }
  function* parts(): Generator<Part> {
    for (let i = start - 1; i < lines.length; i++) {
      const line = i + 1, raw = lines[i]
      if (keyword !== undefined) {
        const hit = raw.indexOf(keyword)
        if (hit < 0) continue
        const chars = Array.from(raw), at = Array.from(raw.slice(0, hit)).length
        const from = Math.max(0, at - 100), to = at + Array.from(keyword).length + 100
        yield {start:line, value:{line, column:at+1, fromColumn:from+1,
          text:chars.slice(from, to).join(''), excerpt:from > 0 || chars.length > to}}
      } else {
        const from = line === start ? column - 1 : 0
        const chars = Array.from(raw), end = from + 2000
        yield {start:line, value:{line, column:from+1, text:chars.slice(from, end).join('')},
          ...(chars.length > end && {nextColumn:end+1})}
      }
    }
  }
  return {totalLines:lines.length, ...page(keyword === undefined ? 'lines' : 'matches', parts(), limit)}
}

async function tablePage(text: string, args: ToolArgs, ctx: ToolExecutionContext) {
  if (args.action === 'summary') {
    const result = await summary.execute({text, format:args.format, header:args.header}, ctx)
    if (!result.output || typeof result.output !== 'object') throw new Error('invalid table')
    const stats = result.output as {warningCount:number, warnings:unknown[]}
    return {...stats, truncated:stats.warningCount > stats.warnings.length,
      ...(stats.warningCount > stats.warnings.length && {notice:'已统计全部有效记录，只列出前 20 条异常。'})}
  }
  const {header, rows, format} = table(text, args, 10_000, 64)
  const {start=1, limit=20, column, keyword} = args as {start?:number, limit?:number, column?:number, keyword?:string}
  if (column && column > header.length) return {format, header, notice:'筛选列超出表格列数，请按表头顺序从 1 开始选择。'}
  const skipped = rows.filter(row => row.error).map(row => row.line)
  const matches = rows.flatMap(({line, cells, error}, index) => {
    if (error || (keyword !== undefined && !(column ? [cells[column-1]] : cells).some(cell => cell.includes(keyword)))) return []
    return [{start:index+1, value:{row:index+1, line, cells}}]
  })
  return {format, header, totalRows:rows.length, matchedRows:matches.length,
    skippedRows:skipped.length, skippedLines:skipped.slice(0, 20),
    ...page('rows', matches.filter(row => row.start >= start), limit)}
}

// The host owns the binding and rechecks it on every call. Never cache a
// material, read a path or accept a caller-supplied replacement for its text.
export function materialTools(read: (signal: AbortSignal) => Promise<Material | undefined>): Tool[] {
  function tool(name: string, description: string, properties: ToolArgs, required: string[]): Tool {
    const fields = {...pageOptions, ...properties}
    return {
      name, description, service:'maxfo.material', bindingRef:'maxfo.material.' + name, version:'1.0.0', effect:'read',
      inputSchema:{type:'object', properties:fields, required, additionalProperties:false},
      async execute(args, ctx) {
        if (!accepts(name, args, fields)) return invalid()
        ctx.signal.throwIfAborted()
        let material: Material | undefined
        try { material = await read(ctx.signal) }
        catch {
          ctx.signal.throwIfAborted()
          return {output:{available:false, notice:'无法核实材料或读取权限，请重新选择并授权本次材料。'}}
        }
        ctx.signal.throwIfAborted()
        if (!material?.text) return {output:{available:false, notice:'当前没有已授权的文字材料，请补充或重新选择附件。'}}
        const {text, version} = material
        if (!version?.trim() || version.length > 256 || sanitizeText(version).status !== 'complete') {
          return {output:{available:false, notice:'无法核实材料版本，请重新选择原件。'}}
        }
        if (args.version !== undefined && version !== args.version) {
          return {output:{available:false, version, notice:'材料版本已变化，请从新版重新读取，不要与旧版合并。'}}
        }
        if (text.length > maxText * 2 || (text.length > maxText && Array.from(text).length > maxText)) {
          return {output:{available:false, version, truncated:true, notice:'材料超过 20 万字，未读取或统计，请分段提供。'}}
        }
        if (!text.trim()) return {output:{available:false, version, notice:'材料只有空白字符，请提供有内容的文本。'}}
        if (restricted(text)) {
          return {output:{available:false, version, notice:'材料含有受限内容，请移除敏感字段后重新提供。'}}
        }
        try {
          const result = name === 'material_table' ? await tablePage(text, args, ctx) : textPage(text, args)
          ctx.signal.throwIfAborted()
          const output = {available:true, version, ...result}
          if (size(output) <= maxBytes) return {output}
          return {output:{version, truncated:true, notice:'结果过长，请改用 material_read 分段核对原文。'}}
        } catch {
          ctx.signal.throwIfAborted()
          return {output:{version, available:false, notice:'无法完整解析表格或统计超出范围。请核对分隔符、表头及数据，最多 10000 行、64 列。'}}
        }
      },
    }
  }
  return [
    tool('material_read', '按行读取本次已授权的附件或任务材料，无须提供正文或路径。行列从 1 开始，超长行用 nextStart 和 nextColumn 续读。Read material lines.',
      {column:{type:'integer', minimum:1, maximum:maxText+1, description:'首行的起始字符列，默认 1。'}}, []),
    tool('material_find', '在已授权材料中按关键词查找，返回命中行、首个匹配的列号及附近片段。按 nextStart 续查。Find in material.',
      {keyword}, ['keyword']),
    tool('material_table', '读取已授权的 CSV 或 TSV 材料。rows 按数据记录号分页，summary 统计全部有效行，filter 按 keyword 筛选。返回物理行号和版本。',
      {action:{type:'string', enum:['rows','summary','filter'], description:'默认 rows。summary 不接受分页参数。'},
        format:{type:'string', enum:['csv','tsv'], description:'省略时自动识别。'},
        header:{type:'boolean', description:'默认首条非空记录为表头，无表头时设为 false。'},
        column:{type:'integer', minimum:1, maximum:64, description:'仅用于 filter，从 1 开始，省略时搜索所有列。'}, keyword}, []),
  ]
}
