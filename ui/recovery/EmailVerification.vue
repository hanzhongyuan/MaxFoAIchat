<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { Mail, ShieldCheck } from 'lucide-vue-next'
import type { Command } from '../../src/shared/api.ts'
import { errorText } from '../host.ts'

const props = defineProps<{
  command: Command
  purpose: 'register' | 'login' | 'reset' | 'bind'
  username?: string
  busy: boolean
  compact?: boolean
}>()
const email = defineModel<string>('email', {required:true})
const code = defineModel<string>('code', {required:true})
const sending = defineModel<boolean>('sending', {required:true})
const error = defineModel<string>('error', {required:true})
const emailId = useId()
const codeId = useId()
const address = ref<HTMLInputElement>()
const digits = ref<HTMLInputElement>()
const title = computed(() => props.purpose === 'reset' ? '恢复码' : '验证码')
const recipient = computed(() => email.value.trim())
const target = computed(() => JSON.stringify([props.purpose, recipient.value, props.username?.trim()]))
const sent = ref<{ target:string, recipient:string, until:number, expires:number, minutes:number }>()
const now = ref(Date.now())
// The server limits sending by address, while a registration code also belongs to the chosen username.
const sameAddress = computed(() => sent.value?.recipient === recipient.value.toLowerCase())
const remaining = computed(() => sameAddress.value && sent.value ? Math.max(0,Math.ceil((sent.value.until-now.value)/1000)) : 0)
const disabled = computed(() => sending.value || props.busy)
const canSend = computed(() => !disabled.value && !remaining.value && !!recipient.value &&
  (props.purpose !== 'register' || !!props.username?.trim()))
let timer: number | undefined
let disposed = false
watch(target, () => { code.value = error.value = '' }, {flush:'sync'})
onMounted(() => {
  if (props.purpose === 'login') address.value?.focus()
})
onBeforeUnmount(() => {
  disposed = true
  window.clearInterval(timer)
})

async function send() {
  if (!canSend.value || !address.value?.reportValidity()) return
  const requested = target.value
  sending.value = true
  error.value = ''
  try {
    const reply = await props.command('email.request', {
      email:recipient.value, purpose:props.purpose,
      ...(props.purpose === 'register' && { username:props.username?.trim() }),
    }) as {retryAfterSeconds:number,expiresInSeconds:number}
    if (disposed || requested !== target.value) return
    if (!Number.isFinite(reply?.expiresInSeconds) || !Number.isFinite(reply?.retryAfterSeconds)) {
      throw new Error('未确认发信结果，请检查收件箱，稍后再试。')
    }
    code.value = ''
    now.value = Date.now()
    sent.value = { target:requested, recipient:recipient.value.toLowerCase(), until:now.value+1000*reply.retryAfterSeconds,
      expires:now.value+1000*reply.expiresInSeconds, minutes:Math.ceil(reply.expiresInSeconds/60) }
    window.clearInterval(timer)
    timer = window.setInterval(() => {
      now.value = Date.now()
      if (sent.value && now.value >= sent.value.expires) window.clearInterval(timer)
    }, 1000)
  } catch (cause) {
    if (!disposed && requested === target.value) error.value = errorText(cause)
  } finally {
    if (!disposed) {
      sending.value = false
      if (!error.value) void nextTick(() => digits.value?.focus())
    }
  }
}
</script>
<template>
  <div class="verify-fields" :class="{compact}">
    <div class="m-label">
      <label :for="emailId" :class="{sr:compact}">邮箱</label>
      <div class="verify-input m-row">
        <Mail v-if="compact" :size="18" />
        <input :id="emailId" ref="address" name="email" v-model="email" type="email" autocomplete="email" inputmode="email"
          spellcheck="false" autocapitalize="none" :disabled="disabled" required maxlength="254"
          :data-focus="purpose==='reset' ? '' : undefined"
          :placeholder="purpose==='bind'||purpose==='register'?'输入邮箱地址':'输入已绑定的邮箱'"/>
      </div>
    </div>
    <div class="m-label">
      <label :for="codeId" :class="{sr:compact}">{{title}}</label>
      <div class="verify-input m-row">
        <ShieldCheck v-if="compact" :size="18" />
        <input :id="codeId" ref="digits" v-model="code" name="code" type="text" autocomplete="one-time-code" inputmode="numeric"
          maxlength="6" minlength="6" pattern="[0-9]{6}" required :disabled="disabled"
          :placeholder="'6 位'+title" @input="error=''"/>
        <button class="send" type="button" :disabled="!canSend" @click="send">
          {{ sending ? '发送中…' : remaining ? remaining+' 秒后重发' : '发送'+title }}
        </button>
      </div>
    </div>
    <p v-if="sent && sameAddress && !error" role="status" class="m-muted">
      <template v-if="sent.target !== target">账号信息已更改，请重新发送{{title}}。</template>
      <template v-else-if="now >= sent.expires">{{title}}已过期，请重新发送。</template>
      <template v-else>{{purpose==='reset'||purpose==='login' ? '若邮箱已绑定，请查收邮件。' : '请查收邮件。'}}{{title}}{{sent.minutes}} 分钟内有效。</template>
    </p>
  </div>
</template>
<style scoped>
.verify-fields {display:grid; gap:12px; grid-template-columns:minmax(0,1fr); min-width:0}
.verify-fields .sr {position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap}
.verify-input {height:42px; gap:10px; border-radius:8px; padding:0 11px; background:white; border:1px solid #d6e0e1; color:#758891}
.compact .verify-input {height:46px; gap:12px; border-radius:12px; padding-inline:14px; background:#f2f5f6; border-color:transparent}
.verify-input:focus-within {border-color:#19998a; color:#12786e; background:white; box-shadow:0 0 0 3px #209c890f}
.verify-fields .verify-input input {width:0; flex:1; min-width:0; padding:0; height:100%; outline:none; border:none;
  color:var(--ink); box-shadow:none; background:transparent; font-size:14px; font-weight:400}
.compact .verify-input input {font-size:15px; font-weight:500}
.verify-input input::placeholder {color:#73858e}
.send {border-left:1px solid #d6e0e1; padding-left:10px; color:var(--accent-hover); font-size:13px;
  line-height:1.4; white-space:nowrap; flex:none}
.send:enabled:hover {color:var(--accent); text-decoration:underline}
.send:disabled {opacity:1; color:#6b7b84}
.compact p {font-size:12px; margin-top:-5px; text-align:center}
@media(max-width:360px) {
  .compact .verify-input {gap:7px; padding-inline:11px}
  .send {padding-left:7px; font-size:12px}
}
</style>
