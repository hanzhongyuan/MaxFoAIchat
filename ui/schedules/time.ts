import type { ScheduleView } from '../../src/shared/api.ts'

/** Show the schedule's original wall clock, including on a device in a different zone. */
export function scheduleTime(row: Pick<ScheduleView, 'timeZone'|'cadence'>, at: number) {
  return new Date(at).toLocaleString('zh-CN',{timeZone:row.timeZone,year:'numeric',month:'2-digit',day:'2-digit',
    weekday:row.cadence==='weekly'?'short':undefined,hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
}
