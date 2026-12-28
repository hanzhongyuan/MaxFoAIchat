import assert from 'node:assert/strict'
import { sanitizeText } from '../../../src/harness/copies/index.ts'
import { InProcessModel, fingerprint, type Question, type Responder } from '../../review/bridge.ts'
import { assignment, ledger, sourceName } from './report.ts'

export type Role = 'writer' | 'translator'

// Each installation has its own transport. Export only allowlisted text to
// the responder, without request headers, account keys, device paths or tools.
function readOnlyInput(question: Readonly<Question>, approved: string) {
  const { role, input } = question
  const writer = role === 'writer'
  const user = input.messages.filter(m => m.role === 'user')
  assert.equal(user.length, writer ? 2 : 1, '模型收到非本次派工的上下文')
  assert.ok(input.messages.every(m => ['user', 'system'].includes(m.role) &&
    sanitizeText(m.content, { source: 'text' }).status === 'complete'))
  if (writer) {
    assert.ok(user.at(-1)?.content.startsWith(assignment))
    assert.ok(user[0].content.includes(sourceName) &&
      user[0].content.trimEnd().endsWith(ledger.trimEnd()), '缺少原消息中选定的 CSV')
  } else {
    assert.ok(approved && user[0].content === approved, '受托模型只能收到获准摘录')
    assert.ok(!input.tools?.length && !JSON.stringify(input).includes('QH-'), '受托输入混入工具或内部批次')
  }
  const messages = input.messages.map(({ role, content }) => ({
    role, content: content.replace(/^【原始证据 attachment-[\da-f-]{36}@[\da-f]{64}】/u, '【原始证据】'),
  }))
  assert.ok(!/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[a-z]:\\|127\.0\.0\.1/i.test(JSON.stringify(messages)),
    '请求含有本机标识或地址')
  return { ...question, input: { model: input.model, messages } }
}

export class AnnualModels {
  #approved = ''
  #failure?: unknown
  readonly #ports: Record<Role, InProcessModel>
  readonly #calls: Role[] = []
  readonly #inputs = new Map<Role, string>()

  constructor(answer: Responder) {
    const create = (role: Role) => new InProcessModel([role], async (q, signal) => {
      try {
        const safe = readOnlyInput(q, this.#approved)
        assert.equal(this.#inputs.has(role), false, '重复请求同一岗位')
        this.#inputs.set(role, fingerprint(JSON.stringify(safe.input)))
        return await answer(safe, signal)
      } catch (error) {
        this.#failure = error
        throw error
      }
    })
    this.#ports = { writer: create('writer'), translator: create('translator') }
  }

  authorize(prompt: string) {
    assert.deepEqual(this.#calls, ['writer'])
    assert.equal(this.#approved, '')
    this.#approved = prompt
  }

  port(role: Role) {
    const port = this.#ports[role]
    const fetch: typeof globalThis.fetch = async (url, init) => {
      this.#calls.push(role)
      return port.fetch(url, init)
    }
    return { model: port.name, endpoint: port.endpoint, fetch }
  }

  check() {
    if (this.#failure) throw this.#failure
  }

  verifiedCalls() {
    this.check()
    assert.deepEqual(this.#calls, ['writer', 'translator'])
    return [...this.#calls]
  }

  receipt(role: Role, content: string) {
    const port = this.#ports[role]
    const [row] = port.receipts
    assert.equal(port.receipts.length, 1)
    assert.equal(row.digest, fingerprint(content), '候选字节与实际模型回执不符')
    assert.deepEqual(this.#calls, role === 'writer' ? ['writer'] : ['writer', 'translator'])
    return { ...row, model: port.name, inputDigest: this.#inputs.get(role) }
  }

  close = () => {
    for (const port of Object.values(this.#ports)) port.close()
  }
}
