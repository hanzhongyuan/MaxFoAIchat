import assert from 'node:assert/strict'
import { TaskGraph } from '../../tasks/graph.ts'
import type { Task } from '../../tasks/contracts.ts'
import { task } from './helpers/project.ts'

function node(id: string, options: Partial<Task> = {}): Task {
  return { ...task(id), scopeId: 'project', workId: id, roundId: 'december', sourceId: 'owner',
    batchId: 'batch', revision: 1, assignmentRev: 1, inputRevision: 1, planVersion: 1,
    status: 'BLOCKED', admitted: false, attempt: 0, waits: [], released: [], conditions: [],
    selections: [], progress: [], receipts: [], childrenToRun: [], createdAt: 1, updatedAt: 1, ...options }
}

export const cases = {
  '计算依赖时区分有效、待核对与失效的上游成果': () => {
    const source = node('sheet', { status: 'DONE', result: { ref: 'sales', version: '2' } })
    const report = node('report', { dependencies: [{ taskId: source.id, needsResult: true }] })
    const graph = new TaskGraph(new Map([[report.id, report], [source.id, source]]), 4)
    assert.equal(graph.evaluate(report, () => 'pending').state, 'pending')
    assert.equal(graph.evaluate(report, () => 'invalid').state, 'impossible')
    const ready = graph.evaluate(report, () => 'valid')
    assert.equal(ready.state, 'ready')
    assert.equal(ready.selections[0].taskId, source.id)
    assert.deepEqual(ready.selections[0].result, source.result)
  },
  '拒绝循环依赖和不存在的前置任务': () => {
    const a = node('a', { dependencies: [{ taskId: 'b' }] })
    const b = node('b', { dependencies: [{ taskId: 'a' }] })
    assert.throws(() => new TaskGraph(new Map([['a', a], ['b', b]]), 4))
    assert.throws(() => new TaskGraph(new Map([['a', a]]), 4))
  },
}
