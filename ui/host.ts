import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { AppState, Command, HostResponse, Input } from '../src/shared/api.ts'

export type Notice = (message: string, kind?: 'ok' | 'error') => void
export type Section = 'account' | 'models' | 'memory' | 'knowledge' | 'skills' | 'prompts' | 'tools' | 'activity'
export type Page = 'recent' | 'direct' | 'ai' | 'agent' | 'groups' | 'contacts' | 'settings'

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : '操作未完成，请重试'
}

export class HostError extends Error {}
class WindowExpired extends HostError {}

async function request(action: string, input: Input, signal: AbortSignal): Promise<HostResponse> {
  let response: Response
  try {
    response = await fetch('/api', {
      method: 'POST', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ action, input }), signal
    })
  } catch {
    throw new HostError(signal.aborted ? '本机响应超时，请先检查处理结果' : '连接不到本机服务，请检查服务是否运行')
  }
  if (response.status === 401) throw new WindowExpired('本机窗口会话已过期，请重新连接')
  const body: unknown = await response.json().catch(() => null)
  if (!body || typeof body !== 'object') throw new HostError('本机服务未返回可用数据')
  if ('error' in body && typeof body.error === 'string') throw new Error(body.error)
  if (!response.ok || !('data' in body) || !body.data || typeof body.data !== 'object') {
    throw new HostError('请求未完成，请检查本机服务')
  }
  return body as HostResponse
}

/** Do not keep message bodies, credentials or user identity in browser storage. */
export function useHost() {
  const state = shallowRef<AppState>()
  const failure = ref('')
  const toast = ref<{ text: string, kind: 'ok' | 'error' }>()
  let toastTimer: number | undefined
  let timer: number | undefined
  let serial = 0
  let applied = 0
  let sessionEpoch = 0
  let authBusy = false
  let polling = false
  let trials = 0
  let stopped = false
  let expired = false
  const pending = new Set<AbortController>()
  const notify: Notice = (text, kind = 'ok') => {
    window.clearTimeout(toastTimer)
    toast.value = { text, kind }
    toastTimer = window.setTimeout(() => { toast.value = undefined }, kind === 'ok' ? 3200 : 7500)
  }

  function transition() {
    sessionEpoch++
    toast.value = undefined
    for (const op of pending) op.abort()
  }

  async function call(action: string, input: Input = {}, quiet = false) {
    const auth = ['login', 'register', 'logout', 'changePassword', 'identity.rebuild'].includes(action)
    if (authBusy || stopped) throw new Error('会话正在切换')
    if (auth) {
      authBusy = true
      transition()
    }
    const op = new AbortController()
    const epoch = sessionEpoch
    const id = ++serial
    pending.add(op)
    const backgroundExtraction = action === 'memory.extract' && input.background === true
    // Session serializes window commands. Polling behind a long trial would report a spurious outage.
    const trial = action === 'skill.trial'
    if (trial) trials++
    const budget = trial ? state.value?.skillTrialBudgetMs ?? 0 : 0
    const wait = action === 'state' || backgroundExtraction ? 12000 : Math.min(2_147_483_647, Math.max(180000, budget + 12000))
    const timeout = window.setTimeout(() => op.abort(), wait)
    try {
      const { data, result } = await request(action, input, op.signal)
      if (epoch !== sessionEpoch || stopped) throw new Error('会话已切换')
      if (id >= applied) {
        if (state.value && (state.value.session?.accountId !== data.session?.accountId
          || state.value.session?.deviceId !== data.session?.deviceId)) {
          pending.delete(op)
          transition()
        }
        applied = id
        failure.value = ''
        state.value = Array.isArray(data.devices) ? data : { ...data, devices: [] }
      }
      return result
    } catch (error) {
      if (epoch === sessionEpoch && !stopped && id >= applied) {
        if (error instanceof WindowExpired) {
          expired = true
          window.clearTimeout(timer)
          state.value = undefined
          transition()
        }
        // A missing acknowledgement has its own receipt check in the extraction sheet.
        if (!backgroundExtraction || error instanceof WindowExpired) {
          if (error instanceof HostError || quiet) failure.value = errorText(error)
          if (!quiet) notify(errorText(error), 'error')
        }
      }
      throw error
    } finally {
      window.clearTimeout(timeout)
      pending.delete(op)
      if (trial) { trials--; schedule() }
      if (auth) {
        authBusy = false
        schedule()
      }
    }
  }

  const command: Command = (action, input) => call(action, input)
  function schedule() {
    window.clearTimeout(timer)
    if (stopped || expired || polling || authBusy || trials) return
    timer = window.setTimeout(autoRefresh, document.hidden || !state.value?.session ? 15000 : 3500)
  }
  function autoRefresh() {
    if (!stopped && !expired) void refresh()
  }
  async function refresh() {
    if (expired) { window.location.reload(); return }
    if (polling || authBusy || stopped || trials) return
    polling = true
    window.clearTimeout(timer)
    try {
      await call('state', {}, true)
    } catch {
      // Transport errors keep the last valid session visible with a retry action.
    } finally {
      polling = false
      schedule()
    }
  }
  const foreground = () => { if (document.hidden) schedule(); else autoRefresh() }
  onMounted(() => {
    void refresh()
    document.addEventListener('visibilitychange', foreground)
    window.addEventListener('online', foreground)
  })
  onBeforeUnmount(() => {
    stopped = true
    transition()
    window.clearTimeout(timer)
    window.clearTimeout(toastTimer)
    document.removeEventListener('visibilitychange', foreground)
    window.removeEventListener('online', foreground)
  })
  return { state, command, refresh, failure, notify, toast }
}

/** A retry of an unanswered operation uses its original request ID. */
export function operationId() {
  let last = ''
  let id = ''
  return {
    for(input: unknown) {
      const fingerprint = JSON.stringify(input)
      if (last !== fingerprint) {
        last = fingerprint
        id = crypto.randomUUID()
      }
      return id
    },
    clear() { last = ''; id = '' }
  }
}
