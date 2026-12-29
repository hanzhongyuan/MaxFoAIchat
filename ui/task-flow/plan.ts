import type { ProjectView, TaskView } from '../../src/shared/api.ts'
import { taskReview, taskStatusLabel } from '../view.ts'

/** Current lifecycle, independent of the plan's original list position.
 * A stalled review or a returned draft must not advance to delivery. */
export function progress(task:TaskView,project:ProjectView) {
  const review=taskReview(task)
  const approval=task.plan?.status==='review' || task.blockers?.includes('计划待审批')
  const cancelled=task.status==='cancelled'
  const blocked=task.status==='failed' || review?.state==='blocked'
  const paused=project.status==='paused' || project.control?.paused
  const label=approval?'计划待审批':taskStatusLabel(task,project)
  const current={
    waiting:0,assigned:1,running:1,paused:1,awaitingReply:review?.state==='awaitingReply'?2:1,
    failed:1,submitted:2,accepted:3,delivered:4,cancelled:-1,
  }[task.status]
  const title=cancelled?'已取消':current===4?'已交付':paused?'项目暂停':
    task.status==='assigned' && !review?'待执行':task.status==='accepted' && !task.reason?'待交付':label
  const state=blocked?'error':paused||approval||['waiting','paused','awaitingReply','failed'].includes(task.status)||
    task.reason==='原交付待核对'?'wait':'active'
  return {
    title, cancelled,
    steps:['派工',review?.state==='revising'?'补做':'执行',project.managerReview?'管理员验收':'验收','交付']
      .map((name,i)=>({name,state:cancelled?'closed':i<current?'done':i===current?state:'future'})),
  }
}
