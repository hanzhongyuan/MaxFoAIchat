<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { ArrowRight, Check, ClipboardCopy, RefreshCw } from 'lucide-vue-next'
import type { Command, Input } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'

type Status = {
  requestId: string
  verified: boolean
  approved: boolean
  expiresAt: number
  redeemBy?: number
  needsReissue?: boolean
}

const props = defineProps<{ command: Command }>()
const emit = defineEmits<{ back: [] }>()
const username = ref('')
const recoveryCode = ref('')
const method = ref<'device' | 'code'>('device')
const request = ref<Status>()
const busy = ref(false)
const closing = ref(false)
const error = ref('')
const copied = ref(false)
const password = ref('')
const again = ref('')
const replacement = ref('')
const now = ref(Date.now())
const timer = window.setInterval(() => { now.value = Date.now() }, 5000)
const expired = computed(() => request.value && now.value >= request.value.expiresAt)
const reissue = computed(() => request.value?.needsReissue ||
  (request.value?.redeemBy && now.value >= request.value.redeemBy))
const ready = computed(() => request.value?.approved && !expired.value && !reissue.value)
const expiry = computed(() => new Date((request.value?.redeemBy && !reissue.value
  ? request.value.redeemBy : request.value?.expiresAt) ?? 0).toLocaleTimeString())
const title = computed(() => replacement.value ? '密码已重置' : ready.value ? '设置新密码' : '找回密码')
let disposed = false
let copyTicket = 0

function close() {
  if (busy.value) return
  if (request.value && !expired.value && !closing.value) {
    closing.value = true
    return
  }
  emit('back')
}
onBeforeUnmount(() => {
  disposed = true
  copyTicket++
  window.clearInterval(timer)
  if (request.value) void props.command('recovery.forget', { requestId: request.value.requestId }).catch(() => {})
  recoveryCode.value = password.value = again.value = replacement.value = ''
})
async function perform(action: string, input: Input, receive: (result: unknown) => void) {
  if (busy.value) return
  copyTicket++
  copied.value = false
  error.value = ''
  busy.value = true
  try {
    const result = await props.command(action, input)
    if (!disposed) receive(result)
  } catch (e) {
    if (!disposed) error.value = e instanceof Error ? e.message : '未完成，请稍后重试。'
  } finally { busy.value = false }
}
function submit() {
  if (!request.value) {
    void perform('recovery.request', {
      username: username.value.trim(),
      ...(method.value === 'code' && { recoveryCode: recoveryCode.value.trim() }),
    }, response => {
      recoveryCode.value = ''
      request.value = response as Status
    })
  } else if (!ready.value) {
    void perform('recovery.status', { requestId: request.value.requestId },
      response => { request.value = response as Status })
  } else {
    if ([...password.value].length < 8 || [...password.value].length > 1024 || !password.value.trim()) {
      error.value = '请设置 8 至 1024 个字符的密码。'
      return
    }
    if (again.value !== password.value) {
      error.value = '两次输入的新密码不一致。'
      return
    }
    void perform('recovery.reset', { requestId: request.value.requestId, newPassword: password.value }, response => {
      request.value = undefined
      password.value = again.value = ''
      replacement.value = (response as { code: string }).code
    })
  }
}
async function copy(value: string) {
  const ticket = ++copyTicket
  copied.value = false
  error.value = ''
  try {
    await navigator.clipboard.writeText(value)
    if (ticket === copyTicket) copied.value = true
  } catch {
    if (ticket === copyTicket) error.value = '请选中上方内容，手动复制。'
  }
}
</script>

