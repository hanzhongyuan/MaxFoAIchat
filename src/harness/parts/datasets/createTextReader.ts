import assert from 'node:assert/strict'
import { createTextReader } from '../../tools/index.ts'
import { executionContext } from './helpers/tools.ts'

export const cases = {
  '把工作区相对路径和任务上下文交给宿主': async () => {
    const ctx = executionContext()
    const paths: string[] = []
    const reader = createTextReader({ read(path, actual) {
      paths.push(path)
      assert.equal(actual.taskId, ctx.taskId)
      assert.equal(actual.actorId, ctx.actorId)
      return '样例'
    } })
    assert.equal(reader.effect, 'read')
    const result = await reader.execute({ path: 'reports/may.txt' }, ctx)
    assert.deepEqual(paths, ['reports/may.txt'])
    assert.equal(result.output, '样例')
  },
  '越界路径不能触发读取': async () => {
    let reads = 0
    const reader = createTextReader({ read() { reads++; return '未授权' } })
    for (const path of ['../other.txt', '/absolute.txt']) {
      const result = await reader.execute({ path }, executionContext())
      assert.equal(result.outcome, 'not_started')
      assert.equal(result.output, undefined)
    }
    assert.equal(reads, 0)
  },
  '按字节上限限制多字节内容': async () => {
    const reader = createTextReader({ maxBytes: 3, read: async () => '甲乙' })
    const result = await reader.execute({ path: 'sample.txt' }, executionContext())
    assert.equal(result.outcome, 'not_started')
    assert.equal(result.output, undefined)
  },
}
