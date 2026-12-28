import { randomUUID } from 'node:crypto'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { encodeFrame, exact, FrameDecoder, FrameError, isRecord } from './framing.ts'
import { RpcError } from './policy.ts'
import type { Fault } from './policy.ts'

interface Pending {
  finish: (value: unknown, fault?: Fault) => void
  deadline: number
}

export interface Receiver {
  closed: (reason: Fault) => void
  invoke: (params: unknown) => Promise<unknown>
  progress: (params: unknown) => void
}

function conformsError(value: unknown): boolean {
  return (exact(value, ['code', 'message']) || exact(value, ['code', 'message', 'data'])) &&
    typeof value.message === 'string' && Number.isSafeInteger(value.code)
}

/** One lifecycle per private pipe pair. Request identifiers never cross that boundary. */
export class Connection {
  #child: ChildProcessWithoutNullStreams
  #pending = new Map<string, Pending>()
  #cancelled = new Set<string>()
  #reverse = new Set<string>()
  #receiver: Receiver
  #closed = false

  constructor(child: ChildProcessWithoutNullStreams, receiver: Receiver) {
    this.#child = child
    this.#receiver = receiver
    const decoder = new FrameDecoder()
    const lost = () => this.destroy('UNAVAILABLE')
    child.on('error', lost)
    child.on('exit', lost)
    child.stdin.on('error', lost)
    child.stderr.on('error', lost)
    child.stderr.resume() // never forward arbitrary plugin diagnostics or stall its pipe
    child.stdout.on('error', lost)
    child.stdout.on('end', () => {
      try {
        decoder.end()
        lost()
      } catch {
        this.destroy('PROTOCOL_VIOLATION')
      }
    })
    child.stdout.on('data', (bytes: Buffer) => {
      if (this.#closed) return
      try {
        decoder.push(bytes, frame => this.#receive(frame))
      } catch (error) {
        if (error instanceof FrameError && error.code === 'PARSE_ERROR') {
          this.#error(null, -32700, 'Parse error')
        }
        this.destroy('PROTOCOL_VIOLATION')
      }
    })
  }

  get live() {
    return !this.#closed
  }

  request(method: string, params: unknown, deadline: number, signal?: AbortSignal,
          prepare?: () => void): Promise<unknown> {
    if (this.#closed) throw new RpcError('UNAVAILABLE')
    if (signal?.aborted) throw new RpcError('CANCELLED')
    if (deadline <= Date.now()) throw new RpcError('DEADLINE_EXCEEDED')
    const id = randomUUID()
    let data: Buffer
    try {
      data = encodeFrame({ jsonrpc: '2.0', id, method, params })
    } catch {
      throw new RpcError('INVALID_ARGUMENT')
    }
    if (this.#child.stdin.writableLength > 2 * 1024 * 1024) throw new RpcError('BUSY')
    if (deadline <= Date.now()) throw new RpcError('DEADLINE_EXCEEDED')
    prepare?.() // journal must be durable before bytes leave the host

    return new Promise((resolve, reject) => {
      const finish = (value: unknown, fault?: Fault) => {
        if (!this.#pending.delete(id)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        if (fault) reject(new RpcError(fault, 'transport', true, id))
        else resolve(value)
      }
      const abandon = (fault: Fault) => {
        finish(undefined, fault)
        // Keep a small set of terminated ids so late results cannot resolve a new request.
        if (this.#cancelled.size >= 256) return this.destroy('UNAVAILABLE')
        this.#cancelled.add(id)
        this.notify('$/cancelRequest', { id })
      }
      const cancel = () => abandon('CANCELLED')
      const timer = setTimeout(() => abandon('DEADLINE_EXCEEDED'), Math.max(1, deadline - Date.now()))
      this.#pending.set(id, { finish, deadline })
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted || Date.now() >= deadline) {
        abandon(signal?.aborted ? 'CANCELLED' : 'DEADLINE_EXCEEDED')
        return
      }
      try {
        this.#child.stdin.write(data)
      } catch {
        this.destroy('UNAVAILABLE')
      }
    })
  }

  notify(method: string, params: unknown): void {
    this.#send({ jsonrpc: '2.0', method, params })
  }

  #send(message: Record<string, unknown>): void {
    if (this.#closed) return
    try {
      if (this.#child.stdin.writableLength > 2 * 1024 * 1024) return this.destroy('BUSY')
      this.#child.stdin.write(encodeFrame(message))
    } catch {
      this.destroy('UNAVAILABLE')
    }
  }

  #error(id: string | number | null, code: number, message: string) {
    this.#send({ jsonrpc: '2.0', id, error: { code, message } })
  }

  #receive(frame: Record<string, unknown>): void {
    if (this.#closed) return
    if (frame.jsonrpc !== '2.0') throw new FrameError('INVALID_FRAME')
    const { id, method } = frame
    if (Object.hasOwn(frame, 'method')) {
      if (typeof method !== 'string' || !isRecord(frame.params)) throw new FrameError('INVALID_FRAME')
      if (id === undefined) {
        if (!exact(frame, ['jsonrpc', 'method', 'params']) || method !== '$/progress') {
          throw new FrameError('INVALID_FRAME')
        }
        this.#receiver.progress(frame.params)
        return
      }
      if (!exact(frame, ['jsonrpc', 'id', 'method', 'params']) ||
          !(typeof id === 'string' && id.length <= 128 || typeof id === 'number' && Number.isSafeInteger(id))) {
        throw new FrameError('INVALID_FRAME')
      }
      if (method === 'host.hello') throw new FrameError('INVALID_FRAME')
      if (method !== 'host.invoke') return this.#error(id, -32601, 'Method not found')
      const key = JSON.stringify(id)
      if (this.#reverse.has(key) || this.#reverse.size >= 16) throw new FrameError('INVALID_FRAME')
      this.#reverse.add(key)
      void this.#receiver.invoke(frame.params).then(
        result => this.#send({ jsonrpc: '2.0', id, result }),
        () => this.#send({
          jsonrpc: '2.0', id,
          error: { code: 1300, message: 'Denied', data: { code: 'DENIED', stage: 'invoke' } }
        })
      ).finally(() => this.#reverse.delete(key))
      return
    }
    const isError = exact(frame, ['jsonrpc', 'id', 'error']) && conformsError(frame.error)
    if (typeof id !== 'string' || (!isError && !exact(frame, ['jsonrpc', 'id', 'result']))) {
      throw new FrameError('INVALID_FRAME')
    }
    const pending = this.#pending.get(id)
    if (!pending) {
      if (this.#cancelled.delete(id)) return
      throw new FrameError('INVALID_FRAME')
    }
    pending.finish(frame.result, Date.now() >= pending.deadline ? 'DEADLINE_EXCEEDED'
      : isError ? 'REMOTE_ERROR' : undefined)
  }

  destroy(reason: Fault): void {
    if (this.#closed) return
    this.#closed = true
    for (const pending of this.#pending.values()) pending.finish(undefined, reason)
    this.#cancelled.clear()
    this.#receiver.closed(reason)
  }
}
