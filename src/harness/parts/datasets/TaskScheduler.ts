import assert from 'node:assert/strict'
import { TaskScheduler } from '../../tasks/index.ts'
import { projectOptions, round, task, withProjectStore } from './helpers/project.ts'

export const cases = {
  '等待验收的上游任务不能解锁后续步骤': () => withProjectStore(db => {
    const scheduler = new TaskScheduler(db, projectOptions())
    scheduler.dispatch(round(task('audit', { acceptance: true }),
      task('report', { dependencies: [{ taskId: 'audit' }] })))
    const ticket = scheduler.claim('audit', 'writer', 'run-audit')
    const submitted = scheduler.submit(ticket, { ref: 'checked', version: 'v1' })
    assert.equal(submitted.status, 'WAITING_ACCEPT')
    assert.throws(() => scheduler.claim('report', 'writer', 'early'))
    scheduler.accept('audit', 'owner', 'v1', 'review-ok')
    assert.equal(scheduler.claim('report', 'writer', 'run-report').taskId, 'report')
  }),
  '同一次派工不重复创建，冲突重放不能改写请求': () => withProjectStore(db => {
    const scheduler = new TaskScheduler(db, projectOptions())
    const first = scheduler.dispatch(round(task('audit')))
    assert.equal(scheduler.dispatch(round(task('audit'))).id, first.id)
    assert.throws(() => scheduler.dispatch(round(task('audit', { requirement: '修改底表' }))))
    const tasks = scheduler.list('owner')
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].requirement, '核对本月销售额')
  }),
}
