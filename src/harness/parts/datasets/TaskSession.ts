import assert from 'node:assert/strict'
import { Session, type Settings } from '../../tasks/session.ts'
import { dispatch } from '../../tasks/plan.ts'
import { round, task, withProjectStore } from './helpers/project.ts'

function settings(): Settings {
  return { scopeId: 'project', now: () => 100, authorize: access => access.actorId !== 'guest',
    capacity: 2, concurrency: 1, maxDepth: 5, maxPlanSize: 10, leaseMs: 1000,
    reserveAfterMs: 100, reserveForMs: 100 }
}

export const cases = {
  '新会话恢复已登记任务并按当前身份核对访问': () => withProjectStore(db => {
    db.transaction(() => dispatch(new Session(db, settings()), round(task('report'))))
    db.transaction(() => {
      const session = new Session(db, settings())
      assert.equal(session.task('report', 'owner', 'read').status, 'CONFIRMED')
      assert.throws(() => session.task('report', 'guest', 'read'))
      assert.equal(session.slots.occupied, 1)
      assert.equal(session.slots.free, 1)
    })
  }),
  '前置条件未满足时保留阻塞，取消上游后重新判断下游': () => withProjectStore(db => {
    db.transaction(() => {
      const session = new Session(db, settings())
      dispatch(session, round(task('source'), task('report', { dependencies: [{ taskId: 'source' }] })))
      assert.equal(session.task('report', 'owner', 'read').status, 'BLOCKED')
      session.cancel(session.task('source', 'owner', 'cancel'), 'withdrawn')
      session.reconcile()
      assert.equal(session.task('report', 'owner', 'read').status, 'SKIPPED')
      assert.equal(session.slots.free, 2)
    })
  }),
}
