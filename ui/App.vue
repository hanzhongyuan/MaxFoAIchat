<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { AlertCircle, ArrowRight, Check, Copy, KeyRound, LoaderCircle, RefreshCw, X } from 'lucide-vue-next'
import { useHost } from './host.ts'
import type { Command } from '../src/shared/api.ts'
import AuthView from './components/AuthView.vue'
import ModelConnection from './features/ModelConnection.vue'
import Sheet from './components/Sheet.vue'
import Workspace from './Workspace.vue'
import ForgotPassword from './recovery/ForgotPassword.vue'
import EmailReset from './recovery/EmailReset.vue'

const { state, command:send, retry, refreshing, slowRefresh, failure, notify, toast } = useHost()
const standalone = computed(() => state.value?.standalone === true)
const refreshingServer = ref(false)
const remoteUser = computed(() => {
  const data=state.value, user=data?.session
  if(!standalone.value && data?.mode==='remote' && user && !user.locked && !data.modelSetupRequired) return user.accountId+':'+user.deviceId
})
const disconnected = computed(() => !!remoteUser.value && (!state.value?.online || !!state.value.realtimeDisconnected))
let attempt=0
let stopReconnect:(()=>void)|undefined
watch(remoteUser,()=>{attempt++;refreshingServer.value=false},{flush:'sync'})
watch([()=>!!state.value,standalone,disconnected], ([ready,local,offline])=>{
  if (ready && !local) window.maxfoDesktop?.setConnection?.(!offline)
},{immediate:true})
async function reconnect() {
  if(!remoteUser.value || refreshingServer.value)return
  const ticket=++attempt
  refreshingServer.value=true
  try {
    const ok=await send('server.reconnect')
    if(ticket!==attempt)return
    if(!ok)notify('暂时连不上服务器，已保留本机内容，会自动重试。','error')
    else notify(state.value?.realtimeDisconnected?'同步已恢复，正在重连实时通知。':'服务器已连接，正在同步。')
  }catch{/* useHost reports the request error, unless the account has changed. */}
  finally{if(ticket===attempt)refreshingServer.value=false}
}
onMounted(()=>{stopReconnect=window.maxfoDesktop?.onReconnect?.(reconnect)})
onBeforeUnmount(()=>{
  attempt++
  stopReconnect?.()
  if(disconnected.value)window.maxfoDesktop?.setConnection?.(true)
})
const material = ref<{ code?: string, recoveryKey?: string }>()
const copied = ref('')
const saveError = ref('')
let copyTicket = 0
const recovering = ref<'email' | 'legacy'>()
function passwordReset() {
  recovering.value = undefined
  notify('密码已重置，请使用新密码登录')
}
const command:Command = async (action,input) => {
  const bound = !!state.value?.session?.email
  const result = await send(action,input)
  if (standalone.value || !result || typeof result !== 'object') return result
  if (action==='register' && !input?.email && state.value?.session) {
    const code = 'code' in result && typeof result.code === 'string' ? result.code : undefined
    const recoveryKey = 'recoveryKey' in result && typeof result.recoveryKey === 'string' ? result.recoveryKey : undefined
    if (code || recoveryKey) material.value = {code,recoveryKey}
  }
  if (action==='changePassword' && !bound && 'code' in result && typeof result.code==='string') {
    material.value = {code:result.code}
  }
  if (action==='identity.rebuild' && 'recoveryKey' in result && typeof result.recoveryKey==='string') {
    material.value = {recoveryKey:result.recoveryKey}
  }
  return result
}
function discard() {
  recovering.value = undefined
  material.value = undefined
}
watch(material, () => {
  copyTicket++
  copied.value = ''
  saveError.value = ''
}, { flush: 'sync' })
watch([() => state.value?.session?.accountId, standalone], discard, { flush: 'sync' })
async function copy(value: string, key: string) {
  const ticket = ++copyTicket
  copied.value = ''
  saveError.value = ''
  try {
    await navigator.clipboard.writeText(value)
    if (ticket === copyTicket) copied.value = key
  } catch {
    if (ticket === copyTicket) saveError.value = '无法写入剪贴板，请选中上方内容手动复制。'
  }
}
</script>
<template>
  <div class="frame">
    <div v-if="failure || slowRefresh" class="transport m-row" role="status">
      <AlertCircle :size="16"/>
      <span v-if="slowRefresh" class="m-clip">{{ standalone ? '本机响应较慢，暂时显示上次收到的内容' : state?.session ? '同步较慢，暂时显示上次收到的内容' : '连接较慢，正在等待响应' }}</span>
      <span v-else class="m-clip">{{ failure }}</span>
      <button @click="retry" class="m-text" :disabled="refreshing && !slowRefresh">
        <RefreshCw :size="14"/>{{ refreshing && !slowRefresh ? '正在重试' : '重试' }}
      </button>
    </div>
    <div v-if="standalone && (!state?.session || state.session.locked || state.initializing)" class="starting m-empty">
      <span v-if="state?.initializing" class="m-row" role="status"><LoaderCircle :size="17" class="m-spinner"/>正在打开本机工作台…</span>
      <template v-else>
        <h3>暂时无法打开本机工作台</h3>
        <button v-if="!failure && !slowRefresh" class="m-text" :disabled="refreshing" @click="retry">重试</button>
      </template>
    </div>
    <main v-else-if="!standalone && state?.session && !state.session.locked && (state.modelSetupRequired || state.initializing)"
      :key="state.session.accountId+':'+state.session.deviceId" class="model-onboarding">
      <section class="model-card" aria-labelledby="setup-title">
        <div class="model-header m-row">
          <img src="/mark-48.png" srcset="/mark-256.png 2x" width="40" height="40" alt="">
          <div class="m-grow">
            <h1 id="setup-title">{{ state.modelSetupRequired ? '配置模型' : '正在同步账号' }}</h1>
            <p class="m-muted m-clip">{{ state.session.username }}</p>
          </div>
          <button class="m-text" @click="command('logout').catch(()=>{})">退出账号</button>
        </div>
        <ModelConnection v-if="state.modelSetupRequired && state.settings" first :model="state.settings.model" :command="command"/>
        <div v-else-if="disconnected" class="m-row" role="status">
          <span class="m-grow">暂时连不上服务器，正在等待同步账号。</span>
          <button class="m-link" @click="reconnect" :disabled="refreshingServer">{{ refreshingServer?'正在重连…':'立即重连' }}</button>
        </div>
        <span v-else class="m-row" role="status"><LoaderCircle :size="17" class="m-spinner"/>正在确认本机配置…</span>
      </section>
    </main>
    <Workspace v-else-if="state?.session" :key="state.session.accountId+':'+state.session.deviceId+':'+state.session.locked+':'+standalone"
      :state="state" :command="command" :notify="notify" :reconnecting="refreshingServer" @reconnect="reconnect" />
    <AuthView v-else-if="state && !standalone" :mode="state.mode" :email-enabled="state.emailEnabled" :command="command"
      @recover="recovering=state.mode==='remote' && state.emailEnabled ? 'email':'legacy'"/>
    <div v-else class="starting m-empty">
      <img src="/mark-256.png" width="58" height="58" alt="MaxFoAIchat">
      <template v-if="failure"><h3>暂时无法打开协作台</h3><p>确认本机服务已启动后重试。</p></template>
      <span v-else class="m-row" role="status"><LoaderCircle :size="17" class="m-spinner"/>正在连接本机服务</span>
    </div>
    <EmailReset v-if="recovering==='email' && state && !state.session" :command="command"
      @back="recovering=undefined" @legacy="recovering='legacy'" @reset="passwordReset"/>
    <ForgotPassword v-if="recovering==='legacy' && state && !state.session" :command="command" @back="recovering=undefined"/>
    <div v-if="toast" :class="['toast','m-row',toast.kind]" role="status">
      <component :is="toast.kind === 'ok' ? Check : AlertCircle" :size="18"/>
      <span>{{ toast.text }}</span><button class="m-icon" aria-label="关闭提示" @click="toast=undefined"><X :size="16"/></button>
    </div>
    <Sheet v-if="material" title="保存恢复资料" required>
      <div class="m-form">
        <p class="m-muted">请分别存入安全的地方。关闭后，此处不再显示这些内容。</p>
        <div v-if="material.code" class="secret">
          <div class="m-row"><KeyRound :size="17"/><strong class="m-grow">账号恢复码</strong>
            <button class="m-text" @click="copy(material.code,'code')"><Copy :size="14"/>{{ copied==='code'?'已复制':'复制' }}</button>
          </div>
          <p>忘记密码时用于核实账号，由管理员协助重置。</p><code>{{ material.code }}</code>
        </div>
        <div v-if="material.recoveryKey" class="secret">
          <div class="m-row"><KeyRound :size="17"/><strong class="m-grow">历史恢复密钥</strong>
            <button class="m-text" @click="copy(material.recoveryKey,'key')"><Copy :size="14"/>{{ copied==='key'?'已复制':'复制' }}</button>
          </div>
          <p>换设备后用于解锁历史。重置密码无法代替这份密钥。</p><code>{{ material.recoveryKey }}</code>
        </div>
        <p v-if="saveError" class="m-error">{{ saveError }}</p>
        <button class="m-primary" @click="discard">{{ !state?.session ? '重新登录' : state.modelSetupRequired || state.initializing ? '继续配置模型' : '进入协作台' }}<ArrowRight :size="16"/></button>
      </div>
    </Sheet>
  </div>
