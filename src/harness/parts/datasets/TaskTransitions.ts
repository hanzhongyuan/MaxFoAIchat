import assert from 'node:assert/strict'
import { EventBus } from '../../../kernel/events/index.ts'
import type { Store } from '../../../kernel/store/index.ts'
import { TaskTransitions, TaskScheduler, type TaskTransition } from '../../tasks/index.ts'
import { projectOptions, round, task, withProjectStore } from './helpers/project.ts'

function setup(db: Store) {
  const events = new EventBus(db, { spaceId: 'account', authorize: () => true })
  events.start()
  events.openScope('project')
  events.subscribe({ scopeId: 'project', id: 'confirm', type: 'checkpoint', endpoint: 'confirm' })
  const scheduler = new TaskScheduler(db, projectOptions())
  scheduler.dispatch(round(task('report')))
  const transitions = new TaskTransitions(db, scheduler, events)
  const root = events.eventKey('host', 'start')
  const template: TaskTransition[][] = [[
    { kind: 'internal', from: 'checkpoint', to: 'finish', confirmer: 'confirm' },
    { kind: 'rework', from: 'checkpoint', to: 'revise', confirmer: 'confirm' },
  ]]
  return { events, transitions, root, template }
}

export const cases = {
  '执行人不能自批阶段，已登记的阶段数不能扩充': () => withProjectStore(db => {
    const { transitions, root, template } = setup(db)
    assert.throws(() => transitions.register('writer', 'report', root, template))
    const plan = transitions.register('owner', 'report', root, template)
    assert.equal(plan.steps.length, 1)
    assert.throws(() => transitions.register('owner', 'report', root, [...template, ...template]))
  }),
  '只允许预先登记的分支，重复决策不追加版本': () => withProjectStore(db => {
    const { events, transitions, root, template } = setup(db)
    const plan = transitions.register('owner', 'report', root, template)
    events.publish({ id: 'start', scopeId: 'project', source: 'host', type: 'checkpoint', data: null })
    const choice = { taskId: 'report', revision: 1, expectedPlanRev: plan.planRev, segment: 0,
      kind: 'rework' as const, evidence: 'returned' }
    assert.throws(() => transitions.select('owner', { ...choice, kind: 'split' }))
    const updated = transitions.select('owner', choice)
    assert.equal(updated.steps[0].to, 'revise')
    assert.ok(updated.planRev > plan.planRev)
    assert.equal(transitions.select('owner', choice).planRev, updated.planRev)
  }),
}
