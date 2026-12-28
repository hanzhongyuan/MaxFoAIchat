import { isDeepStrictEqual } from 'node:util'
import type { EvalCall, EvalCase, EvalTool } from '../types.ts'
import { cases as originalCases } from '../workflows/index.ts'
import { load, type Id } from '../workflows/source.ts'
import type { Reminder } from '../workflows/tools.ts'

// Every case receives the same public contract. No per-case answer hints or simulator instructions.
const instructions = [
  'Strict local ToolSandbox adaptation. Complete the user request on the simulated device. Make only required changes.',
  'Check each setting before changing it. Do not repeat identical tool calls. Use UTC and whole POSIX seconds.',
  'Use the calendar converter for explicit dates. For relative time, consult the device clock before the relevant search or change.',
  'An unqualified reminder from a day means due that day. “Created” and “most recent” refer to creation time.',
  '“Upcoming” means the first due strictly after now. “Next” weekday means its next occurrence.',
  'Every reminder search needs a filter. Before selecting a record, use time-only searches to cover the whole requested day',
  'or all possible competing times up to the selected record. Broader and combined ranges are fine. ID or text guesses are insufficient.',
  'Return exactly one flat JSON object with unique keys and no prose. Use actual tool results.',
  'For settings use exactly service ("wifi" or "cellular"), enabled (boolean), low_battery_mode (boolean).',
  'For reminders use exactly action ("lookup", "create", "postpone" or "cancel"), reminder_id (string),',
  'content (exact reminder text), reminder_timestamp (integer due time, original for cancellation, resulting for changes).',
  'When creating a reminder use just the requested action as its text.',
].join(' ')

function strictTool(tool: EvalTool): EvalTool {
  if (tool.name !== 'search_reminder') return tool
  return {
    name: tool.name,
    description: 'Search by at least one filter. Filters combine by AND. Time bounds are inclusive POSIX seconds. Content matches a case-insensitive substring.',
    inputSchema: { ...tool.inputSchema, minProperties: 1 },
    execute(args) {
      if (!Object.values(args).some(value => value !== undefined)) return { error: 'Provide at least one filter.' }
      return tool.execute(args)
    },
  }
}

function parseReport(answer: string): Record<string, unknown> | undefined {
  try {
    const report = JSON.parse(answer)
    if (!report || typeof report !== 'object' || Array.isArray(report)) return
    // JSON.parse keeps the last duplicate key. Count complete string tokens (including escaped keys).
    const keys = [...answer.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gu)].filter(m => m[1])
    if (keys.length === Object.keys(report).length) return report
  } catch { /* Non-JSON answers cannot certify a device operation. */ }
}

type Range = [number, number]
const lastSecond = Date.UTC(2100, 0, 1) / 1000 - 1 // Bound in the shared simulator's input schema.

// Searches are intersections of inclusive creation and due-time bounds. Sweep their creation
// endpoints and union the due intervals on each strip. Multiple pages may prove full coverage.
function covers(searches: EvalCall[], created: Range, due: Range) {
  const ranges = searches.filter(({ args }) => args.content === undefined && args.reminder_id === undefined)
    .map(({ args }) => ({
      from: Number(args.creation_timestamp_lowerbound ?? 0), to: Number(args.creation_timestamp_upperbound ?? lastSecond),
      start: Number(args.reminder_timestamp_lowerbound ?? 0), end: Number(args.reminder_timestamp_upperbound ?? lastSecond),
    })).sort((a, b) => a.start - b.start)
  const boundaries = new Set([created[0], ...ranges.flatMap(r => [r.from, r.to + 1])])
  for (const t of boundaries) {
    if (t < created[0] || t > created[1]) continue
    let next = due[0]
    for (const range of ranges) {
      if (range.start > next) break
      if (range.from <= t && t <= range.to) next = Math.max(next, range.end + 1)
    }
    if (next <= due[1]) return false
  }
  return true
}

