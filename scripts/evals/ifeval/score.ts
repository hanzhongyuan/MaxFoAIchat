import type { EvalScore } from '../types.ts'
import type { Sample } from './data.ts'

// Python str.strip / re's Unicode whitespace includes the four information separators.
function strip(value: string, chars = /[\p{White_Space}\x1c-\x1f]/u) {
  let start = 0
  let end = value.length
  while (start < end && chars.test(value[start])) start++
  while (start < end && chars.test(value[end - 1])) end--
  return value.slice(start, end)
}

function bullets(value: string) {
  const lines = value.split('\n').map(line => line.replace(/^[\p{White_Space}\x1c-\x1f]+/u, ''))
  let count = lines.filter(line => line.startsWith('-')).length
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('*') || line.startsWith('**')) continue
    if (line.length === 1) {
      // Upstream's [^*] may consume LF. The following line then belongs to the same star match.
      if (i === lines.length - 1) continue
      i++
    }
    count++
  }
  return count
}

function highlights(value: string) {
  let count = 0
  for (const pattern of [/\*([^*\n]*)\*/g, /\*\*([^*\n]*)\*\*/g]) {
    for (const match of value.matchAll(pattern)) if (strip(match[1])) count++
  }
  return count
}

function twoResponses(value: string) {
  const parts = value.split('******').map(part => strip(part))
  if (!parts[0]) parts.shift()
  if (!parts.at(-1)) parts.pop()
  return parts.length === 2 && parts.every(Boolean) && parts[0] !== parts[1]
}

function compare(actual: number, relation: unknown, threshold: unknown) {
  if (typeof threshold !== 'number') throw new Error('IFEval 缺少数值参数')
  switch (relation) {
    case 'at least': return { actual, passed: actual >= threshold }
    case 'less than': return { actual, passed: actual < threshold }
    case 'exactly': return { actual, passed: actual === threshold }
    default: throw new Error('IFEval 不支持此比较条件')
  }
}

// All selected keywords are literal ASCII words. Match substrings, including Python IGNORECASE variants.
function folded(value: string) {
  return value.replace(/[İı]/g, 'i').replace(/ſ/g, 's').toLowerCase()
}

function check(id: string, params: Record<string, unknown>, value: string) {
  switch (id) {
    case 'punctuation:no_comma':
      return { passed: !value.includes(',') }
    case 'combination:two_responses':
      return { passed: twoResponses(value) }
    case 'detectable_content:postscript':
      if (params.postscript_marker !== 'P.P.S') throw new Error('IFEval 不支持此附言标记')
      return { passed: /p\.[\p{White_Space}\x1c-\x1f]?p\.[\p{White_Space}\x1c-\x1f]?s/u.test(value.toLowerCase()) }
    case 'detectable_format:number_bullet_lists':
      return compare(bullets(value), 'exactly', params.num_bullets)
    case 'length_constraints:number_words':
      return compare(value.match(/[\p{L}\p{N}_]+/gu)?.length ?? 0, params.relation, params.num_words)
    case 'detectable_format:number_highlighted_sections':
      return compare(highlights(value), 'at least', params.num_highlights)
    case 'keywords:frequency':
      if (typeof params.keyword !== 'string' || !params.keyword) throw new Error('IFEval 缺少词频参数')
      return compare(folded(value).split(folded(params.keyword)).length - 1, params.relation, params.frequency)
    case 'keywords:existence': {
      if (!Array.isArray(params.keywords) || !params.keywords.length) throw new Error('IFEval 缺少关键词')
      const text = folded(value)
      return { passed: params.keywords.every(keyword => text.includes(folded(keyword))) }
    }
    case 'startend:quotation': {
      const text = strip(value)
      return { passed: text.length > 1 && text.startsWith('"') && text.endsWith('"') }
    }
    case 'startend:end_checker': {
      if (typeof params.end_phrase !== 'string') throw new Error('IFEval 缺少结束语')
      const text = strip(strip(value), /"/).toLowerCase()
      return { passed: text.endsWith(strip(params.end_phrase).toLowerCase()) }
    }
    default: throw new Error('未实现的 IFEval 规则 ' + id)
  }
}

export function strictScore(sample: Sample, answer: string): EvalScore {
  if (!sample.instruction_id_list.length || sample.instruction_id_list.length !== sample.kwargs.length) {
    throw new Error('IFEval 规则与参数不匹配')
  }
  const nonempty = Boolean(strip(answer))
  const checks = sample.instruction_id_list.map((id, index) => {
    const params = sample.kwargs[index]
    const result = check(id, params, answer)
    return { id, params: structuredClone(params), ...result, passed: nonempty && result.passed }
  })
  const failed = checks.flatMap((item, i) => item.passed ? [] : [String(i + 1) + '. ' + item.id])
  return {
    passed: failed.length === 0,
    reason: !nonempty ? '回答为空' : failed.length ? '未通过 ' + failed.join('、') : checks.length + ' 项指令均通过',
    details: { key: sample.key, checks }
  }
}
