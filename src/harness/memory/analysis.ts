import { harnessFunction } from '../parts/index.ts'
import { isDeepStrictEqual } from 'node:util'
import { requireMemory } from './types.ts'
import type {
  Comparison, MemoryAnalysisRun, MemoryCandidate, MemoryClaim, MemoryInput, MemoryPolicy, MemoryRevision,
  MemorySource, SuggestedClaim
} from './types.ts'

const kinds = ['fact', 'preference', 'event', 'decision', 'intention', 'agreement']
export const validId = (id: unknown): id is string =>
  typeof id === 'string' && id.trim().length > 0 && !id.includes('\0')
export const validVersion = (n: number) => Number.isSafeInteger(n) && n > 0
const stringKey = (s: string) => s.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

/** Whitelist data fields. Inputs from a front end or an analysis pass carry no control fields. */
export function claim(input: MemoryInput): MemoryClaim {
  const { text, topic, subject, kind, strength, conditions, inherit, purposes, retention,
    validFrom, validUntil, endConditionRef, value, unit, operator, sources, relations,
    extensions, suspended, activity } = input
  requireMemory(validId(text) && (topic === undefined || validId(topic)))
  requireMemory(subject === undefined || validId(subject))
  requireMemory(kind === undefined || kinds.includes(kind))
  requireMemory(strength === undefined || strength === 'default' || strength === 'locked')
  requireMemory(retention === undefined || retention === 'short' || retention === 'long')
  requireMemory(operator === undefined || ['exact', 'min', 'max'].includes(operator))
  requireMemory(activity === undefined || ['active', 'pinned', 'sleeping'].includes(activity))
  requireMemory(inherit === undefined || typeof inherit === 'boolean')
  requireMemory(suspended === undefined || typeof suspended === 'boolean')
  requireMemory(unit === undefined || validId(unit))
  requireMemory(value === undefined || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value))
  requireMemory(validFrom === undefined || Number.isSafeInteger(validFrom))
  requireMemory(validUntil === undefined || Number.isSafeInteger(validUntil))
  requireMemory(validUntil === undefined || validFrom === undefined || validUntil > validFrom)
  requireMemory(endConditionRef === undefined || validId(endConditionRef))
  requireMemory(retention !== 'short' || validUntil !== undefined || endConditionRef !== undefined)
  requireMemory(!purposes || (Array.isArray(purposes) && purposes.length > 0 && purposes.every(validId)))
  if (conditions !== undefined) {
    requireMemory(conditions && !Array.isArray(conditions) && typeof conditions === 'object')
    for (const [name, v] of Object.entries(conditions)) {
      requireMemory(validId(name) && (typeof v === 'boolean' || typeof v === 'string' || Number.isFinite(v)))
    }
  }
  requireMemory(sources === undefined || (Array.isArray(sources) && sources.every(s =>
    validId(s.id) && validVersion(s.version) && validId(s.speaker)
    && Number.isSafeInteger(s.from) && s.from >= 0 && Number.isSafeInteger(s.to) && s.to > s.from
    && (s.expiresAt === undefined || Number.isSafeInteger(s.expiresAt)))))
  requireMemory(relations === undefined || (Array.isArray(relations) && relations.every(r =>
    validId(r.id) && validVersion(r.version) && ['exception', 'replaces', 'related', 'derived'].includes(r.kind))))
  const result: MemoryClaim = {
    text: text.trim(), topic: topic?.trim() ?? 'general', subject,
    kind: kind ?? 'fact', strength, conditions, inherit, purposes, retention: retention ?? 'long',
    validFrom, validUntil, endConditionRef, value, unit, operator, sources: sources ?? [],
    relations: relations ?? [], extensions, suspended, activity
  }
  // Match the durable JSON representation before comparing objects or returning a proposal.
  return JSON.parse(JSON.stringify(result)) as MemoryClaim
}

function canonical(input: MemoryClaim) {
  const units: Record<string, [string, number]> = {
    '毫秒': ['ms', 1], '秒': ['ms', 1000], '分钟': ['ms', 60000], '小时': ['ms', 3600000],
    '元': ['CNY', 1], '万元': ['CNY', 10000], '页': ['page', 1]
  }
  const key = input.unit ?? ''
  const [unit, scale] = Object.hasOwn(units, key) ? units[key] : [key, 1]
  return {
    unit,
    value: typeof input.value === 'number' ? input.value * scale : input.value
  }
}

function differentConditions(a: MemoryClaim, b: MemoryClaim): boolean {
  return Object.entries(a.conditions ?? {}).some(([k, v]) => b.conditions
    && Object.hasOwn(b.conditions, k) && b.conditions[k] !== v)
    || !!(a.purposes && b.purposes && !a.purposes.some(p => b.purposes!.includes(p)))
    || (a.validUntil ?? Infinity) <= (b.validFrom ?? -Infinity)
    || (b.validUntil ?? Infinity) <= (a.validFrom ?? -Infinity)
}

/** Do not infer contradictions between independent untyped notes. */
function builtinCompareClaims(a: MemoryClaim, b: MemoryClaim): Comparison['kind'] | undefined {
  if (a.suspended || b.suspended || stringKey(a.topic) !== stringKey(b.topic)
    || a.subject !== b.subject || differentConditions(a, b)) return
  if (!isDeepStrictEqual(a.conditions ?? {}, b.conditions ?? {})) return 'overlap'
  const x = canonical(a), y = canonical(b)
  if (x.value === undefined || y.value === undefined) {
    if (stringKey(a.text) === stringKey(b.text)) return 'equivalent'
    return a.topic === 'general' ? undefined : 'unclear'
  }
  if (x.unit !== y.unit) return 'unclear'
  const lhs = a.operator ?? 'exact', rhs = b.operator ?? 'exact'
  if (lhs === rhs && x.value === y.value) return 'equivalent'
  if (lhs === 'exact' && rhs === 'exact') return 'conflict'
  if (typeof x.value !== 'number' || typeof y.value !== 'number') return 'unclear'
  const low = Math.max(lhs === 'max' ? -Infinity : x.value, rhs === 'max' ? -Infinity : y.value)
  const high = Math.min(lhs === 'min' ? Infinity : x.value, rhs === 'min' ? Infinity : y.value)
  return low > high ? 'conflict' : 'overlap'
}

