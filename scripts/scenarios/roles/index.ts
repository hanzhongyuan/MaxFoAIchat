import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { AppState } from '../../../src/shared/api.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Only encode proposals. The host validates names and arguments, executes tools
// and decides which tool definitions and results appear in subsequent requests.
function choice(reply: unknown) {
  assert.ok(object(reply) && Object.keys(reply).length === 1, '只接受 answer 或 calls 中的一项')
  if ('answer' in reply) {
    assert.ok(typeof reply.answer === 'string' && reply.answer.trim(), 'answer 必须是非空字符串')
    return { finish_reason: 'stop', message: { role: 'assistant', content: reply.answer } }
  }
  assert.ok(Array.isArray(reply.calls) && reply.calls.length > 0, 'calls 必须是非空数组')
  const tool_calls = reply.calls.map((item: unknown) => {
    assert.ok(object(item) && Object.keys(item).length === 2 &&
      typeof item.name === 'string' && item.name.trim() && object(item.args), '每项须含工具名 name 和参数对象 args')
    return { id: randomUUID(), type: 'function', function: { name: item.name, arguments: JSON.stringify(item.args) } }
  })
  return { finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls } }
}

function read(path: string) {
  const file = lstatSync(path)
  assert.ok(file.isFile() && file.nlink === 1 && file.size <= 256_000 && realpathSync.native(path) === path,
    '只接受本轮目录内的普通文件')
  return readFileSync(path)
}

/** One isolated test, one respondent, no network. No assertion, test title,
 * request header, account state or scripted answer is sent to the respondent. */
export class RoleQueue {
  readonly id: number
  readonly model = '本次会话代答'
  readonly endpoint = 'http://127.0.0.1:1/' + randomUUID() + '/v1'
  readonly timeoutMs = 1_800_000
  readonly directory: string
  readonly #closed = new AbortController()
  readonly #seen = new Set<string>()
  readonly #files = new Map<string, Buffer>()
  #state?: Pick<AppState, 'messages' | 'notice' | 'records'>
  #failure?: unknown

  constructor(id: string, root = resolve('artifacts/roles')) {
    assert.match(id, /^[123]$/, '请指定题号 1、2 或 3')
    this.id = Number(id)
    mkdirSync(root, { recursive: true })
    this.directory = realpathSync.native(mkdtempSync(join(root, 'q' + id + '-')))
    for (const part of ['requests', 'answers', 'receipts']) mkdirSync(join(this.directory, part), { mode: 0o700 })
    console.log('本次会话目录', this.directory)
  }

  readonly fetch: typeof globalThis.fetch = async (url, init) => {
    try {
      const signal = init?.signal ? AbortSignal.any([init.signal, this.#closed.signal]) : this.#closed.signal
      signal.throwIfAborted()
      assert.equal(String(url), this.endpoint + '/chat/completions')
      assert.ok(init?.method === 'POST' && typeof init.body === 'string')
      const headers = new Headers(init.headers)
      const transmission = headers.get('X-Client-Request-Id')
      assert.ok(transmission && !this.#seen.has(transmission) && !headers.has('authorization'))
      this.#seen.add(transmission)
      const { model, messages, tools } = JSON.parse(init.body)
      assert.ok(model === this.model && Array.isArray(messages) && messages.length && Array.isArray(tools))
      const name = String(this.#seen.size).padStart(2, '0') + '.json'
      const request = join(this.directory, 'requests', name)
      const answer = join(this.directory, 'answers', name)
      assert.ok(!existsSync(answer), '拒绝预填的答复')
      const published = Buffer.from(JSON.stringify({ messages, tools }, null, 2) + '\n')
      const issuedAt = new Date().toISOString()
      writeNew(request, published.toString())
      console.log('本轮请求 requests/' + name + ' → answers/' + name)
      const bytes = await waitForReply(answer, signal, 250, read, bytes => bytes)
      signal.throwIfAborted()
      assert.ok(read(request).equals(published), '原请求已被改写')
      const reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      const response = { id: randomUUID(), model, choices: [choice(reply)] }
      writeNew(join(this.directory, 'receipts', name), {
        transmission, issuedAt, receivedAt: new Date().toISOString(),
        requestDigest: fingerprint(published.toString()), answerDigest: fingerprint(bytes.toString()), response,
      })
      this.#files.set(request, published)
      this.#files.set(answer, bytes)
      return Response.json(response)
    } catch (error) {
      // The model adapter intentionally hides provider failures. Surface the
      // local cause to the test without passing it back as a model message.
      this.#failure = error
      throw error
    }
  }

  observe({ messages, notice, records }: AppState) {
    this.#state = { messages, notice, records }
    if (this.#failure) throw this.#failure
    assert.ok(!messages.some(m => m.status === 'failed'), notice || '软件报告消息失败')
  }

  async grade(run: () => Promise<void>) {
    const output = (name: string, value: unknown) => writeNew(join(this.directory, name + '.json'), value)
    let passed = false
    let reason: string | undefined
    try {
      await run()
      assert.ok(this.#seen.size && this.#files.size === 2 * this.#seen.size, '缺少本轮答复')
      for (const [path, bytes] of this.#files) assert.ok(read(path).equals(bytes), '请求或答复已被改写')
      passed = true
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      this.#closed.abort()
      output('state', this.#state ?? { messages: [], records: [] })
      output('score', { mode: 'local-file', question: this.id, requests: this.#seen.size,
        receipts: this.#files.size / 2, passed, reason, finishedAt: new Date().toISOString() })
    }
  }
}
