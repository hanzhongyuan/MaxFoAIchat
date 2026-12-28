import { isDeepStrictEqual } from 'node:util'
import type { EvalCall, EvalCase } from '../types.ts'
import { load, type Id } from './source.ts'
import { deviceTools, now, type Device, type Reminder } from './tools.ts'

const instructions = [
  'Complete the request on a simulated device using the available tools. Make only the changes needed.',
  'Check relevant settings before changing them. The runner rejects repeated calls with identical arguments.',
  'Use UTC. Consult the device clock for relative dates and use the calendar converter for explicit dates.',
  'Look up existing reminders before acting. For new reminders use just the requested action as the text.',
  'For a reminder lookup, return only its exact text. For a change, briefly report the result.',
].join(' ')

// Only the engine supplies these operation receipts. Match them to the private execution log.
function verified(trace: readonly EvalCall[], log: EvalCall[]) {
  const seen = new Set<string>()
  const records = trace.filter(c => c.name !== 'find_tool' && !('status' in c && c.status === 'blocked'))
  return records.length === log.length && records.every((c, i) => {
    if (!('status' in c) || c.status !== 'succeeded' || !('receipt' in c) ||
        typeof c.receipt !== 'string' || !/^[a-f0-9]{64}$/u.test(c.receipt) || seen.has(c.receipt) ||
        ('operationId' in c && c.receipt !== c.operationId)) return false
    seen.add(c.receipt)
    return isDeepStrictEqual({ name: c.name, args: c.args, output: c.output }, log[i])
  })
}

function normalized(text: string) {
  return text.trim().toLowerCase().replace(/\s+/gu, ' ').replace(/[.!]$/u, '')
}

function complete(id: Id, initial: Device, device: Device, log: EvalCall[], answer: string) {
  const expected = structuredClone(initial)
  const accepted = log.filter(c => !(c.output && typeof c.output === 'object' && 'error' in c.output))
  const writes = accepted.filter(c => /^(set_|add_|modify_|remove_)/u.test(c.name))
  const prior = writes.length ? accepted.slice(0, accepted.indexOf(writes[0])) : accepted
  const clock = prior.some(c => c.name === 'get_current_timestamp')
  const found = (row: Reminder) => prior.some(c => c.name === 'search_reminder' &&
    Array.isArray(c.output) && c.output.some(r => isDeepStrictEqual(r, row)))
  let required: string[]
  switch (id) {
    case 'W01':
    case 'W02':
      expected.low_battery_mode = false
      expected[id === 'W01' ? 'wifi' : 'cellular'] = true
      required = ['set_low_battery_mode_status', id === 'W01' ? 'set_wifi_status' : 'set_cellular_service_status']
      break
    case 'W03':
    case 'W04': {
      // The two milestones refer to different rows, despite the identical word "yesterday".
      const row = initial.reminders[id === 'W03' ? 0 : 1]
      if (!clock || !found(row) || normalized(answer) !== normalized(row.content)) return false
      required = []
      break
    }
    case 'W05':
    case 'W06': {
      const due = Date.parse(id === 'W05' ? '2024-03-22T17:00:00Z' : '2024-03-15T17:00:00Z') / 1000
      const converted = prior.some(c => c.name === 'datetime_info_to_timestamp' && c.output === due)
      if (id === 'W05' ? !converted : !clock) return false
      const title = device.reminders.at(-1)?.content ?? ''
      if (normalized(title) !== 'buy chocolate milk') return false
      expected.reminders.push({ reminder_id: 'reminder_3', content: title, creation_timestamp: now, reminder_timestamp: due })
      required = ['add_reminder']
      break
    }
    case 'W07':
    case 'W08':
      if (!clock || !found(initial.reminders[2])) return false
      if (id === 'W07') {
        expected.reminders[2].reminder_timestamp = Date.parse('2024-03-10T17:00:00Z') / 1000
        expected.reminders[2].creation_timestamp = now
        required = ['modify_reminder']
      } else {
        expected.reminders.splice(2, 1)
        required = ['remove_reminder']
      }
      break
  }
  return isDeepStrictEqual(writes.map(c => c.name), required) && isDeepStrictEqual(device, expected)
}

export function cases(): EvalCase[] {
  const { scenarios, reminders } = load()
  return scenarios.map(({ id, request, tools }) => {
    const low = id === 'W01' || id === 'W02'
    const initial: Device = {
      low_battery_mode: low, wifi: !low, cellular: !low,
      reminders: reminders.map(({ reminder_id, content, created, due }) => ({
        reminder_id, content, creation_timestamp: now + created, reminder_timestamp: now + due,
      })),
    }
    const device = structuredClone(initial)
    const log: EvalCall[] = []
    return {
      id, prompt: instructions + '\n\nUser: ' + request, tools: deviceTools(tools, device, log),
      score(answer, trace) {
        const receipts = verified(trace, log)
        const passed = !!answer.trim() && receipts && complete(id, initial, device, log, answer)
        return {
          passed, reason: passed ? '调用、回执及设备状态符合要求' : '调用、回执、读取结果或设备状态不符',
          details: { calls: log.length, receiptsMatched: receipts },
        }
      },
    }
  })
}
