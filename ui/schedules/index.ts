import type { AppState } from '../../src/shared/api.ts'
import { nameFor } from '../view.ts'
import { scheduleTime } from './time.ts'

export { default as ScheduleEntry } from './ScheduleEntry.vue'
export { scheduleTime }

/** Identical reports may be scheduled in several groups. Keep the host checklist intact. */
export function scheduleLabel(state: AppState, item: {groupId:string,id:string,label:string}) {
  const group = state.conversations.find(c=>c.id===item.groupId)
  const row = state.projects.find(p=>p.conversationId===item.groupId)?.schedules?.find(s=>s.id===item.id)
  const groupLabel = '周期任务 · '+(group?.title || item.groupId)
  if (!row) return groupLabel+'\n'+item.label
  return groupLabel+' · '+nameFor(state,row.assigneeId)+'\n'+item.label+
    '\n首次 · '+scheduleTime(row,row.firstAt)+'（'+row.timeZone+'）'
}
