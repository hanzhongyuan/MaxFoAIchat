import { randomInt } from 'node:crypto'
import { WebSocket } from 'ws'
import type { Session } from '../auth/index.ts'
import { isRecord, parseRequest, validToken, type Cloud } from './protocol.ts'

export interface CloudClient extends Pick<Cloud, 'call' | 'authenticate'> {
  watch: (token: string, onChange: () => void, onExpired?: () => void) => () => void
}

export interface ClientOptions {
  timeoutMs?: number
  reconnectMaxMs?: number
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

  const call: CloudClient['call'] = async (action, input, token) => {
    if (token !== undefined && !validToken(token)) throw new Error('CLOUD_UNAUTHORIZED')
    const body = JSON.stringify(parseRequest({action, input}))
    let result: unknown
    let ok = false
    try {
      const response = await fetch(address, {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
      })
      ok = response.ok
      result = await response.json()
    } catch {
      // The peer could have committed before this response was lost.
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    if (isRecord(result)) {
      if (ok && Object.hasOwn(result, 'data')) return result.data
      if (!ok && typeof result.error === 'string' && /^[A-Z][A-Z0-9_]{1,96}$/.test(result.error)) {
        throw new Error(result.error)
      }
    }
    throw new Error('CLOUD_RESULT_UNKNOWN')
  }
  return {
    call,
    authenticate: token => call('auth.me', {}, token) as Promise<Session>,
    watch(token, onChange, onExpired) {
      if (!validToken(token)) throw new Error('CLOUD_UNAUTHORIZED')
      let stopped = false
      let timer: NodeJS.Timeout | undefined
      let socket: WebSocket | undefined
      let failures = 0
      const connect = () => {
        const active = socket = new WebSocket(events, {
          handshakeTimeout: 10_000, maxPayload: 1024, followRedirects: false, perMessageDeflate: false,
        })
        active.on('error', () => active.terminate())
        active.on('open', () => { if (!stopped) active.send(JSON.stringify({ token })) })
        active.on('message', body => {
          if (stopped) return
          let event: unknown
          try { event = JSON.parse(body.toString()) } catch { return active.terminate() }
          if (!isRecord(event) || (event.type !== 'ready' && event.type !== 'changed')) return active.terminate()
          failures = 0
          void Promise.resolve().then(() => {
            if (!stopped) return onChange()
          }).catch(() => { /* the host owns catch-up errors */ })
        })
        active.on('close', code => {
          if (stopped) return
          if (code === 1008) {
            stopped = true
            void Promise.resolve().then(onExpired).catch(() => undefined)
            return
          }
          const backoff = Math.min(options.reconnectMaxMs ?? 30_000, 500 * 2 ** Math.min(8, failures++))
          timer = setTimeout(connect, backoff + randomInt(200))
          timer.unref()
        })
      }
      connect()
      return () => {
        stopped = true
        clearTimeout(timer)
        socket?.terminate()
      }
    },
  }
}
