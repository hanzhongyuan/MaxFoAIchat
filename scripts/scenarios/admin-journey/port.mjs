import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { waitForReply } from '../../wait-for-reply.ts'
import { writeNew, fingerprint } from '../../review/bridge.ts'

export const endpoint = 'http://127.0.0.1:1/' + randomUUID() + '/v1'
export const model = '本地群聊代答'
export const timeoutMs = 600_000

function read(path) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size < 256000 && realpathSync.native(path) === path)
  return readFileSync(path)
}

// Only an explicit E probe can submit an empty model response.
export function makePort(dir, replay, faultText, stamp) {
  const ids = new Set()
  const stop = new AbortController()
  const events = []
  for (const sub of ['requests', 'answers', 'captured']) mkdirSync(join(dir, sub))
  const fetch = async (url, init) => {
    assert.equal(String(url), endpoint + '/chat/completions')
    assert.equal(init?.method, 'POST')
    const headers = new Headers(init.headers)
    assert.ok([...headers.keys()].every(k => k === 'content-type' || k === 'x-client-request-id'))
    const id = headers.get('x-client-request-id')
    assert.ok(id && !ids.has(id))
    ids.add(id)
    const packet = JSON.parse(init.body)
    assert.equal(packet.model, model)
    assert.ok(Array.isArray(packet.messages) && packet.messages.length > 0)
    const name = String(ids.size).padStart(2,'0') + '.json'
    const req = join(dir, 'requests', name)
    const ans = join(dir, 'answers', name)
    const user = packet.messages.findLast(m => m.role === 'user')?.content
    const fault = user?.includes(faultText)
    const mode = fault ? 'empty-fault' : replay ? 'replay' : 'live'
    const event = { name, mode, id, issued:stamp(), requestDigest:fingerprint(init.body) }
    events.push(event)
    assert.ok(!existsSync(ans), '禁止预填代答')
    writeNew(req, init.body)
    console.log(mode, 'requests/' + name)
    const signal = init.signal ? AbortSignal.any([init.signal, stop.signal]) : stop.signal
    if (fault) writeNew(ans, { answer: '' })
    else if (replay) {
      const from = JSON.parse(read(join(replay, 'requests', name)))
      assert.deepEqual(packet.messages, from.messages, '原始请求内容不一致，拒绝重放')
      assert.deepEqual(packet.tools, from.tools)
      writeNew(ans, read(join(replay, 'answers', name)).toString())
    }
    const bytes = await waitForReply(ans, signal, 150, read, b => b)
    assert.equal(fingerprint(read(req)), event.requestDigest)
    const v = JSON.parse(bytes)
    assert.deepEqual(Object.keys(v), ['answer'])
    assert.ok(typeof v.answer === 'string' && (fault ? v.answer === '' : v.answer.trim().length > 0))
    const response = {id:randomUUID(),model,choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:v.answer}}]}
    Object.assign(event, {received:stamp(),answerDigest:fingerprint(bytes),response})
    writeNew(join(dir,'captured',name),event)
    return Response.json(response)
  }
  return { fetch, events, close:() => stop.abort() }
}
