import assert from 'node:assert/strict'
import { rankTools } from '../../tools/retrieval.ts'

export const cases = {
  '空目录不产生候选': () => {
    assert.deepEqual(rankTools([], 'search'), [])
  },
  '自定义工具标识只返回目录中存在的引用且不重复': () => {
    const entries = [
      { id: 'ref-a', name: 'search', description: 'search reports', service: 'office', effect: 'read' },
      { id: 'ref-b', name: 'search', description: 'search notes', service: 'notes', effect: 'read' },
    ] as const
    const ids = rankTools(entries, 'search', undefined, row => row.id)
    assert.ok(Array.isArray(ids) && ids.length > 0)
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(ids.every(id => entries.some(entry => entry.id === id)))
  },
  '默认以目录位置作为引用': () => {
    const entry = { name: 'lookup', description: 'lookup', service: 'index', effect: 'read' } as const
    assert.deepEqual(rankTools([entry], 'lookup'), ['0'])
  },
}
