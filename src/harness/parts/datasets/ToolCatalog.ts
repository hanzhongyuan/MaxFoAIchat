import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { ToolCatalog } from '../../tools/index.ts'
import { sampleTool } from './helpers/tools.ts'

const ctx = { actorId: 'writer', taskId: 'report', runId: 'run', main: true }

export const cases = {
  '目录只公开已获授权的摘要并且不执行工具': () => {
    const store = new SqliteStore()
    try {
      let executions = 0
      const execute = () => { executions++; return { output: 1 } }
      const catalog = new ToolCatalog(store, { authorize: (_, tool) => tool.name === 'visible' })
      const visible = catalog.register(sampleTool('visible', execute))
      const hidden = catalog.register(sampleTool('hidden', execute))
      const rows = catalog.search(ctx, '')
      assert.deepEqual(rows.map(row => row.ref), [visible])
      assert.equal('inputSchema' in rows[0], false)
      assert.throws(() => catalog.load(ctx, hidden))
      assert.equal(executions, 0)
    } finally { store.close() }
  },
  '选择按任务隔离且撤销授权后不能继续加载': () => {
    const store = new SqliteStore()
    try {
      let permitted = true
      const catalog = new ToolCatalog(store, { authorize: () => permitted })
      const ref = catalog.register(sampleTool('lookup', () => ({ output: 1 })))
      assert.equal(catalog.load(ctx, ref).ref, ref)
      assert.deepEqual(catalog.selected(ctx).map(item => item.ref), [ref])
      assert.deepEqual(catalog.selected({ ...ctx, taskId: 'different' }), [])
      permitted = false
      assert.deepEqual(catalog.selected(ctx), [])
      assert.throws(() => catalog.load(ctx, ref))
    } finally { store.close() }
  },
}
