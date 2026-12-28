import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RoleQueue } from './index.ts'

function sample(root: string) {
  const queue = new RoleQueue('1', root)
  const path = (name: string) => join(queue.directory, name + '.json')
  const read = (name: string) => JSON.parse(readFileSync(path(name), 'utf8'))
  const put = (name: string, reply: unknown) => writeFileSync(path(name), JSON.stringify(reply))
  const packet = { messages: [{ role: 'user', content: '临时输入' }], tools: [] }
  const send = (signal?: AbortSignal) => queue.fetch(queue.endpoint + '/chat/completions', {
    method: 'POST', signal, headers: { 'X-Client-Request-Id': randomUUID() },
    body: JSON.stringify({ ...packet, model: queue.model, stream: true }),
  })
  return { queue, path, read, put, packet, send }
}

test('只派发消息和工具，保留每次提案、原文及回执', async () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), 'role-'))
  const { queue, path, read, put, packet, send } = sample(tmp.path)
  await queue.grade(async () => {
    const first = send()
    assert.deepEqual(read('requests/01'), packet)
    assert.ok(!existsSync(path('score')))
    put('answers/01', { calls: [{ name: 'a', args: { x: 0 } }, { name: 'b', args: {} }] })
    const result = await (await first).json()
    const calls = result.choices[0].message.tool_calls
    assert.equal(calls.length, 2)
    assert.notEqual(calls[0].id, calls[1].id)
    assert.deepEqual(calls[0].function, { name: 'a', arguments: '{"x":0}' })
    assert.deepEqual(read('receipts/01').response, result)
    const second = send()
    const answer = '  [123]  '
    put('answers/02', { answer })
    assert.equal((await (await second).json()).choices[0].message.content, answer)
  })
  assert.equal(read('score').passed, true)
  assert.equal(read('score').receipts, 2)
})

test('预填、改写、混用两种答复或取消均不产生成功回执', async () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), 'role-'))
  for (const mode of ['stale', 'modified', 'invalid', 'abort']) {
    const { queue, path, read, put, send } = sample(tmp.path)
    await assert.rejects(queue.grade(async () => {
      const controller = new AbortController()
      if (mode === 'stale') put('answers/01', { answer: '旧' })
      const receipt = send(controller.signal)
      if (mode === 'modified') {
        put('requests/01', {})
        put('answers/01', { answer: '新' })
      }
      if (mode === 'invalid') put('answers/01', { answer: '新', calls: [] })
      if (mode === 'abort') controller.abort()
      await receipt
    }))
    assert.equal(read('score').passed, false)
    assert.ok(!existsSync(path('receipts/01')))
  }
})