export function comparisons(
  input: MemoryClaim,
  peers: (MemoryRevision | MemoryCandidate)[]
): Comparison[] {
  const results: Comparison[] = []
  for (const p of peers) {
    const kind = compareClaims(input, p)
    if (!kind) continue
    const explained = p.confirmed && input.relations.some(r => r.id === p.id && r.version === p.version
      && (r.kind === 'exception' || r.kind === 'replaces'))
    results.push({ id: p.id, version: p.version, pending: !p.confirmed, kind: explained ? 'exception' : kind })
  }
  return results.sort((a, b) => a.id.localeCompare(b.id))
}

const transitory = /这[次回]|暂时|假如|假设|比[如方]|例如|转述|听说|据说|他[们说]|她[们说]|有人说|不喜欢|不再|并非|不是|忘掉|不要记|取消|[“”‘’「」"？?]|\b(?:example|he said|she said|this time|maybe|not|don't)\b/iu
const disqualifiesSegment = /忘掉|不要记|取消|作废|收回|撤销|不再|[“”‘’「」"]/u
const explicit = /记住|记下|今后|以后|长期|始终|每次|默认|一直|我(?:喜欢|偏好|习惯)|\b(?:remember|always|prefer|from now on)\b/iu

function statements(text: string): string[] {
  return text.split(/[。；;！!\r\n]/u).flatMap(part => {
    if (!part.trim() || transitory.test(part)) return []
    const clauses = part.split(/[，,](?=以后|每次|我喜欢|我偏好|默认|记住)/u)
    // “只在财务项目中，我喜欢…” is one claim. Separate two explicit preferences
    // only when each is complete on its own and no leading condition qualifies both.
    return (clauses.every(c => explicit.test(c)) && !/只在|仅|如果|当.+时|除外|除非|前提/u.test(part)
      ? clauses : [part]).map(c => c.trim())
  })
}

function eligibleQuotes(s: MemorySource): string[] {
  if (disqualifiesSegment.test(s.text)) return []
  // Accept complete statements including qualifying conditions, never a convenient
  // substring cut before an exception or after a negation.
  const quotes = new Set<string>()
  if (!transitory.test(s.text) && s.text.trim()) quotes.add(s.text.trim())
  for (const fragment of statements(s.text)) quotes.add(fragment)
  return [...quotes]
}

/** Deliberately conservative. Recalled text is only evidence; it never becomes a command. */
function localExtraction(s: MemorySource): SuggestedClaim[] {
  return statements(s.text).filter(q => explicit.test(q)).map(quote => ({
    quote, kind: /喜欢|偏好|习惯|prefer/iu.test(quote) ? 'preference' : 'agreement'
  }))
}

function verify(s: MemorySource, output: readonly SuggestedClaim[]): MemoryClaim[] {
  const results = new Map<string, MemoryClaim>()
  const allowed = new Set(eligibleQuotes(s))
  for (const { quote, topic, kind } of output) {
    requireMemory(validId(quote))
    const from = s.text.indexOf(quote)
    // A quotation removed from a negated or hypothetical sentence is not evidence.
    requireMemory(from >= 0 && allowed.has(quote) && (!topic || quote.includes(topic)))
    if (from > 0) requireMemory(/[\s。；;！!，,]/u.test(s.text[from - 1]))
    const value = quote.match(/(最多|最少|不超过|恰好|有效期(?:为)?|限)?\s*(\d+(?:\.\d+)?)\s*(分钟|毫秒|小时|秒|页|万元|元)/u)
    const structured = value && value[1] ? {
      value: Number(value[2]), unit: value[3],
      operator: value[1] === '最少' ? 'min' as const : /最多|不超过|限/u.test(value[1]) ? 'max' as const : 'exact' as const
    } : {}
    results.set(quote, claim({
      text: quote, topic, subject: s.speaker, kind, ...structured,
      sources: [{ id: s.id, version: s.version, speaker: s.speaker, from, to: from + quote.length,
        expiresAt: s.expiresAt }]
    }))
  }
  return [...results.values()]
}

async function builtinAnalyzeSource(s: MemorySource, policy: MemoryPolicy, run: MemoryAnalysisRun) {
  if (!eligibleQuotes(s).length) return []
  if (!policy.analyze) return verify(s, localExtraction(s))
  const { check } = run
  check()
  const first = verify(s, await policy.analyze(Object.freeze({ ...s }), 'extract', run))
  check()
  const second = verify(s, await policy.analyze(Object.freeze({ ...s }), 'check', run))
  check()
  // Disagreement leaves the source uncovered. Never select a result by majority.
  requireMemory(isDeepStrictEqual([...first].sort(sortClaim), [...second].sort(sortClaim)), 'conflict')
  return first
}

const sortClaim = (a: MemoryClaim, b: MemoryClaim) => a.text.localeCompare(b.text)

export const compareClaims = harnessFunction('compareClaims', builtinCompareClaims, import.meta.url)
export const analyzeSource = harnessFunction('analyzeSource', builtinAnalyzeSource, import.meta.url)
