import type { ScheduleView } from '../../src/shared/api.ts'

const day = 86_400_000
const end = Date.UTC(9999,0,1)

/** A fixed numeric offset does not follow a city's calendar. Some Intl
 * implementations accept offsets alongside named zones, so filter them out. */
function calendar(value: string) {
  const name = value.trim()
  if (name.length > 128 || !/^[a-z][a-z0-9_+\/-]*$/i.test(name)) return
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone:name, year:'numeric', month:'2-digit', day:'2-digit',
      hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23',
    })
  } catch { return }
}

export function scheduleZone(value: string) {
  return calendar(value)?.resolvedOptions().timeZone
}

/** Resolve a minute on the selected wall clock without using the device zone.
 * A gap has no matching instant. A repeated time has two, earlier one first. */
export function firstDispatches(value: string, timeZone: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return
  const target = Date.parse(value + 'Z')
  // Allow a date just across the UTC day boundary before checking host limits.
  if (!(target > -day && target < end+day) || new Date(target).toISOString().slice(0,16) !== value) return
  const clock = calendar(timeZone)
  if (!clock) return
  const wall = (at:number) => {
    const p = Object.fromEntries(clock.formatToParts(at).map(part=>[part.type,Number(part.value)]))
    return Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second)
  }
  // Probe both sides of a transition, including half-hour and full-day changes.
  const offsets = new Set([target-day,target,target+day].map(at=>wall(at)-at))
  const matches = [...offsets].map(offset=>target-offset).filter(at=>wall(at)===target).sort((a,b)=>a-b)
  const instants = matches.filter(at=>at>0 && at<end)
  if (matches.length && !instants.length) return
  return instants.map(at=>{
    const offset = target-at
    const hms = new Date(Math.abs(offset)).toISOString().slice(11,offset%60_000?19:16)
    return {at, offset:'UTC'+(offset<0?'-':'+')+hms}
  })
}

/** Show the schedule's original wall clock, including on a device in a different zone. */
export function scheduleTime(row: Pick<ScheduleView, 'timeZone'|'cadence'>, at: number) {
  return new Date(at).toLocaleString('zh-CN',{timeZone:row.timeZone,year:'numeric',month:'2-digit',day:'2-digit',
    weekday:row.cadence==='weekly'?'short':undefined,hour:'2-digit',minute:'2-digit',hourCycle:'h23',
    timeZoneName:'longOffset'}).replace('GMT','UTC')
}
