import { Ajv2020 } from 'ajv/dist/2020.js'
import type { EvalCall, EvalTool } from '../types.ts'

export const now = Date.parse('2024-03-09T12:00:00Z') / 1000
export interface Reminder {
  reminder_id: string
  content: string
  creation_timestamp: number
  reminder_timestamp: number
}
export interface Device {
  low_battery_mode: boolean
  wifi: boolean
  cellular: boolean
  reminders: Reminder[]
}

type Args = Record<string, unknown>
const ajv = new Ajv2020({ strict: true, ownProperties: true })
const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum })
const timestamp = integer(0, 4_102_444_799) // 1970–2099 in whole UTC seconds.
const delta = integer(-1_000_000, 1_000_000)
const reminder_id = { type: 'string', minLength: 1, maxLength: 64 }
const content = { type: 'string', pattern: '\\S', maxLength: 256 }
const on = { type: 'boolean' }

function define(description: string, properties: Args = {}, required = Object.keys(properties)) {
  const inputSchema = { type: 'object', properties, required, additionalProperties: false }
  return { description, inputSchema, validate: ajv.compile(inputSchema) }
}

const definitions = {
  get_wifi_status: define('Check whether Wi-Fi is enabled.'),
  set_wifi_status: define('Enable or disable Wi-Fi.', { on }),
  get_cellular_service_status: define('Check whether cellular service is enabled.'),
  set_cellular_service_status: define('Enable or disable cellular service.', { on }),
  get_low_battery_mode_status: define('Check whether low battery mode is enabled.'),
  set_low_battery_mode_status: define('Toggle low battery mode. When on, it disables wireless services.', { on }),
  get_current_timestamp: define('Return the simulated current POSIX timestamp in seconds.'),
  timestamp_to_datetime_info: define('Convert POSIX seconds to UTC date and time. ISO weekdays start at 1 on Monday.', { timestamp }),
  datetime_info_to_timestamp: define('Convert a valid UTC date and 24-hour time to POSIX seconds.', {
    year: integer(1970, 2099), month: integer(1, 12), day: integer(1, 31),
    hour: integer(0, 23), minute: integer(0, 59), second: integer(0, 59),
  }),
  shift_timestamp: define('Add signed time intervals to POSIX seconds. Omitted intervals are zero.', {
    timestamp, weeks: delta, days: delta, hours: delta, minutes: delta, seconds: delta,
  }, ['timestamp']),
  search_reminder: define('List reminders. Optional filters combine by AND. Bounds are inclusive POSIX seconds. Content matches a case-insensitive substring.', {
    reminder_id, content, creation_timestamp_lowerbound: timestamp, creation_timestamp_upperbound: timestamp,
    reminder_timestamp_lowerbound: timestamp, reminder_timestamp_upperbound: timestamp,
  }, []),
  add_reminder: define('Create one reminder. Use the action as content and POSIX seconds for its due time.', {
    content, reminder_timestamp: timestamp,
  }),
  modify_reminder: define('Update content or due time in POSIX seconds by ID. Resets the creation timestamp.', {
    reminder_id, content, reminder_timestamp: timestamp,
  }, ['reminder_id']),
  remove_reminder: define('Cancel one reminder by ID.', { reminder_id }),
}

function matches(r: Reminder, args: Args) {
  return (args.reminder_id === undefined || r.reminder_id === args.reminder_id) &&
    (args.content === undefined || r.content.toLowerCase().includes(String(args.content).toLowerCase())) &&
    r.creation_timestamp >= Number(args.creation_timestamp_lowerbound ?? 0) &&
    r.creation_timestamp <= Number(args.creation_timestamp_upperbound ?? Infinity) &&
    r.reminder_timestamp >= Number(args.reminder_timestamp_lowerbound ?? 0) &&
    r.reminder_timestamp <= Number(args.reminder_timestamp_upperbound ?? Infinity)
}

function apply(device: Device, name: keyof typeof definitions, args: Args) {
  const rows = device.reminders
  switch (name) {
    case 'get_wifi_status': return device.wifi
    case 'get_cellular_service_status': return device.cellular
    case 'get_low_battery_mode_status': return device.low_battery_mode
    case 'set_wifi_status':
    case 'set_cellular_service_status':
    case 'set_low_battery_mode_status': {
      const field = name === 'set_wifi_status' ? 'wifi' : name === 'set_cellular_service_status' ? 'cellular' : 'low_battery_mode'
      if (device[field] === args.on) return { error: 'Setting already in requested state.' }
      if (field !== 'low_battery_mode' && args.on && device.low_battery_mode) {
        return { error: 'Wireless services cannot be enabled in low battery mode.' }
      }
      device[field] = Boolean(args.on)
      if (device.low_battery_mode) device.wifi = device.cellular = false
      return { [field]: device[field] }
    }
    case 'get_current_timestamp': return now
    case 'timestamp_to_datetime_info': {
      const t = new Date(Number(args.timestamp) * 1000)
      return {
        year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate(),
        hour: t.getUTCHours(), minute: t.getUTCMinutes(), second: t.getUTCSeconds(), isoweekday: t.getUTCDay() || 7,
      }
    }
    case 'datetime_info_to_timestamp': {
      const { year, month, day, hour, minute, second } = args as Record<string, number>
      const t = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
      return t.getUTCDate() === day ? t.getTime() / 1000 : { error: 'Invalid calendar date.' }
    }
    case 'shift_timestamp': {
      const { timestamp: t, weeks = 0, days = 0, hours = 0, minutes = 0, seconds = 0 } = args as Record<string, number>
      const shifted = t + (weeks * 7 + days) * 86_400 + hours * 3600 + minutes * 60 + seconds
      return shifted >= 0 && shifted <= timestamp.maximum ? shifted : { error: 'Timestamp out of range.' }
    }
    case 'search_reminder': return rows.filter(r => matches(r, args))
    case 'add_reminder': {
      const row = { reminder_id: 'reminder_' + rows.length, content: String(args.content),
        creation_timestamp: now, reminder_timestamp: Number(args.reminder_timestamp) }
      rows.push(row)
      return row
    }
    case 'modify_reminder':
    case 'remove_reminder': {
      const index = rows.findIndex(r => r.reminder_id === args.reminder_id)
      if (index === -1) return { error: 'Unknown reminder ID.' }
      if (name === 'remove_reminder') return { removed: rows.splice(index, 1)[0].reminder_id }
      if (args.content === undefined && args.reminder_timestamp === undefined) return { error: 'No update provided.' }
      const row = rows[index]
      if (args.content !== undefined) row.content = String(args.content)
      if (args.reminder_timestamp !== undefined) row.reminder_timestamp = Number(args.reminder_timestamp)
      row.creation_timestamp = now
      return row
    }
  }
}

export function deviceTools(names: string[], device: Device, log: EvalCall[]): EvalTool[] {
  return names.map(name => {
    if (!Object.hasOwn(definitions, name)) throw new Error('未知的 ToolSandbox 工具')
    const key = name as keyof typeof definitions
    const { description, inputSchema, validate } = definitions[key]
    return {
      name, description, inputSchema: structuredClone(inputSchema),
      execute(args) {
        const output = validate(args) ? apply(device, key, args) : { error: 'Invalid tool arguments.' }
        // Preserve the state at call time, independently of any subsequent mutation or caller.
        log.push(structuredClone({ name, args, output }))
        return structuredClone(output)
      },
    }
  })
}
