// Same file protocol as ../live-desk/bridge.ts, isolated from its runs.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function directory(path: string) {
  assert.ok(lstatSync(path).isDirectory() && realpathSync.native(path) === path, '代答目录已变化')
}

function read(path: string) {
  directory(dirname(path))
  const info = lstatSync(path)
  assert.ok(info.isFile() && info.nlink === 1 && info.size <= 256_000 && realpathSync.native(path) === path,
    '只接受本轮目录内的普通文件，最大 256000 字节')
  return readFileSync(path)
}

// Encode only the respondent's proposals. The product resolves tool names, validates
// arguments, runs the tools and sends their actual results in the next request.
function choice(bytes: Buffer) {
  const reply: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  assert.ok(object(reply) && Object.keys(reply).length === 1, '请在 answer 和 calls 中任选一项')
  if ('answer' in reply) {
    assert.ok(typeof reply.answer === 'string' && reply.answer.trim(), 'answer 必须为非空文本')
    return { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: reply.answer } }
  }
  assert.ok(Array.isArray(reply.calls) && reply.calls.length > 0, 'calls 必须为非空数组')
  const tool_calls = reply.calls.map((call: unknown) => {
    assert.ok(object(call) && Object.keys(call).length === 2 && typeof call.name === 'string' &&
      call.name.trim() && object(call.args), '每次工具调用需要 name 和 args')
    return { id: randomUUID(), type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }
  })
  return { index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls } }
}

/** Only used by the isolated desktop. The endpoint is a per-run identifier, never a network listener. */
export class ExperienceBridge {
  readonly endpoint = 'http://127.0.0.1:1/' + randomUUID() + '/v1'
  readonly model = '本次会话代答'
  readonly timeoutMs = 1_800_000
  readonly outputDir: string
  readonly #closed = new AbortController()
  readonly #seen = new Set<string>()

  constructor() {
    const root = resolve('artifacts/experience-live')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    directory(root)
    this.outputDir = mkdtempSync(join(root, 'run-'))
    for (const part of ['requests', 'answers', 'captured']) mkdirSync(join(this.outputDir, part), { mode: 0o700 })
  }

  readonly fetch: typeof globalThis.fetch = async (url, init) => {
    const signal = init?.signal ? AbortSignal.any([init.signal, this.#closed.signal]) : this.#closed.signal
    signal.throwIfAborted()
    const headers = new Headers(init?.headers)
    const transmission = headers.get('X-Client-Request-Id')
    assert.ok(String(url) === this.endpoint + '/chat/completions' && init?.method === 'POST' &&
      typeof init.body === 'string' && Buffer.byteLength(init.body) <= 256_000 &&
      [...headers.keys()].every(key => key === 'content-type' || key === 'x-client-request-id') &&
      transmission && /^[a-f0-9-]{36}$/.test(transmission) && !this.#seen.has(transmission), '仅接受本次无密钥模型请求')
    const packet = JSON.parse(init.body)
    assert.ok(packet.model === this.model && Array.isArray(packet.messages) && packet.messages.length &&
      packet.messages.every((m: unknown) => object(m) && typeof m.content === 'string' &&
        ['system', 'assistant', 'user', 'tool'].includes(String(m.role))) && Array.isArray(packet.tools),
      '仅支持本次文字聊天及工具请求')
    this.#seen.add(transmission)
    const name = String(this.#seen.size).padStart(2, '0') + '.json'
    const request = join(this.outputDir, 'requests', name)
    const answer = join(this.outputDir, 'answers', name)
    const captured = join(this.outputDir, 'captured', name)
    for (const path of [request, answer, captured]) {
      directory(dirname(path))
      assert.ok(!lstatSync(path, { throwIfNoEntry: false }), '拒绝预填或重用代答文件')
    }
    const issuedAt = new Date().toISOString()
    const published = Buffer.from(init.body)
    writeNew(request, init.body)
    console.log('收到模型请求 requests/' + name + ' → answers/' + name)
    const bytes = await waitForReply(answer, signal, 250, read, bytes => bytes)
    signal.throwIfAborted()
    assert.ok(read(request).equals(published), '原请求已被改写')
    const response = { id: randomUUID(), model: this.model, choices: [choice(bytes)] }
    directory(dirname(captured))
    writeNew(captured, {
      transmission, issuedAt, receivedAt: new Date().toISOString(),
      requestDigest: digest(published), answerDigest: digest(bytes), response,
    })
    console.log('已向产品返回', response.choices[0].finish_reason, 'captured/' + name)
    return Response.json(response)
  }

  close() { this.#closed.abort() }
}