<template>
  <Sheet :title="title" :required="!!replacement || closing" :busy="busy" @close="close">
    <div v-if="replacement" class="m-form">
      <p>原有会话已退出。请单独保存新的账号恢复码，旧码已失效。</p>
      <code>{{ replacement }}</code>
      <button type="button" class="m-btn" @click="copy(replacement)">
        <component :is="copied ? Check : ClipboardCopy" :size="16"/>{{ copied ? '已复制' : '复制恢复码' }}
      </button>
      <p class="m-muted">请在本窗口重新登录。解锁旧消息仍需原设备或历史恢复密钥。如果两者均已丢失，可在 15 分钟内进入账号设置，单独确认重建加密身份。</p>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
      <button class="m-primary" @click="close">我已保存，返回登录</button>
    </div>
    <div v-else-if="closing" class="m-form">
      <p>关闭后，本窗口无法继续办理这份申请。已用的账号恢复码也不能再次使用。</p>
      <div class="m-end">
        <button class="m-btn" @click="close">放弃申请</button>
        <button class="m-primary" @click="closing = false">继续办理</button>
      </div>
    </div>
    <form v-else class="m-form" @submit.prevent="submit">
      <template v-if="!request">
        <label class="m-label">用户名
          <input v-model="username" class="m-input" data-focus autocomplete="username" required :disabled="busy"/>
        </label>
        <div class="m-tabs" aria-label="核验方式" role="group">
          <button type="button" :class="{active:method==='device'}" :aria-pressed="method==='device'"
            :disabled="busy" @click="method='device'; recoveryCode=''; error=''">已认可设备</button>
          <button type="button" :class="{active:method==='code'}" :aria-pressed="method==='code'"
            :disabled="busy" @click="method='code'; error=''">账号恢复码</button>
        </div>
        <p v-if="method==='device'" class="m-muted">请准备另一台仍登录本账号的认可设备，在上面核实本次申请。</p>
        <label v-else class="m-label">账号恢复码
          <input v-model="recoveryCode" class="m-input" type="password" autocomplete="off" required :disabled="busy"/>
          <span class="m-muted">仅可使用一次。请保留此窗口，历史恢复密钥不能用于找回密码。</span>
        </label>
        <p class="m-tip">核实后由系统管理员人工签发重置许可。请先确认能联系到管理员。</p>
      </template>
      <template v-else-if="ready">
        <p class="m-muted">管理员已批准，请在 {{ expiry }} 前为 {{ username }} 设置新密码。</p>
        <label class="m-label">新密码
          <input v-model="password" class="m-input" type="password" autocomplete="new-password"
            placeholder="至少 8 个字符" :disabled="busy" required/>
        </label>
        <label class="m-label">确认新密码
          <input v-model="again" class="m-input" type="password" autocomplete="new-password" :disabled="busy" required/>
        </label>
      </template>
      <template v-else>
        <div>
          <div class="m-row">
            <strong class="m-grow">申请号</strong>
            <button type="button" class="m-text" :disabled="busy" @click="copy(request.requestId)">
              <component :is="copied ? Check : ClipboardCopy" :size="14"/>{{ copied ? '已复制' : '复制' }}
            </button>
          </div>
          <code>{{ request.requestId }}</code>
        </div>
        <p v-if="expired" class="m-tip">申请已过期，请使用仍有效的核验方式重新申请。</p>
        <p v-else-if="reissue">请联系系统管理员重新签发，随后刷新进度。</p>
        <p v-else-if="!request.verified">请在已认可设备进入「设置 → 账号 → 核实找回申请」，输入上方申请号。</p>
        <p v-else>已核实账号，等待系统管理员确认。请勿向任何人提供密码或恢复码。</p>
        <p v-if="!expired" class="m-muted">请保留此窗口。申请有效至 {{ expiry }}。</p>
      </template>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
      <div class="m-end">
        <button type="button" class="m-btn" :disabled="busy" @click="close">返回登录</button>
        <button v-if="!expired" class="m-primary" type="submit" :disabled="busy">
          {{ busy ? '处理中…' : !request ? '提交申请' : ready ? '重置密码' : '刷新进度' }}
          <component :is="request && !ready ? RefreshCw : ArrowRight" :size="16"/>
        </button>
      </div>
    </form>
  </Sheet>
</template>

<style scoped>
code {
  display: block;
  background: var(--soft);
  padding: 11px;
  font-size: 13px;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow-wrap: anywhere;
  user-select: all;
}
</style>
