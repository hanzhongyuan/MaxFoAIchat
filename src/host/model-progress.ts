import type { ModelReconnect } from '../shared/api.ts'

/** undefined means the transport is no longer reconnecting. No raw provider messages here. */
export type ReconnectObserver = (progress?: ModelReconnect) => void

export function reconnectText(progress: ModelReconnect) {
  return '正在重新连接模型…' + (progress.attempt && progress.total ? ' ' + progress.attempt + '/' + progress.total : '')
}

/** Keep only counts supplied by a trusted adapter, never diagnostics or provider payloads. */
export function reconnectCounts({attempt, total}: ModelReconnect): ModelReconnect {
  return attempt && total && Number.isSafeInteger(attempt) && Number.isSafeInteger(total) &&
    attempt >= 1 && attempt <= total && total <= 999 ? {attempt, total} : {}
}
