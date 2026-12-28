import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'

export type Stage = 'upgrade' | 'interrupt' | 'reopen' | 'model-offline' | 'project'
export type Proposal = { answer: string } | { calls: { name: string, args: Record<string, unknown> }[] }
type Packet = {
  model: string, tools: {function: { name: string }}[],
  messages: { role: string, content: string, tool_call_id?: string }[]
}

function read(path: string) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size < 256_000 && realpathSync.native(path) === path)
  return readFileSync(path)
}
const decode = (value: Buffer) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value))

function choice(reply: Proposal) {
  assert.equal(Object.keys(reply).length, 1)
  if ('answer' in reply) {
    assert.ok(typeof reply.answer === 'string' && reply.answer.trim())
    return { finish_reason: 'stop', message: { role: 'assistant', content: reply.answer } }
  }
  assert.ok(Array.isArray(reply.calls) && reply.calls.length)
  const tool_calls = reply.calls.map(({ name, args }) => {
    assert.ok(typeof name === 'string' && name.trim() && args && typeof args === 'object' && !Array.isArray(args))
    return { id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }
  })
  return { finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls } }
}

// An isolated account gets new bindings on replay. Match only a reference the
// product actually exposed at the same response, with the same visible metadata.
function replay(old: Packet, next: Packet, answer: Proposal) {
  assert.equal(old.model, next.model)
  assert.deepEqual(old.tools, next.tools)
  assert.deepEqual(old.messages.map(m => m.role), next.messages.map(m => m.role))
  const refs = new Map<string, string>()
  for (const [index, before] of old.messages.entries()) {
    const after = next.messages[index]
    if (before.role !== 'tool') {
      assert.equal(before.content, after.content)
      continue
    }
    const a = JSON.parse(before.content), b = JSON.parse(after.content)
    assert.equal(a.status, b.status)
    assert.equal(a.reason, b.reason)
    const list = (output: unknown) => Array.isArray(output) ? output : [output]
    const updated = list(b.output)
    assert.equal(list(a.output).length, updated.length)
    const claimed = new Set<string>()
    for (const [i, item] of list(a.output).entries()) {
      if (item?.ref) {
        const stable = ({ ref: _ref, bindingRef: _binding, version: _version, ...fields }: Record<string, unknown>) => fields
        // Equal-name results can swap order when the account-specific refs change.
        // Require a unique match including availability and the full description.
        const matches = updated.filter(row => row?.ref && isDeepStrictEqual(stable(item), stable(row)))
        assert.equal(matches.length, 1, '回放未找到唯一同定义、同状态的工具')
        const [current] = matches
        assert.ok(typeof current.ref === 'string')
        assert.ok(!claimed.has(current.ref))
        claimed.add(current.ref)
        if (refs.has(item.ref)) assert.equal(refs.get(item.ref), current.ref)
        refs.set(item.ref, current.ref)
        continue
      }
      const current = updated[i]
      if (item?.source) {
        assert.deepEqual(item.content, current.content)
        assert.equal(item.source.name, current.source.name)
        assert.equal(item.source.service, current.source.service)
      } else assert.deepEqual(item, current)
    }
  }
  if ('calls' in answer) for (const call of answer.calls) {
    if (call.name === 'find_tool' && typeof call.args.ref === 'string') {
      const nextRef = refs.get(call.args.ref)
      assert.ok(nextRef, '回放请求没有暴露对应引用')
      call.args.ref = nextRef
    }
  }
  return answer
}

export class DeskPort {
  readonly endpoint = 'http://127.0.0.1:1/' + randomUUID() + '/v1'
  readonly timeoutMs = 900_000
  readonly #dir: string
  readonly #old?: string
  readonly #before: () => Promise<void>
  readonly #seen = new Set<string>()
  readonly #counts = { chat: 0, project: 0 }
  stage: Stage = 'upgrade'
  failure?: unknown
  constructor(dir: string, before: () => Promise<void>, old?: string) {
    this.#dir = dir
    this.#old = old
    this.#before = before
    for (const name of ['chat', 'project']) {
      mkdirSync(join(dir, name))
      for (const section of ['requests', 'answers', 'captured']) mkdirSync(join(dir, name, section))
    }
  }

  readonly fetch: typeof globalThis.fetch = async (url, init) => {
    try {
      assert.equal(String(url), this.endpoint + '/chat/completions')
      assert.ok(init?.method === 'POST' && typeof init.body === 'string' && init.signal)
      const headers = new Headers(init.headers)
      assert.ok([...headers.keys()].every(key => ['content-type', 'x-client-request-id'].includes(key)))
      const transmission = headers.get('x-client-request-id')
      assert.ok(transmission && !this.#seen.has(transmission))
      this.#seen.add(transmission)
      const stage = this.stage
      const body: Packet = JSON.parse(init.body)
      const issuedAt = new Date().toISOString()
      if (stage === 'model-offline') {
        writeNew(join(this.#dir, 'unavailable.json'), { body, issuedAt, transmission, status: 400 })
        return Response.json({ error: 'synthetic model unavailable' }, { status: 400 })
      }
      await this.#before()
      const area = stage === 'project' ? 'project' : 'chat'
      const file = String(++this.#counts[area]).padStart(2, '0') + '.json'
      const resolveFile = (s: string, root = this.#dir) => join(root, area, s, file)
      const answer = resolveFile('answers'), request = resolveFile('requests')
      assert.ok(!existsSync(answer))
      writeNew(request, init.body)
      console.log(stage, area + '/requests/' + file)
      if (this.#old) {
        const prev = decode(read(resolveFile('requests', this.#old)))
        const proposed = read(resolveFile('answers', this.#old))
        const evidence = decode(read(resolveFile('captured', this.#old)))
        assert.equal(evidence.stage, stage)
        assert.equal(evidence.requestDigest, fingerprint(read(resolveFile('requests', this.#old))))
        assert.equal(evidence.answerDigest, fingerprint(proposed))
        writeNew(answer, replay(prev, body, decode(proposed)))
      }
      const bytes = this.#old ? read(answer) : await waitForReply(answer, init.signal, 150, read, value => value)
      assert.equal(read(request).toString(), init.body)
      init.signal.throwIfAborted()
      const response = { id: randomUUID(), model: body.model, choices: [choice(decode(bytes))] }
      writeNew(resolveFile('captured'), { stage, transmission, issuedAt, receivedAt: new Date().toISOString(),
        requestDigest: fingerprint(init.body), answerDigest: fingerprint(bytes), response })
      return Response.json(response)
    } catch (error) {
      this.failure = error
      throw error
    }
  }
}
