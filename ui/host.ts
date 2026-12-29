import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { AppState, Command, HostResponse, Input } from '../src/shared/api.ts'
import {directoryActions,localEdits,localLookups} from '../src/shared/interactive-actions.ts'

export type Notice = (message: string, kind?: 'ok' | 'error') => void
export type Section = 'account' | 'models' | 'roles' | 'agents' | 'memory' | 'knowledge' | 'skills' | 'prompts' | 'tools' | 'mcp' | 'activity'
export type Page = 'recent' | 'direct' | 'ai' | 'agent' | 'groups' | 'contacts' | 'system' | 'settings'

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

// These replies carry only a result and an empty placeholder snapshot.
export function isLocalInspection(action: string) {
  return action.startsWith('harness.') || action === 'task.flow' || action.startsWith('task.flow.') || action === 'codex.models'
}

/** Do not keep message bodies, credentials or user identity in browser storage. */
export function useHost() {
  const state = shallowRef<AppState>()
  const failure = ref('')
  const refreshing = ref(false)
  const slowRefresh = ref(false)
  const toast = ref<{ text: string, kind: 'ok' | 'error' }>()
  let toastTimer: number | undefined
  let timer: number | undefined
  let serial = 0
  let applied = 0
  let opening = 0
  let sessionEpoch = 0
  let authBusy = false
  let polling: AbortController | undefined
  let delivery: {op:AbortController,ids:string[]} | undefined
  let deliveryTimer: number | undefined
  let refreshQueued = false
  const retryRead = Symbol('retry read')
  let failures = 0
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
    window.clearTimeout(deliveryTimer)
    delivery=undefined
    refreshQueued = false
    failures = 0
    toast.value = undefined
    for (const op of pending) op.abort()
  }

  async function call(action: string, input: Input = {}, quiet = false, op = new AbortController()) {
    const authForm = action === 'login' || action === 'register' || action === 'email.login'
    const auth = authForm || ['logout', 'changePassword', 'identity.rebuild'].includes(action)
    const localInspection = isLocalInspection(action)
    if (authBusy || stopped) throw new Error('会话正在切换')
    if (localInspection && (!state.value?.session || state.value.session.locked)) throw new Error('请在登录后打开当前会话')
    if (auth) {
      authBusy = true
      transition()
      if (authForm) failure.value = ''
    }
    const epoch = sessionEpoch
    const id = ++serial
    pending.add(op)
    const backgroundExtraction = action === 'memory.extract' && input.background === true
    // Session serializes window commands. Polling behind a long trial would report a spurious outage.
    const marketSearch = action === 'mcp.market.search'
    const trial = action === 'skill.trial' || action === 'project.suggestPlan' || marketSearch || action === 'prompt.save' && input.trial===true
    if (trial) trials++
    const budget = marketSearch ? 300_000 : trial ? state.value?.skillTrialBudgetMs ?? 0 : 0
    // A state read can include a 30 s cloud round trip. Keep its last snapshot
    // visible while waiting, with a bounded lifetime even on a half-open link.
    const wait = action === 'state' ? 60000 : backgroundExtraction ? 12000
      : Math.min(2_147_483_647, Math.max(180000, budget + 12000))
    const delayed = action === 'state' ? window.setTimeout(() => {
      if (!op.signal.aborted && id >= applied) slowRefresh.value = true
    }, 12000) : undefined
    const timeout = window.setTimeout(() => op.abort(), wait)
    try {
      const interactive=!!state.value?.interactiveDirectory
      const directory=interactive&&directoryActions.has(action)
      const quick=interactive&&(localLookups.has(action)||localEdits.has(action))
      const room = directory||['open','draft','read','history.page'].includes(action)
        ? state.value?.conversations.find(c=>c.id===input.conversationId) : undefined
      const page = action==='history.page'
      if (page && input.viewKey && room?.viewKey!==input.viewKey) throw new Error('会话已切换')
      const resultOnly = localInspection || quick&&localLookups.has(action)||action==='agent.capabilities' || !!room?.viewKey && (page||action==='draft'||action==='read')
      const local = directory||quick?{...input,interactive:true,...(directory&&state.value?.directoryOutbox&&{syncOnConnect:true}),...(directory&&room&&{
        viewKey:input.viewKey??room.viewKey,revision:input.revision??room.revision})}:
        action==='agent.capabilities' ? {...input,resultOnly:true} : room && (!page||resultOnly) ? { ...input, localOnly:true,
        ...(resultOnly&&{resultOnly:true}), ...(page&&{revision:input.revision??room.revision}),
        ...(room.viewKey&&{viewKey:input.viewKey??room.viewKey}) } : input
      if(action==='open') opening=id
      const { data, result } = await request(action, local, op.signal)
      if (epoch !== sessionEpoch || stopped) throw new Error('会话已切换')
      if(action==='send.wait'&&op.signal.aborted)return
      if(action==='read'&&room?.viewKey&&result&&typeof result==='object'&&'unread' in result){
        const view=state.value, unread=result.unread
        const current=view?.conversations.find(c=>c.id===room.id)
        if(view&&current&&current.viewKey===room.viewKey&&current.lastSeq===room.lastSeq&&
          typeof unread==='number'&&Number.isSafeInteger(unread)&&unread>=0&&unread<current.unread){
          state.value={...view,conversations:view.conversations.map(c=>c===current?{...c,unread}:c)}
        }
      }
      if (action==='open'&&opening!==id) return result
      const localAck = resultOnly || !!room&&action==='draft' || action==='system.detail' || action.startsWith('system.feedback.')
      // If a newer click already won, take a fresh view instead of replacing
      // that chat with a late receipt or hiding the newly confirmed member.
      if(!localAck&&id<applied&&(directory||quick||action==='server.reconnect')){
        if(state.value?.initializing)await call('state',{},true)
        else await call('directory.view',{localOnly:true},true)
        return result
      }
      if (!localAck && id >= applied) {
        if (state.value && (state.value.session?.accountId !== data.session?.accountId
          || state.value.session?.deviceId !== data.session?.deviceId)) {
          pending.delete(op)
          transition()
        }
        applied = id
        failure.value = ''
        slowRefresh.value = false
        state.value = Array.isArray(data.devices) ? data : { ...data, devices: [] }
        if(action!=='send.wait'&&(delivery||data.sendingIds?.length))watchDelivery()
      }
      return result
    } catch (error) {
      if (epoch === sessionEpoch && !stopped && id >= applied && op.signal.reason !== retryRead) {
        if (error instanceof WindowExpired) {
          expired = true
          window.clearTimeout(timer)
          state.value = undefined
          transition()
        }
        // AuthView owns login and registration failures. Extraction has its
        // own receipt check. An expired window needs the global reload action.
        if (error instanceof WindowExpired || (!localInspection && !authForm && !action.startsWith('email.') && !action.startsWith('model.') && !action.startsWith('featured.') && !backgroundExtraction)) {
          if (error instanceof HostError || quiet) failure.value = errorText(error)
          if (!localInspection && !quiet && !authForm) notify(errorText(error), 'error')
        }
      }
      throw error
    } finally {
      window.clearTimeout(delayed)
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
  // Wait only on this desktop's send queue. Neither the cloud poll nor a long
  // project refresh is on the path between a server receipt and its bubble.
  function watchDelivery() {
    if(stopped||expired||authBusy)return
    const ids=state.value?.sendingIds?.slice(0,256)??[]
    if(delivery&&ids.length&&ids.every(id=>delivery!.ids.includes(id)))return
    delivery?.op.abort(retryRead)
    delivery=undefined
    window.clearTimeout(deliveryTimer)
    if(!ids.length)return
    const current=delivery={op:new AbortController(),ids}
    let delay=30
    void call('send.wait',{ids},true,current.op).catch(()=>{delay=1500}).finally(()=>{
      if(delivery!==current)return
      delivery=undefined
      if(!stopped&&!expired&&state.value?.sendingIds?.length)deliveryTimer=window.setTimeout(watchDelivery,delay)
    })
  }
  function schedule() {
    window.clearTimeout(timer)
    if (stopped || expired || polling || authBusy || trials) return
    const interval = document.hidden || !state.value?.session ? 15000 : 3500
    timer = window.setTimeout(autoRefresh, Math.min(30000, interval * 2 ** failures))
  }
  function autoRefresh() {
    if (!stopped && !expired) void refresh()
  }
  async function refresh() {
    if (polling || authBusy || stopped || expired || trials) return
    const op = polling = new AbortController()
    refreshing.value = true
    window.clearTimeout(timer)
    try {
      await call('state', {}, true, op)
      failures = 0
    } catch {
      if (op.signal.reason !== retryRead && failure.value) failures = Math.min(4, failures + 1)
    } finally {
      polling = undefined
      refreshing.value = slowRefresh.value = false
      const again = refreshQueued
      refreshQueued = false
      if (again && !authBusy && !trials) autoRefresh()
      else schedule()
    }
  }
  function retry() {
    if (expired) { window.location.reload(); return }
    if (!polling) { autoRefresh(); return }
    if (!slowRefresh.value) return
    // Replace only this read. Never replay a send or any other command.
    refreshQueued = true
    polling.abort(retryRead)
  }
  function foreground() {
    if (document.hidden) schedule()
    else if (polling) refreshQueued = true
    else autoRefresh()
  }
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
  return { state, command, retry, refreshing, slowRefresh, failure, notify, toast }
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