</template>
<style scoped>
.frame { height: 100%; display: flex; flex-direction: column; }
.model-onboarding { min-height: 0; flex: 1; display: flex; flex-direction: column; overflow-y: auto; padding: 28px 18px; background: linear-gradient(165deg, #edf8f5, #f6f8fb 64%); }
.model-card { width: min(100%, 490px); margin: auto; padding: 30px 34px 32px; background: #fff; border-radius: 20px; border: 1px solid #e3eceb; box-shadow: 0 15px 46px #16483c0d; }
.model-header { margin-bottom: 23px; gap: 12px; }
.model-header h1 { font-size: 21px; line-height: 1.4; font-weight: 650; }
.model-header p { font-size: 13px; margin-top: 2px; }
.model-header button { flex-shrink: 0; font-size: 13px; }
@media(max-width: 520px) {
  .model-onboarding { padding: 0; background: white; }
  .model-card { padding: 24px 20px; border: 0; box-shadow: none; }
}
.starting { margin: auto; }
.transport { flex-shrink: 0; padding: 3px 14px; background: #fff5de; color: #836420; justify-content: center; font-size: 13px; }
.toast { position: fixed; z-index: 100; top: 20px; left: 50%; transform: translateX(-50%); width: max-content; max-width: min(calc(100vw - 36px), 560px); background: #fff; border: 1px solid var(--line); box-shadow: var(--shadow); border-radius: 12px; padding: 5px 8px 5px 15px; overflow-wrap: anywhere; }
.toast.ok > svg { color: var(--accent); }
.toast.error > svg { color: var(--danger); }
.secret { background: var(--soft); padding: 14px; border-radius: 10px; }
.secret p { font-size: 13px; color: #455b62; margin-block: 5px 10px; }
.secret code { display: block; background: white; padding: 9px; border: 1px solid var(--line); border-radius: 6px; word-break: break-all; font-size: 13px; user-select: all; }
</style>
