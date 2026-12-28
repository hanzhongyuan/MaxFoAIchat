import { parentPort, receiveMessageOnPort, type MessagePort } from 'node:worker_threads'
import { types } from 'node:util'
import type { Store } from '../../kernel/store/index.ts'
import { createCloud, type CloudOptions } from './routes.ts'
import { errorCode, type ChangeKind, type Input } from './protocol.ts'

export type Query =
  | {op: 'get' | 'delete', bucket: string, id: string}
  | {op: 'set', bucket: string, id: string, value: string}
  | {op: 'entries', bucket: string}
  | {op: 'begin' | 'release' | 'rollback'}

export type Result = {done: true, data?: unknown, notify: string[], kind?: ChangeKind, error?: string}
export interface Job {
  port: MessagePort
  ready: Int32Array
  options: CloudOptions
  command: {action: string, input: Input, token?: string} | {token: string}
}

// Only this isolated worker waits synchronously. The API event loop and
// PostgreSQL client in the parent remain free to serve other transactions.
function transactionStore(port: MessagePort, ready: Int32Array): Store {
  function query<T>(request: Query): T {
    Atomics.store(ready, 0, 0)
    port.postMessage(request)
    if (Atomics.wait(ready, 0, 0, 30_000) === 'timed-out') throw new Error('CLOUD_BUSY')
    const reply = receiveMessageOnPort(port)?.message
    if (!reply?.ok) throw new Error('CLOUD_UNAVAILABLE')
    return reply.value
  }
  function encode(value: unknown) {
    const json = JSON.stringify(value)
    if (json === undefined) throw new TypeError('Expected JSON value')
    return json
  }
  function key(value: string) {
    if (typeof value !== 'string') throw new TypeError('Expected a string key')
    return encode(value)
  }
  return {
    get<T>(bucket: string, id: string): T | undefined {
      const value = query<string | undefined>({op: 'get', bucket: key(bucket), id: key(id)})
      return value === undefined ? undefined : JSON.parse(value) as T
    },
    set(bucket, id, value) { query({op: 'set', bucket: key(bucket), id: key(id), value: encode(value)}) },
    delete(bucket, id) { return query<boolean>({op: 'delete', bucket: key(bucket), id: key(id)}) },
    list<T>(bucket: string) { return this.entries<T>(bucket).map(entry => entry[1]) },
    entries<T>(bucket: string) {
      return query<[string, string][]>({op: 'entries', bucket: key(bucket)})
        .map(([id, value]) => [JSON.parse(id) as string, JSON.parse(value) as T] as [string, T])
    },
    transaction<T>(fn: () => T) {
      if (types.isAsyncFunction(fn)) throw new TypeError('Transaction must be synchronous')
      query({op: 'begin'})
      try {
        const result = fn()
        if (typeof (result as { then?: unknown } | null)?.then === 'function') {
          if (types.isPromise(result)) void result.catch(() => undefined)
          throw new TypeError('Transaction must be synchronous')
        }
        query({op: 'release'})
        return result
      } catch (error) {
        query({op: 'rollback'})
        throw error
      }
    },
    close() { throw new Error('Store lifetime belongs to the request') },
  }
}

parentPort!.on('message', async ({port, ready, options, command}: Job) => {
  const cloud = createCloud(transactionStore(port, ready), options)
  const notify: string[] = []
  let kind: ChangeKind | undefined
  cloud.subscribe((ids, next) => {
    // A mixed batch must retain the conservative default.
    kind = !notify.length || kind === next ? next : undefined
    notify.push(...ids)
  })
  try {
    const data = 'action' in command
      ? await cloud.call(command.action, command.input, command.token)
      : await cloud.authenticate(command.token)
    port.postMessage({done: true, data, notify, kind} satisfies Result)
  } catch (error) {
    port.postMessage({done: true, error: errorCode(error), notify: []} satisfies Result)
  } finally {
    port.close()
  }
})
