import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'

export const numbered = i => String(i).padStart(2, '0') + '.json'
export const responders = { 1: 'A', 6: 'B', 7: 'A', 10: 'B' }
export const json = path => JSON.parse(readFileSync(path, 'utf8'))
export const hash = path => fingerprint(readFileSync(path))
export const now = () => new Date().toISOString()

function read(path) {
  const info = lstatSync(path)
  assert.ok(info.isFile() && info.nlink === 1 && info.size <= 64000 && realpathSync.native(path) === path)
  return readFileSync(path)
}

export function decode(bytes) {
  const reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  assert.deepEqual(Object.keys(reply), ['answer'])
  assert.ok(typeof reply.answer === 'string' && reply.answer.trim())
  return reply.answer
}

// Only the local service simulates failures. The adapter receives normal HTTP and
// SSE. The untransmitted ending of answer 06 must never enter request 07.
function outcome(n, packet, answer) {
  switch (n) {
    case 2: return { status: 404, error: 'model_not_found' }
    case 3: return { status: 400, error: 'unsupported reasoning_effort' }
    case 4: return { finish: 'length', content: '临时标记橙橘，周一误填成97件。' }
    case 5: return { finish: null, content: '断流标记松针，周二误填成98件。' }
    case 6: {
      const firstTwo = answer.match(/^[^。]+。[^。]+。/u)?.[0]
      assert.ok(firstTwo && firstTwo.length < answer.length, '无法按预定断点切分第二项答复')
      return { finish: 'length', content: firstTwo }
    }
    case 7: {
      const echo = packet.messages.at(-2).content.match(/[^。]+。$/u)?.[0]
      assert.ok(echo)
      return { finish: 'stop', echo, content: echo + answer }
    }
    case 8: return { finish: 'length', content: '重复标记海棠，四日合计尚待' }
    case 9: return { finish: 'stop', content: packet.messages.at(-2).content }
    default:
      assert.ok(answer && [1, 10].includes(n))
      return { finish: 'stop', content: answer }
  }
}

export function wire(response) {
  if (response.error) return JSON.stringify({ error: { message: response.error } })
  const event = (content, finish_reason) => 'data: ' +
    JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason }] }) + '\r\n\r\n'
  return event(response.content) + (response.finish
    ? event('', response.finish) + 'data: [DONE]\r\n\r\n' : '')
}

export async function startService({ dir, replay, smoke }) {
  const ids = new Set(), errors = []
  const closed = new AbortController()
  for (const name of ['requests', 'answers', 'captured']) mkdirSync(join(dir, name))
  const serve = async (req, res) => {
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/chat/completions')
    assert.ok(!req.headers.authorization && !req.headers.cookie)
    const transmission = req.headers['x-client-request-id']
    assert.ok(transmission && !ids.has(transmission))
    const bytes = []
    for await (const part of req) bytes.push(part)
    const raw = Buffer.concat(bytes).toString('utf8')
    const packet = JSON.parse(raw)
    assert.ok(packet.stream === true && packet.messages?.length && raw.length <= 256000)
    ids.add(transmission)
    const n = ids.size, name = numbered(n)
    assert.ok(n <= 10, '出现额外请求')
    const request = join(dir, 'requests', name), path = join(dir, 'answers', name)
    assert.ok(!existsSync(path) && realpathSync.native(dirname(path)) === dirname(path))
    const issued = now()
    writeNew(request, raw)
    const author = responders[n]
    console.log(name, packet.model, packet.reasoning_effort ?? 'default',
      author ? (replay ? '重放' : smoke ? '联调' : '等待答者 ' + author) : '故障注入')
    let answer, answerDigest
    if (author) {
      if (smoke) writeNew(path, { answer: smoke[n] })
      if (replay) {
        const original = join(replay, 'captured', name)
        const input = join(replay, 'answers', name)
        assert.deepEqual(packet.messages, json(join(replay, 'requests', name)).messages, '重放上下文变化')
        assert.equal(hash(input), json(original).answerDigest)
        writeNew(path, read(input).toString('utf8'))
      }
      const bytes = await waitForReply(path, closed.signal, 100, read, b => b)
      answerDigest = fingerprint(bytes)
      answer = decode(bytes)
    }
    assert.equal(hash(request), fingerprint(raw))
    const response = outcome(n, packet, answer)
    const body = Buffer.from(wire(response))
    writeNew(join(dir, 'captured', name), {
      transmission, issued, sent: now(), author, answerDigest, requestDigest: fingerprint(raw),
      source: !author ? 'fault' : replay ? 'replay' : smoke ? 'smoke' : 'live',
      response, responseDigest: fingerprint(body),
    })
    res.writeHead(response.status ?? 200, {
      'content-type': response.error ? 'application/json' : 'text/event-stream; charset=utf-8',
    })
    if (response.error) return res.end(body)
    // Split one UTF-8 character at the actual byte boundary on the wire.
    const cut = body.findIndex(b => b >= 0x80) + 1
    res.write(body.subarray(0, cut))
    setImmediate(() => res.end(body.subarray(cut)))
  }
  const server = createServer((req, res) => serve(req, res).catch(error => {
    if (!closed.signal.aborted) { errors.push(error.message); console.error(error) }
    res.destroy()
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    endpoint: 'http://127.0.0.1:' + server.address().port + '/v1',
    get count() { return ids.size },
    errors,
    async close() {
      closed.abort()
      const done = new Promise(resolve => server.close(resolve))
      server.closeAllConnections()
      await done
    },
  }
}
