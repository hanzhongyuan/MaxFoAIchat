import assert from 'node:assert/strict'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { openStdio } from '../../mcp/stdio.ts'
import { context } from './helpers/mcp.ts'

function pipes() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null,
  })
  const received: string[] = []
  const transport = openStdio({
    authorize: () => true,
    processBudget: { reserve: () => () => {} },
    // Only the stream and lifecycle surface is needed. No OS process is spawned.
    launch: () => ({ verified: true, bindingRef: 'test', process: child as unknown as ChildProcessWithoutNullStreams }),
  }, context, { id: 'catalog', bindingRef: 'test', endpoint: 'stdio:demo' }, 'demo', 1,
  frame => received.push(frame), () => {})
  return { child, transport, received, close() {
    child.exitCode = 0
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
    transport.close()
  } }
}

export const cases = {
  '切分 UTF-8 字符及拼接多帧后依次读取': () => {
    const stream = pipes()
    try {
      const rows = ['{"text":"价目表"}', '{"id":2}']
      const data = Buffer.from(rows.join('\n') + '\n')
      const split = data.indexOf('价') + 1
      stream.child.stdout.write(data.subarray(0, split))
      assert.deepEqual(stream.received, [])
      stream.child.stdout.write(data.subarray(split))
      assert.deepEqual(stream.received, rows)
    } finally { stream.close() }
  },
  '每次发送写入一行并拒绝内嵌换行': () => {
    const stream = pipes()
    try {
      const line = '{"id":24}'
      stream.transport.send(line)
      assert.equal(stream.child.stdin.read()?.toString(), line + '\n')
      assert.throws(() => stream.transport.send(line + '\n' + line))
    } finally { stream.close() }
  },
}
