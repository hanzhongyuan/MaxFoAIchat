import { randomInt } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import type { Session } from '../auth/index.ts'
import { isRecord, parseRequest, validToken, type Cloud } from './protocol.ts'

export interface CloudClient extends Pick<Cloud, 'call' | 'authenticate'> {
  watch: (token: string, onChange: () => void, onExpired?: () => void, onDisconnected?: () => void) => () => void
}

export interface ClientOptions {
  /** Total HTTP deadline, including all attempts and backoff. */
  timeoutMs?: number
  readRetries?: number
  readRetryBaseMs?: number
  reconnectMaxMs?: number
  /** Time allowed for each of the WebSocket upgrade and the authenticated ready frame. */
  watchReadyTimeoutMs?: number
  /** Keep this above the server's heartbeat interval, including expected network delays. */
  watchIdleTimeoutMs?: number
}

// Explicitly opt in reads. New commands and lost mutation responses must go
// through their owning workflow's receipt/confirmation path.
const repeatable = new Set([
  'auth.me', 'auth.emailStatus', 'auth.devices', 'auth.notices', 'auth.history', 'auth.keys',
  'chat.state', 'chat.templates', 'chat.searchFriend', 'chat.room', 'chat.messages', 'chat.receipt',
  'files.status', 'files.inspect', 'files.get',
])

function retryAfter(value: string | null) {
  if (!value) return 0
  if (/^\d+$/.test(value)) return Number(value) * 1000
  return Math.max(0, Date.parse(value) - Date.now()) || 0
}

/** For the trusted host. The renderer never receives a bearer token. */
export function createCloudClient(url: string, options: ClientOptions = {}): CloudClient {
  const base = new URL(url)
  const testHost = ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)
  if ((base.protocol !== 'https:' && !(testHost && base.protocol === 'http:')) ||
    base.username || base.password || base.search || base.hash) throw new Error('CLOUD_INVALID_URL')
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  const address = new URL('api/cloud', base)
  const events = new URL('api/events', base)
  events.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
  const budget = options.timeoutMs ?? 30_000
  const retries = options.readRetries ?? 2
  const backoff = options.readRetryBaseMs ?? 250
  if (!Number.isInteger(budget) || budget < 1 || budget > 2_147_483_647 ||
      !Number.isInteger(retries) || retries < 0 || retries > 5 ||
      !Number.isInteger(backoff) || backoff < 1 || backoff > 30_000) throw new Error('CLOUD_INVALID_CONFIG')

  const call: CloudClient['call'] = async (action, input, token) => {
    if (token !== undefined && !validToken(token)) throw new Error('CLOUD_UNAUTHORIZED')
    const body = JSON.stringify(parseRequest({action, input}))
    const deadline = performance.now() + budget
    const limit = repeatable.has(action) ? retries : 0
    let failure = 'CLOUD_RESULT_UNKNOWN'
    for (let attempt = 0; attempt <= limit; attempt++) {
      const left = Math.ceil(deadline - performance.now())
      if (left <= 0) break
      const slice = attempt === limit ? left : Math.ceil(left * 0.6)
      let retry = true
      let minimumWait = 0
      failure = 'CLOUD_RESULT_UNKNOWN'
      try {
        const response = await fetch(address, {
          method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(slice),
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: 'Bearer ' + token } : {}),
          },
        })
        retry = response.ok || [408, 502, 503, 504].includes(response.status)
        minimumWait = retryAfter(response.headers.get('retry-after'))
        const result: unknown = await response.json()
        if (isRecord(result)) {
          if (response.ok && Object.hasOwn(result, 'data')) return result.data
          if (!response.ok && typeof result.error === 'string' && /^[A-Z][A-Z0-9_]{1,96}$/.test(result.error)) {
            failure = result.error
            retry &&= ['CLOUD_BUSY', 'CLOUD_UNAVAILABLE', 'CLOUD_RESULT_UNKNOWN'].includes(failure)
          }
        }
      } catch {
        // A dropped connection, timeout or partial body cannot prove a write failed.
      }
      if (!retry || attempt === limit) break
      const wait = backoff * 2 ** attempt
      const pause = Math.max(minimumWait, randomInt(Math.ceil(wait / 2), wait + 1))
      if (performance.now() + pause >= deadline) break
      await delay(pause)
    }
    throw new Error(failure)
  }
  return {
    call,
    authenticate: token => call('auth.me', {}, token) as Promise<Session>,
    watch(token, onChange, onExpired, onDisconnected) {
      if (!validToken(token)) throw new Error('CLOUD_UNAUTHORIZED')
      const readyMs = options.watchReadyTimeoutMs ?? 20_000
      const idleMs = options.watchIdleTimeoutMs ?? 75_000
      const maxBackoff = options.reconnectMaxMs ?? 30_000
      if (![readyMs, idleMs, maxBackoff].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647)) {
        throw new Error('CLOUD_INVALID_CONFIG')
      }
      let stopped = false
      let timer: NodeJS.Timeout | undefined
      let watchdog: NodeJS.Timeout | undefined
      let socket: WebSocket | undefined
      let failures = 0
      const connect = () => {
        if (stopped) return
        let readyAt: number | undefined
        const active = socket = new WebSocket(events, {
          handshakeTimeout: readyMs, maxPayload: 1024, followRedirects: false, perMessageDeflate: false,
        })
        active.on('error', () => active.terminate())
        active.on('open', () => {
          if (stopped) return
          watchdog = setTimeout(() => active.terminate(), readyMs).unref()
          active.send(JSON.stringify({ token }))
        })
        // Pings can precede authentication. They must not extend the ready deadline.
        active.on('ping', () => {
          if (!stopped && readyAt !== undefined && active.readyState === WebSocket.OPEN) watchdog?.refresh()
        })
        active.on('message', body => {
          if (stopped || active.readyState !== WebSocket.OPEN) return
          let event: unknown
          try { event = JSON.parse(body.toString()) } catch { return active.terminate() }
          if (!isRecord(event) || event.type !== (readyAt === undefined ? 'ready' : 'changed')) return active.terminate()
          if (readyAt === undefined) {
            readyAt = performance.now()
            clearTimeout(watchdog)
            watchdog = setTimeout(() => active.terminate(), idleMs).unref()
          } else watchdog?.refresh()
          void Promise.resolve().then(() => {
            if (!stopped) return onChange()
          }).catch(() => { /* the host owns catch-up errors */ })
        })
        active.on('close', code => {
          clearTimeout(watchdog)
          socket = undefined
          if (stopped) return
          if (code === 1008) {
            void Promise.resolve().then(() => { if (!stopped) return onExpired?.() }).catch(() => undefined)
            return
          }
          void Promise.resolve().then(() => { if (!stopped) return onDisconnected?.() }).catch(() => undefined)
          // A rapidly flapping link can repeatedly reach ready. Keep the backoff
          // until the connection has survived a full default heartbeat interval.
          if (readyAt !== undefined && performance.now() - readyAt >= 30_000) failures = 0
          const backoff = Math.min(maxBackoff, 500 * 2 ** Math.min(8, failures++))
          timer = setTimeout(connect, randomInt(Math.ceil(backoff / 2), backoff + 1))
          timer.unref()
        })
      }
      connect()
      return () => {
        stopped = true
        clearTimeout(timer)
        clearTimeout(watchdog)
        socket?.terminate()
      }
    },
  }
}