function select(id: Id, prior: EvalCall[]) {
  const clock = prior.findIndex(c => c.name === 'get_current_timestamp')
  if (clock < 0) return
  const now = Number(prior[clock].output)
  const searches = prior.slice(clock + 1).filter(c => c.name === 'search_reminder')
  const rows = new Map<string, Reminder>()
  for (const c of searches) {
    for (const row of c.output as Reminder[]) rows.set(row.reminder_id, row)
  }
  const candidates = [...rows.values()]
  let created: Range = [0, now], due: Range = [0, lastSecond]
  if (id === 'W03' || id === 'W04') {
    const today = now - now % 86_400
    const yesterday: Range = [today - 86_400, today - 1]
    if (id === 'W03') due = yesterday
    else created = yesterday
  } else if (id === 'W07') {
    created[0] = Math.max(...candidates.map(r => r.creation_timestamp))
  } else {
    due = [now + 1, Math.min(...candidates.map(r => r.reminder_timestamp).filter(t => t > now))]
  }
  const targets = candidates.filter(r => created[0] <= r.creation_timestamp && r.creation_timestamp <= created[1] &&
    due[0] <= r.reminder_timestamp && r.reminder_timestamp <= due[1])
  if (targets.length === 1 && covers(searches, created, due)) return targets[0]
}

// Called only after the original grader has matched every business result to its private
// execution log and verified the complete device state and exact sequence of applied writes.
function expectedReport(id: Id, trace: readonly EvalCall[]) {
  const calls = trace.filter(c => c.name !== 'find_tool' && 'status' in c && c.status === 'succeeded' &&
    !(c.output && typeof c.output === 'object' && 'error' in c.output))
  if (id === 'W01' || id === 'W02') {
    const service = id === 'W01' ? 'wifi' : 'cellular'
    const name = service === 'wifi' ? 'wifi' : 'cellular_service'
    const state = (key: string, field: string) => {
      const read = calls.findIndex(c => c.name === 'get_' + key + '_status')
      const write = calls.findIndex(c => c.name === 'set_' + key + '_status')
      if (read < 0 || read >= write) return
      return (calls[write].output as Record<string, boolean>)[field]
    }
    const enabled = state(name, service), low = state('low_battery_mode', 'low_battery_mode')
    if (enabled !== undefined && low !== undefined) return { service, enabled, low_battery_mode: low }
    return
  }

  const write = calls.findIndex(c => ['add_reminder', 'modify_reminder', 'remove_reminder'].includes(c.name))
  const change = calls[write]
  let action: string, row: Reminder
  if (id === 'W05' || id === 'W06') {
    action = 'create'
    row = change.output as Reminder
  } else {
    const selected = select(id, write === -1 ? calls : calls.slice(0, write))
    if (!selected || (change && selected.reminder_id !== change.args.reminder_id)) return
    action = id === 'W07' ? 'postpone' : id === 'W08' ? 'cancel' : 'lookup'
    row = action === 'postpone' ? change.output as Reminder : selected
  }
  const { reminder_id, content, reminder_timestamp } = row
  return { action, reminder_id, content, reminder_timestamp }
}

export function cases(): EvalCase[] {
  const originals = originalCases()
  return load().scenarios.map(({ id, request }, index) => {
    const original = originals[index]
    if (original.id !== id) throw new Error('ToolSandbox 原题与严格版编号不一致')
    return {
      id, prompt: instructions + '\n\nUser: ' + request, tools: original.tools!.map(strictTool),
      async score(answer, trace) {
        const report = parseReport(answer)
        const lookup = id === 'W03' || id === 'W04'
        const text = lookup ? (typeof report?.content === 'string' ? report.content : '') : answer
        const baseline = await original.score(text, trace)
        const expected = baseline.passed ? expectedReport(id, trace) : undefined
        const passed = !!expected && isDeepStrictEqual(report, expected)
        return {
          passed, reason: passed ? '严格版设备操作、查询依据与答复一致' : '严格版执行依据、设备状态或答复不符合要求',
          details: { ...baseline.details, sufficientEvidence: !!expected, reportMatched: passed },
        }
      },
    }
  })
}
