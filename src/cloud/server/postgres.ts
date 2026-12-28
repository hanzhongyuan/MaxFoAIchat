import { randomInt } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker, MessageChannel } from 'node:worker_threads'
import { Pool, type PoolClient, type PoolConfig } from 'pg'
import type { Session } from '../auth/index.ts'
import type { CloudOptions } from './routes.ts'
import type { Job, Query, Result } from './pg-worker.ts'
import { ChangeFeed, type Cloud } from './protocol.ts'

// A sequence is used only for stable Store.entries iteration. Conversation
// positions, execution epochs and receipts are assigned in their own domains.
export const schema = `
  CREATE TABLE IF NOT EXISTS maxfo_cloud_v1 (
    bucket text COLLATE "C" NOT NULL,
    id text COLLATE "C" NOT NULL,
    value text NOT NULL,
    ordinal bigint GENERATED ALWAYS AS IDENTITY,
    PRIMARY KEY (bucket, id)
  )
`

async function execute(client: PoolClient, request: Query) {
  switch (request.op) {
    case 'get':
      return (await client.query('SELECT value FROM maxfo_cloud_v1 WHERE bucket=$1 AND id=$2',
        [request.bucket, request.id])).rows[0]?.value
    case 'set':
      await client.query(`INSERT INTO maxfo_cloud_v1(bucket,id,value) VALUES ($1,$2,$3)
        ON CONFLICT(bucket,id) DO UPDATE SET value=excluded.value`, [request.bucket, request.id, request.value])
      return
    case 'delete':
      return (await client.query('DELETE FROM maxfo_cloud_v1 WHERE bucket=$1 AND id=$2',
        [request.bucket, request.id])).rowCount === 1
    case 'entries':
      return (await client.query({ text: 'SELECT id,value FROM maxfo_cloud_v1 WHERE bucket=$1 ORDER BY ordinal',
        values: [request.bucket], rowMode: 'array' })).rows
    // PostgreSQL keeps earlier savepoints of the same name shadowed until
    // release. Rollback alone does not remove its target.
    case 'begin': await client.query('SAVEPOINT scope'); return
    case 'release': await client.query('RELEASE SAVEPOINT scope'); return
    case 'rollback': await client.query('ROLLBACK TO SAVEPOINT scope; RELEASE SAVEPOINT scope'); return
  }
}

/** One short-lived channel per transaction. Only the parent owns SQL access. */
async function dispatch(worker: Worker, client: PoolClient, command: Job['command'], options: Job['options']) {
  const {port1, port2} = new MessageChannel()
  const ready = new Int32Array(new SharedArrayBuffer(4))
  let cancel: () => void
  const result = new Promise<Result>((resolve, reject) => {
    cancel = () => reject(new Error('CLOUD_UNAVAILABLE'))
    if (worker.threadId === -1) return cancel()
    worker.once('exit', cancel)
    let failed: unknown
    port1.on('message', async (request: Query | Result) => {
      if ('done' in request) {
        if (failed) reject(failed)
        else resolve(request)
        return
      }
      try {
        if (failed) throw failed
        port1.postMessage({ok: true, value: await execute(client, request)})
      } catch (error) {
        failed = error
        port1.postMessage({ok: false})
      } finally {
        Atomics.store(ready, 0, 1)
        Atomics.notify(ready, 0)
      }
    })
    worker.postMessage({ port: port2, ready, command, options } satisfies Job, [port2])
  })
  const timer = setTimeout(() => { cancel(); void worker.terminate() }, 60_000)
  try { return await result }
  finally {
    clearTimeout(timer)
    worker.off('exit', cancel!)
    port1.close()
  }
}

async function attempt(pool: Pool, worker: Worker, cmd: Job['command'], options: Job['options']) {
  const client = await pool.connect()
  let discard = false
  let committing = false
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE')
    const result = await dispatch(worker, client, cmd, options)
    // Domain transactions use savepoints. A rejected login may intentionally
    // persist rate-limit counters while failed business writes are rolled back.
    committing = !result.error || result.error.startsWith('AUTH_')
    await client.query(committing ? 'COMMIT' : 'ROLLBACK')
    return result
  } catch (error) {
    try { await client.query('ROLLBACK') } catch { discard = true }
    if (committing && !(error instanceof Error && 'code' in error &&
      (error.code === '40001' || error.code === '40P01'))) throw new Error('CLOUD_RESULT_UNKNOWN')
    throw error
  } finally { client.release(discard) }
}

// Order attempts, never whole worker queues. After two confirmed rollbacks,
// let a contended operation finish once without another local writer racing it.
// The wait is outside BEGIN, and earlier attempts never wait on later ones.
function transactionGate() {
  const active = new Set<Promise<void>>()
  let barrier = Promise.resolve()
  return (alone: boolean, work: () => Promise<Result>) => {
    const start = alone ? Promise.all(active) : barrier
    const result = start.then(work)
    const release = () => { active.delete(finished) }
    const finished = result.then(release, release)
    active.add(finished)
    if (alone) barrier = finished
    return result
  }
}

/** Only retry confirmed, rolled-back serialization failures and deadlocks.
 * A lost COMMIT response must not lead to replay of an uncertain operation. */
