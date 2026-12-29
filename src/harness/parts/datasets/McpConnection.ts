import assert from 'node:assert/strict'
import { Connection } from '../../mcp/transport.ts'
import { context, fixture, service } from './helpers/mcp.ts'

const noop = () => {}

export const cases = {
  '握手后识别服务端能力并能正常关闭': async () => {
    const link = new Connection(structuredClone(service), fixture(), noop)
    try {
      await link.start(context, noop)
      assert.equal(link.active, true)
      assert.equal(link.supports('tools'), true)
      assert.equal(link.supports('prompts'), false)
    } finally { link.close() }
    assert.equal(link.active, false)
  },
  '按请求返回目录并区分远端 RPC 失败': async () => {
    const link = new Connection(structuredClone(service), fixture(), noop)
    try {
      await link.start(context, noop)
      const { tools } = await link.request(context, 'tools/list', {}, noop)
      assert.ok(Array.isArray(tools))
      assert.deepEqual(tools.map(item => item.name), ['price'])
      await assert.rejects(link.request(context, 'missing', {}, noop), { code: 'RPC_ERROR' })
    } finally { link.close() }
  },
}
