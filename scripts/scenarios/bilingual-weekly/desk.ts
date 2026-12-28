import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Cloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { Session } from '../../../src/host/session.ts'
import type { AppState, Input } from '../../../src/shared/api.ts'
import { fingerprint, InProcessModel, localAnswers } from '../../review/bridge.ts'
import { csv, assignment, issue, decision } from './case.ts'

export function project(state: AppState, conversationId: string) {
  const p = state.projects.find(p => p.conversationId === conversationId)
  assert.ok(p)
  return p
}
export function task(state: AppState, conversationId: string, id: string) {
  const t = project(state, conversationId).tasks.find(t => t.id === id)
  assert.ok(t)
  return t
}
const timeoutMs = 600_000

export function bridge(directory: string) {
  const answer = localAnswers(directory)
  const prompts: {name: string, reply: string, digest: string, issuedAt: string}[] = []
  let authorized = '', prior = '', failure: unknown
  const names = ['estimate-zh', 'estimate-en', 'signed-zh', 'signed-en']
  const model = new InProcessModel(['auxiliary'], Object.assign(async (...args: Parameters<typeof answer>) => {
    try {
      const [q] = args
      const name = names[prompts.length]
      assert.ok(name, '非预期的额外模型请求')
      const user = q.input.messages.filter(m => m.role === 'user').map(m => m.content)
      if (name.endsWith('en')) {
        assert.ok(authorized && !q.input.tools?.length)
        assert.deepEqual(user, [authorized])
        assert.doesNotMatch(JSON.stringify(q.input), /RACK-/u)
        authorized = ''
      } else {
        const prompt = user.join('\n')
        assert.ok(prompt.includes(csv) && prompt.includes(assignment))
        assert.equal(prompt.includes(decision), name === 'signed-zh')
        if (name === 'signed-zh') assert.ok(prior && prompt.includes(prior) && prompt.includes(issue))
      }
      prompts.push({ name, reply: q.reply, digest: fingerprint(JSON.stringify(q.input)), issuedAt: new Date().toISOString() })
      console.log('模型轮次', name)
      const body = await answer(...args)
      const request = join(directory, 'requests', q.reply.replace(/\.md$/, '.json'))
      assert.deepEqual(JSON.parse(readFileSync(request, 'utf8')), q)
      return body
    } catch (error) { failure = error; throw error }
  }, { answerBinding: answer.answerBinding }))
  return {
    model, prompts,
    authorize(text: string) { authorized = text },
    review(text: string) { prior = text },
    check() { if (failure) throw failure },
    evidence() {
      return model.receipts.map(row => ({...row, transmission: model.transmissionId(row.ref), captured: model.captureHash(row.ref)}))
    },
  }
}
type Bridge = ReturnType<typeof bridge>
export function device(side: 'owner' | 'guest', home: string, cloud: Cloud, port: Bridge) {
  const config = installation(join(home, side), 'embedded')
  config.modelPort = { timeoutMs, fetch: async (url, init) => {
    assert.equal(side, 'owner', '本次仅群主设备获准代发模型请求')
    return port.model.fetch(url, init)
  } }
  let session = new Session(config, cloud)
  const login = { username: side === 'owner' ? '溪港周报主编' : '溪港英文校对', password: randomUUID() }
  const call = async (action: string, input: Input = {}) => {
    const response = await session.call(action, { requestId: randomUUID(), ...input })
    port.check()
    return response
  }
  return {
    call,
    state: async () => (await call('state')).data,
    async register(directory?: string) {
      if (directory) mkdirSync(directory)
      const { settings, session } = (await call('register', login)).data
      assert.ok(settings && session)
      const workspace = directory ?? settings.workspace
      await call('settings.save', { settings: { ...settings, workspace, retryCount: 0, model: {
        ...settings.model, provider: 'local', endpoint: port.model.endpoint, model: port.model.name, roles: ['chat'],
      } } })
      return { accountId: session.accountId, username: session.username, workspace }
    },
    async reopen() {
      await session.close()
      session = new Session(config, cloud)
      return (await call('login', login)).data
    },
    async close() {
      try { await session.close() } finally { config.master.fill(0) }
    },
  }
}
export type Device = ReturnType<typeof device>

export async function submitted(owner: Device, conversationId: string, id: string, port: Bridge,
  guest?: Device) {
  const until = Date.now() + timeoutMs
  for (;;) {
    await guest?.state()
    const state = await owner.state()
    const item = project(state, conversationId).tasks.find(t => t.id === id)
    if (item?.status === 'submitted') {
      assert.ok(item.text && item.version)
      assert.equal(port.prompts.length, port.model.receipts.length)
      assert.equal(fingerprint(item.text), port.model.receipts.at(-1)?.digest)
      return { state, text: item.text, version: item.version, id, assigneeId: item.assigneeId }
    }
    if (Date.now() > until || item && ['paused', 'failed', 'cancelled'].includes(item.status)) {
      assert.fail(item?.reason ?? state.notice ?? '候选未按时送达')
    }
    await delay(200)
  }
}
