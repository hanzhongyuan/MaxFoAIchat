import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { SqliteStore } from '../kernel/store/index.ts'
import {
  createCloud, createPostgresCloud, listenCloud, type Cloud, type CloudOptions, type PostgresCloud,
} from './index.ts'
import { guardCloud, initializeWhenAvailable, readAdminIds } from './server/maintenance.ts'
import { runtimeEmail } from './server/mail.ts'
import { ChangeFeed } from './server/protocol.ts'

function integer(value: string | undefined, fallback: number, min: number, max: number) {
  if (!value) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) throw new Error('CLOUD_INVALID_CONFIG')
  return n
}

async function main() {
  const env = process.env
  const host = env.MAXFO_CLOUD_HOST || '127.0.0.1'
  const port = integer(env.MAXFO_CLOUD_PORT, 3788, 0, 65535)
  const root = resolve(env.MAXFO_CLOUD_DATA || '.local/cloud')
  const postgres = env.MAXFO_CLOUD_DB === 'postgres' || Boolean(env.MAXFO_DATABASE_URL)
  const cert = env.MAXFO_TLS_CERT
  const key = env.MAXFO_TLS_KEY
  if (Boolean(cert) !== Boolean(key)) throw new Error('CLOUD_INVALID_CONFIG')
  if (!postgres && !['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('CLOUD_POSTGRES_REQUIRED')
  if ((env.MAXFO_CLOUD_DB && !['postgres', 'sqlite'].includes(env.MAXFO_CLOUD_DB)) ||
    (env.MAXFO_CLOUD_DB === 'sqlite' && env.MAXFO_DATABASE_URL)) throw new Error('CLOUD_INVALID_CONFIG')
  const tls = key && cert ? {key: readFileSync(key), cert: readFileSync(cert)} : undefined
  const workers = postgres ? integer(env.MAXFO_CLOUD_WORKERS, 4, 1, 64) : undefined
  const email = runtimeEmail(root, env)
  email() // Reject partial or corrupted mail setup before opening registration.
  const options: CloudOptions = {
    auth: {
      get adminAccountIds() { return readAdminIds(root, env.MAXFO_ADMIN_IDS) },
      get email() { return email() },
    },
    files: {objectRoot: join(root, 'objects')},
  }
  const feed = new ChangeFeed()
  let pg: PostgresCloud | undefined
  let sqlite: SqliteStore | undefined
  let opening: Promise<Cloud> | undefined
  async function open() {
    let service: Cloud
    if (postgres) {
      pg = await createPostgresCloud(env.MAXFO_DATABASE_URL || {}, { ...options, workers })
      service = pg
    } else {
      sqlite = new SqliteStore(join(root, 'cloud.sqlite'))
      service = createCloud(sqlite, options)
    }
    service.subscribe((ids, kind) => feed.publish(ids, kind))
    return service
  }
  function instance() {
    return opening ??= open().catch(error => { opening = undefined; throw error })
  }
  // A paused restart can still answer health checks. The first admitted
  // request initializes the store if startup had to defer it.
  await initializeWhenAvailable(root, instance)
  const guarded = guardCloud(root, {
    subscribe: feed.subscribe,
    call: async (...args) => (await instance()).call(...args),
    authenticate: async token => (await instance()).authenticate(token),
  })
  const shutdown = async () => {
    guarded.close()
    await opening?.catch(() => undefined)
    await pg?.close()
    sqlite?.close()
  }
  const listener = await listenCloud(guarded.cloud, {host, port, tls, behindProxy: env.MAXFO_CLOUD_PROXY === '1'})
    .catch(async error => { await shutdown(); throw error })
  console.log('MaxFoAIchat cloud', listener.url, postgres ? 'PostgreSQL' : 'SQLite · 本机开发')
  let closing = false
  const stop = () => {
    if (closing) return
    closing = true
    void listener.close().then(shutdown).catch(() => { process.exitCode = 1 })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

void main().catch(error => {
  const code = error instanceof Error && /^CLOUD_[A-Z_]+$/.test(error.message)
    ? error.message : 'CLOUD_START_FAILED'
  console.error(code, code === 'CLOUD_MAIL_CONFIG_INVALID' ? '请检查服务器发信配置和文件权限'
    : '请检查监听端口、TLS 文件、数据目录和数据库连接')
  process.exitCode = 1
})
