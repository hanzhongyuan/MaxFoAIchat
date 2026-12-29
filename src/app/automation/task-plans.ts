import type { TaskPlanView } from '../../shared/api.ts'
import { affectedTasks, type ProjectGroup } from '../projects/index.ts'
import type { Detail } from './contracts.ts'

type Links = Pick<Detail, 'previousTask' | 'successor'>

// Full goals and decisions are already available once on the project. Keep
// the repeated per-task labels small when a long plan has many parallel steps.
const labelOf = (text: string) => text.length <= 160 ? text : Array.from(text).slice(0, 156).join('') + '…'

// Changes follow the persisted event sequence. Clocks can tie or go backwards on
// handoff. An execution trace, delivery receipt or similar title cannot prove a replan.
export function taskPlans(group: ProjectGroup, details: ReadonlyMap<string, Links>) {
  const tasks = new Map(group.tasks.map(task => [task.id, task]))
  const plans = new Map(group.plans.map(plan => [plan.id, plan]))
  const views = new Map<string, TaskPlanView>()
  for (const plan of group.plans) {
    const { id, title, status, goalVersion, publishedAt, taskIds } = plan
    taskIds.forEach((taskId, index) => {
      const task = tasks.get(taskId)
      if (!task || task.planId !== id) return
      const link = details.get(taskId)
      const previous = link?.previousTask
      const next = link?.successor
      views.set(taskId, {
        id, title: labelOf(title), status, goalVersion, publishedAt, position: index + 1, size: taskIds.length,
        attempt: task.attempt, changes: [],
        ...(previous && details.get(previous)?.successor === taskId && { previousTaskId: previous }),
        ...(next && details.get(next)?.previousTask === taskId && { successorTaskId: next }),
      })
    })
  }

  // Several proposals can be resolved together. Reproduce the affected set of
  // each decision, including dependent work, only for plans already then in force.
  const decisions = Map.groupBy(group.goals.filter(g => g.decision), g => g.decision!.version)
  let goalVersion = 1
  const retired = new Set<string>()
  const retiring = new Set<string>()
  const reassignments = new Map<string, number>()
  for (const event of group.events) {
    const { kind, taskId, at, ref, text } = event
    // decideGoal retires affected tasks immediately before recording the
    // decision. Include this decision on their charts, exclude later ones.
    if (retiring.size && kind !== 'retired' && kind !== 'collaboration-ended' && kind !== 'goal-decision') {
      for (const id of retiring) retired.add(id)
      retiring.clear()
    }
    if (kind === 'goal-decision') {
      const proposals = decisions.get(++goalVersion)
      if (!proposals?.length) continue
      const scope = proposals.every(g => g.affected) ? proposals.flatMap(g => g.affected!) : undefined
      const goal = proposals[0].decision!.goal
      for (const id of affectedTasks(group, scope)) {
        const view = views.get(id)
        if (!view || view.goalVersion >= goalVersion || retired.has(id)) continue
        // publish() captures the goal as the criterion when a step has no custom criterion.
        const step = plans.get(view.id)?.steps[view.position - 1]
        const before = decisions.get(goalVersion - 1)?.[0].decision?.goal ??
          (step && step.criteria === undefined ? tasks.get(id)?.criteria : undefined)
        const label = '目标 v' + (goalVersion - 1) + ' → v' + goalVersion
        const delta = before === goal ? '沿用「' + labelOf(goal) + '」' :
          (before ? '由「' + labelOf(before) + '」' : '') + '调整为「' + labelOf(goal) + '」'
        view.changes.push({ kind: 'goal', at, text: label + ' · ' + delta })
      }
      for (const id of retiring) retired.add(id)
      retiring.clear()
      continue
    }
    if (ref && (kind === 'plan' || kind === 'plan-approved' || kind === 'plan-rejected')) {
      for (const id of plans.get(ref)?.taskIds ?? []) {
        const view = views.get(id)
        if (!view) continue
        if (kind !== 'plan') view.changes.push({ kind: 'plan', at, text })
        else if (view.previousTaskId) {
          const original = views.get(view.previousTaskId)
          const prior = tasks.get(view.previousTaskId)
          if (!prior || !original) continue
          const originalInputs = new Set(prior.dependsOn)
          const changed = tasks.get(id)!.dependsOn.filter(input => !originalInputs.has(input))
          const update = changed.length ? '已更新 ' + changed.length + ' 项前置成果。' : ''
          original.changes.push({ kind: 'revision', at, text: '已另建修订任务，保留原记录。' + update })
          view.changes.push({ kind: 'revision', at, text: '由原任务修订而来。' + update })
        }
      }
      continue
    }
    if (!taskId) continue
    const view = views.get(taskId)
    if (!view) continue
    if (kind === 'reassigned') {
      const task = tasks.get(taskId)!
      const index = reassignments.get(taskId) ?? 0
      const from = task.previousAssignees[index]
      const to = task.previousAssignees[index + 1] ?? task.assigneeId
      view.changes.push({ kind: 'reassign', at, text, from, to })
      reassignments.set(taskId, index + 1)
    } else if (kind === 'retired') {
      view.changes.push({ kind: 'cancel', at, text })
      retiring.add(taskId)
    } else if (kind === 'revision' || kind === 'input-withdrawn') {
      view.changes.push({ kind: 'rework', at, text })
    } else if (kind === 'correction-required' || kind === 'edited-request') {
      view.changes.push({ kind: 'revision', at, text })
    }
  }
  return views
}
