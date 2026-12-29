import assert from 'node:assert/strict'
import { GoalManager, TaskScheduler } from '../../tasks/index.ts'
import { projectOptions, task, withProjectStore } from './helpers/project.ts'

export const cases = {
  '缺期只报告，指定补做后每期只派工一次': () => withProjectStore(db => {
    const scheduler = new TaskScheduler(db, projectOptions())
    const goals = new GoalManager(db, scheduler, { now: () => 300 })
    goals.create({ id: 'periodic', requirement: '核对销售额', owner: 'owner', type: 'MAINTENANCE',
      criteria: ['amount'], autonomy: 3, cadence: { firstDue: 100, everyMs: 100 } })
    const schedule = { through: 200, plan: ({ id }: { id: string }) => [task('report-' + id)] }
    assert.equal(goals.catchUp('periodic', 'owner', schedule).missing.length, 2)
    assert.equal(scheduler.list('owner').length, 0)
    goals.catchUp('periodic', 'owner', { ...schedule, policy: 'all' })
    assert.equal(goals.catchUp('periodic', 'owner', { ...schedule, policy: 'all' }).dispatched.length, 0)
    assert.equal(scheduler.list('owner').length, 2)
  }),
  '已完成任务仍需逐项满足目标验收条件': () => withProjectStore(db => {
    const scheduler = new TaskScheduler(db, projectOptions())
    const goals = new GoalManager(db, scheduler, { now: () => 300 })
    goals.create({ id: 'report', requirement: '核对销售额与来源', owner: 'owner',
      type: 'ACHIEVEMENT', criteria: ['amount', 'source'], autonomy: 3 })
    goals.catchUp('report', 'owner', { plan: () => [task('audit')] })
    scheduler.submit(scheduler.claim('audit', 'writer', 'run'), { ref: 'report', version: '1' })
    const partial = goals.evaluate('report', 'owner', 'once', 1, [
      { id: 'a', criterion: 'amount', met: true, evidence: ['amount-v1'] },
    ])
    assert.deepEqual(partial.gaps, ['source'])
    assert.notEqual(goals.get('report', 'owner').status, 'DONE')
    goals.evaluate('report', 'owner', 'once', 1, [
      { id: 'b', criterion: 'source', met: true, evidence: ['source-v1'] },
    ])
    assert.equal(goals.get('report', 'owner').status, 'DONE')
  }),
}
