import type { Session } from '../auth/index.ts'

export type Input = Record<string, unknown>
/** Only a committed message write is known to leave session authority unchanged. */
export type ChangeKind = 'message'
export type Notify = (accountIds: string[], kind?: ChangeKind) => void
export type CloudCall = (action: string, input: Input, token?: string) => Promise<unknown>
export interface Cloud {
  call: CloudCall
  authenticate: (token: string) => Promise<Session>
  subscribe: (notify: Notify) => () => void
}

/** Only stable error names cross the API. Never echo a log, SQL detail or a path. */
export function errorCode(error: unknown): string {
  const candidates = [
    error instanceof Error ? error.message : undefined,
    error && typeof error === 'object' && 'code' in error ? error.code : undefined,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^(AUTH|CHAT|CLOUD|CONTROL|FILES?|SYNC)_[A-Z0-9_]{1,80}$/.test(candidate)) {
      return candidate
    }
  }
  return 'CLOUD_FAILURE'
}

export function errorStatus(code: string) {
  if (/(_UNAUTHORIZED|_UNAUTHENTICATED|_TOKEN_(INVALID|EXPIRED)|_SESSION_(INVALID|EXPIRED)|_INVALID_SESSION|_LOGIN_FAILED)$/.test(code)) return 401
  if (/(_DENIED|_FORBIDDEN|_REVOKED|_BLOCKED)$/.test(code)) return 403
  if (/(_NOT_FOUND|_UNKNOWN_ACTION)$/.test(code)) return 404
  if (/(_CONFLICT|_STALE|_DUPLICATE|_TAKEN)$/.test(code)) return 409
  if (code === 'CLOUD_TOO_LARGE') return 413
  if (code === 'CLOUD_CONTENT_TYPE') return 415
  if (/(_RATE_LIMIT|_RATE_LIMITED)$/.test(code)) return 429
  if (code === 'CLOUD_BUSY' || code === 'CLOUD_UNAVAILABLE' || code === 'CLOUD_RESULT_UNKNOWN') return 503
  if (code === 'CLOUD_FAILURE') return 500
  return 400
}

export function parseRequest(value: unknown): {action: string, input: Input} {
  if (!isRecord(value) || Object.keys(value).some(k => k !== 'action' && k !== 'input') ||
    typeof value.action !== 'string' || !/^[a-z]+(?:\.[a-zA-Z][a-zA-Z0-9]*){1,4}$/.test(value.action) ||
    value.action.length > 100 || !isRecord(value.input)) throw new Error('CLOUD_INVALID_REQUEST')
  return {action: value.action, input: value.input}
}

export function isRecord(value: unknown): value is Input {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validToken(token: unknown): token is string {
  return typeof token === 'string' && /^[a-zA-Z0-9_.~-]{1,1024}$/.test(token)
}

/** Notifications are lossy wake-ups, never an authority or part of a commit. */
export class ChangeFeed {
  readonly #listeners = new Set<Notify>()
  subscribe = (listener: Notify) => {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }
  publish(accountIds: string[], kind?: ChangeKind) {
    if (!accountIds.length) return
    for (const listener of this.#listeners) {
      try {
        listener([...new Set(accountIds)], kind)
      } catch { /* isolate observers from committed calls */ }
    }
  }
}
