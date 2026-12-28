import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { EvalPacket, EvalReply } from '../../evals/engine.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'

type Request = Pick<EvalPacket, 'messages' | 'tools'>
type Witness = { transmission: string; name: string; request: string; reply: string; issued: string; received: string }

/** Keep the eval reply protocol, but never register an unofficial suite or write to artifacts/evals. */
export function runDirectory() {
  const base = resolve('artifacts/effects')
  mkdirSync(base, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync.native(base), base)
  const directory = mkdtempSync(join(base, 'run-'))
  for (const part of ['requests', 'answers', 'results']) mkdirSync(join(directory, part), { mode: 0o700 })
  return directory
}

function sample(path: string) {
  const entry = lstatSync(path)
  assert.ok(entry.isFile() && entry.size <= 256_000 && entry.nlink === 1 && realpathSync.native(path) === path)
  return readFileSync(path)
}

async function receive(path: string, signal: AbortSignal) {
  let last: Buffer | undefined
  let busy = 0
  for (;;) {
    await delay(200, undefined, { signal })
    let data: Buffer
    try {
      data = sample(path)
      busy = 0
    } catch (error) {
      last = undefined
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT' || (['EBUSY', 'EPERM'].includes(code ?? '') && ++busy <= 8)) continue
      throw error
    }
    if (!last?.equals(data)) { last = data; continue }
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function decode(text: string): EvalReply {
  const value: unknown = JSON.parse(text)
  assert.ok(object(value) && Object.keys(value).length === 1)
  if (typeof value.answer === 'string' && value.answer.trim()) return { answer: value.answer }
  assert.ok(Array.isArray(value.calls) && value.calls.length)
  return { calls: value.calls.map(item => {
    assert.ok(object(item) && Object.keys(item).length === 2 && typeof item.name === 'string' && item.name.trim() && object(item.args))
    return { name: item.name, args: item.args }
  }) }
}

export function transport(directory: string, id: string) {
  const witnesses: Witness[] = []
  const baseURL = 'http://127.0.0.1:1/' + randomUUID() + '/v1'
  const model = 'office-local'
  const config = { provider: 'openai-compatible', model, baseURL, revision: 'office-v1', acceptsTools: true } as const
  let failure: string | undefined
  const fetch: typeof globalThis.fetch = async (url, init) => {
    try {
      assert.ok(String(url) === baseURL + '/chat/completions' && init?.method === 'POST' &&
        typeof init.body === 'string' && init.signal)
      const headers = new Headers(init.headers)
      const transmission = headers.get('X-Client-Request-Id')
      assert.ok(transmission && !headers.has('authorization') && !witnesses.some(w => w.transmission === transmission))
      const body = JSON.parse(init.body)
      const packet: Request = { messages: body.messages, tools: body.tools ?? [] }
      assert.ok(body.model === model && Array.isArray(packet.messages) && packet.messages.length && Array.isArray(packet.tools))
      const name = id + '-' + String(witnesses.length + 1).padStart(2, '0') + '.json'
      const request = join(directory, 'requests', name)
      const answer = join(directory, 'answers', name)
      assert.ok(!existsSync(answer))
      const issued = new Date().toISOString()
      const text = JSON.stringify(packet, null, 2) + '\n'
      writeNew(request, text)
      console.log('requests/' + name + ' → answers/' + name)
      const data = await receive(answer, init.signal)
      init.signal.throwIfAborted()
      assert.equal(sample(request).toString(), text)
      const reply = decode(data)
      witnesses.push({ transmission, name, issued, received: new Date().toISOString(),
        request: fingerprint(text), reply: fingerprint(data) })
      const message = 'answer' in reply ? { role: 'assistant', content: reply.answer } : {
        role: 'assistant', content: null, tool_calls: reply.calls.map(call => ({
          id: randomUUID(), type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      }
      return Response.json({ id: randomUUID(), model, choices: [
        { index: 0, message, finish_reason: 'answer' in reply ? 'stop' : 'tool_calls' },
      ] })
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      throw error
    }
  }
  return {
    fetch, config, witnesses, failure: () => failure,
    verify() {
      assert.ok(!failure && witnesses.length, failure)
      for (const w of witnesses) {
        assert.equal(fingerprint(sample(join(directory, 'requests', w.name)).toString()), w.request)
        assert.equal(fingerprint(sample(join(directory, 'answers', w.name)).toString().replace(/^\uFEFF/u, '')), w.reply)
      }
    },
  }
}