async function serializable(pool: Pool, worker: Worker, cmd: Job['command'],
  options: Job['options'], admit: ReturnType<typeof transactionGate>) {
  for (let i = 0; ; i++) {
    try {
      return await admit(i >= 2, () => attempt(pool, worker, cmd, options))
    } catch (error) {
      if (error instanceof Error && error.message === 'CLOUD_RESULT_UNKNOWN') throw error
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      if (code !== '40001' && code !== '40P01') throw new Error('CLOUD_UNAVAILABLE')
      if (i === 5) throw new Error('CLOUD_BUSY')
      await delay(randomInt(2, 8 << i))
    }
  }
}

export interface PostgresOptions extends CloudOptions {
  workers?: number
  maxPending?: number
}
export interface PostgresCloud extends Cloud { close(): Promise<void> }

// Snapshot live configuration before SQL retries. Never clone a delivery
// function or SMTP configuration into a database worker. Chat, file transfers
// and socket rechecks must not depend on the mail configuration being readable.
function jobOptions(options: CloudOptions, command?: Job['command']) {
  const {auth: settings = {}, ...common} = options
  if (command && !('action' in command && command.action.startsWith('auth.'))) {
    const {now, offlineWindowMs} = settings
    return {worker: {...common, auth: {now, offlineWindowMs}}, email: undefined}
  }
  const {email, ...auth} = settings
  if (email && (typeof email.secret !== 'string' || !email.secret || typeof email.deliver !== 'function')) {
    throw new Error('CLOUD_INVALID_CONFIG')
  }
  const worker: Job['options'] = {...common, auth, emailSecret: email?.secret}
  return {worker, email}
}

export async function createPostgresCloud(
  database: PoolConfig | string, options: PostgresOptions = {},
): Promise<PostgresCloud> {
  const {workers = 4, maxPending = 256, ...config} = options
  if (!Number.isInteger(workers) || workers < 1 || workers > 64) throw new Error('CLOUD_INVALID_WORKERS')
  if (!Number.isInteger(maxPending) || maxPending < 1) throw new Error('CLOUD_INVALID_CONFIG')
  // Custom clock callbacks are supported in embedded tests, not in workers.
  structuredClone(jobOptions(config).worker)
  const pool = new Pool({
    connectionTimeoutMillis: 8_000, statement_timeout: 15_000, idle_in_transaction_session_timeout: 30_000,
    ...(typeof database === 'string' ? {connectionString: database} : database), max: workers,
  })
  pool.on('error', () => { /* idle broken connections are evicted by pg */ })
  try {
    const existing = await pool.query("SELECT to_regclass('maxfo_cloud_v1') AS name")
    if (!existing.rows[0]?.name) await pool.query(schema)
    await pool.query('SELECT bucket,id,value,ordinal FROM maxfo_cloud_v1 WHERE false')
  }
  catch (error) { await pool.end(); throw error }

  const feed = new ChangeFeed()
  const admit = transactionGate()
  const pending = new Set<Promise<unknown>>()
  const slots = Array.from({length: workers}, () => ({
    pending: 0, queue: Promise.resolve(), worker: undefined as Worker | undefined,
  }))
  let closing: Promise<void> | undefined

  function submit(command: Job['command']) {
    if (closing) return Promise.reject(new Error('CLOUD_UNAVAILABLE'))
    if (pending.size >= maxPending) return Promise.reject(new Error('CLOUD_BUSY'))
    // Password derivation keeps the transaction open across reads and writes to
    // shared auth indexes. Concurrent signups can exhaust the retry budget even
    // for different usernames. Queue password checks on one existing worker
    // before BEGIN. Other calls, including WebSocket checks, still run in parallel.
    const passwordCheck = 'action' in command &&
      ['auth.register', 'auth.login', 'auth.bindEmail', 'auth.resetByEmail'].includes(command.action)
    const slot = passwordCheck ? slots[0] : slots.reduce((a, b) => a.pending <= b.pending ? a : b)
    slot.pending++
    const current = slot.queue.then(async () => {
      if (!slot.worker) {
        const worker = new Worker(new URL('./pg-worker.ts', import.meta.url), {env: {}})
        slot.worker = worker
        worker.on('error', () => { /* dispatch rejects the request on exit */ })
        worker.once('exit', () => { slot.worker = undefined })
      }
      const {worker, email} = jobOptions(config, command)
      const result = await serializable(pool, slot.worker, command, worker, admit)
      if (result.error) throw new Error(result.error)
      feed.publish(result.notify, result.kind)
      return {result, email}
    }).finally(() => { slot.pending-- })
    slot.queue = current.then(() => undefined, () => undefined)
    // Delivery is outside both the retry loop and the SQL worker queue.
    // A lost provider acknowledgement must not repeat a committed change.
    const response = current.then(async ({result, email}) => {
      if (result.mail) {
        if (!email) throw new Error('AUTH_EMAIL_UNAVAILABLE')
        try { await email.deliver(result.mail) }
        catch { throw new Error('AUTH_EMAIL_UNAVAILABLE') }
      }
      return result.data
    })
    pending.add(response)
    const release = () => { pending.delete(response) }
    void response.then(release, release)
    return response
  }
  return {
    subscribe: feed.subscribe,
    authenticate: token => submit({token}) as Promise<Session>,
    call: (action, input, token) => submit({action, input, token}),
    close() {
      return closing ??= (async () => {
        await Promise.allSettled(pending)
        await Promise.all(slots.map(slot => slot.worker?.terminate()))
        await pool.end()
      })()
    },
  }
}
