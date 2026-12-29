import assert from 'node:assert/strict'
import { TaskReviewer, TaskScheduler } from '../../tasks/index.ts'
import { projectOptions, round, task, withProjectStore } from './helpers/project.ts'

export const cases = {
  '未超过指定阈值时不调用模型': () => withProjectStore(async db => {
    const scheduler = new TaskScheduler(db, projectOptions())
    const reviewer = new TaskReviewer(db, scheduler, { threshold: 2 })
    scheduler.dispatch(round(task('a'), task('b')))
    let calls = 0
    const reports = await reviewer.review('owner', 'december', async () => {
      calls++
      return { suspects: ['a'], reason: '重复' }
    })
    assert.equal(calls, 0)
    assert.equal(reports.length, 0)
  }),
  '超过阈值后对同组仅核查一次，报告不冻结任务': () => withProjectStore(async db => {
    const scheduler = new TaskScheduler(db, projectOptions())
    const reviewer = new TaskReviewer(db, scheduler, { threshold: 1 })
    scheduler.dispatch(round(task('a'), task('b')))
    let calls = 0
    const model = async () => {
      calls++
      return { suspects: ['b'], reason: '疑似重复' }
    }
    const reports = await reviewer.review('owner', 'december', model)
    assert.equal(reports.length, 1)
    assert.deepEqual(reports[0].suspects, ['b'])
    await reviewer.review('owner', 'december', model)
    assert.equal(calls, 1)
    assert.equal(scheduler.ready('writer').length, 2)
  }),
}
