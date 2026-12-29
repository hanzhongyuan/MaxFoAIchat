import assert from 'node:assert/strict'
import { affectedTasks, type Task } from '../../tasks/index.ts'

function completed(id: string, extra: Partial<Task> = {}): Task {
  return { id, scopeId: 'project', workId: id, roundId: 'december', sourceId: 'owner', batchId: 'batch',
    assignee: 'writer', requirement: '核对销售额', revision: 1, assignmentRev: 1, inputRevision: 1,
    planVersion: 1, status: 'DONE', admitted: false, attempt: 1, waits: [], released: [], conditions: [],
    selections: [], progress: [], receipts: [], childrenToRun: [], createdAt: 10, updatedAt: 20,
    result: { ref: id, version: 'v1' }, ...extra }
}

export const cases = {
  '版本变化只影响使用该版本的任务': () => {
    const input = { sourceId: 'sheet', ref: 'sales', version: 'v1' }
    const old = completed('old', { inputVersions: [input] })
    const current = completed('current', { inputVersions: [{ ...input, version: 'v2' }] })
    assert.deepEqual(affectedTasks([old, current], [{ sourceId: 'sheet', version: 'v1' }]), ['old'])
    assert.deepEqual(affectedTasks([old, current], [{ sourceId: 'unrelated' }]), [])
  },
  '沿实际使用的结果传递影响，排除仅等待完成的任务': () => {
    const chart = completed('chart', { inputVersions: [{ sourceId: 'sheet', ref: 'sales', version: 'v2' }] })
    const report = completed('report', {
      dependencies: [{ taskId: 'chart', needsResult: true }],
      selections: [{ taskId: 'chart', outcome: 'DONE', result: chart.result }],
    })
    const notice = completed('notice', {
      dependencies: [{ taskId: 'chart', outcome: 'FINISHED' }],
      selections: [{ taskId: 'chart', outcome: 'DONE' }],
    })
    const result = affectedTasks([report, notice, chart], [{ sourceId: 'sheet' }])
    assert.deepEqual([...result].sort(), ['chart', 'report'])
  },
}
