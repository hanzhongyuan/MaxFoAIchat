<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { ArrowRight, Cloud, Eye, EyeOff, LoaderCircle, LockKeyhole, Monitor, UserRound } from 'lucide-vue-next'
import type { Command } from '../../src/shared/api.ts'
import { errorText } from '../host.ts'
import EmailVerification from '../recovery/EmailVerification.vue'
import Meet from './Meet.vue'
import ServerPicker from './ServerPicker.vue'
const emit = defineEmits<{ recover: [] }>()

const props = defineProps<{ mode: 'embedded' | 'remote', command: Command, emailEnabled?: boolean }>()
const cloud = computed(() => props.mode === 'remote')
const withMail = computed(() => cloud.value && props.emailEnabled)
const userField = ref<HTMLInputElement>()
const method = ref<'register' | 'login' | 'email'>('login')
const register = computed(() => method.value === 'register')
const username = ref('')
const password = ref('')
const email = ref('')
const code = ref('')
const reveal = ref(false)
const busy = ref(false)
const sending = ref(false)
const switching = ref(false)
const disabled = computed(() => busy.value || sending.value || switching.value)
const error = ref('')
function switchServer(active: boolean) {
  switching.value = active
  if (!active) return
  select('login')
  username.value = password.value = email.value = code.value = error.value = ''
  reveal.value = false
}
function select(next: typeof method.value) {
  if (method.value === next) return
  method.value = next
  password.value = code.value = error.value = ''
  reveal.value = false
  void nextTick(() => userField.value?.focus())
}
watch(withMail, enabled => {
  if (!enabled) {
    select('login')
    email.value = ''
    sending.value = false
  }
})
function recover() {
  select('login')
  password.value = error.value = ''
  reveal.value = false
  emit('recover')
}
async function submit() {
  if (disabled.value) return
  error.value = ''
  if (method.value !== 'email' && !username.value.trim()) { error.value = '请输入用户名'; return }
  busy.value = true
  try {
    if (method.value === 'email') {
      await props.command('email.login', { email:email.value.trim(), code:code.value })
    } else {
      await props.command(method.value, {
        username:username.value.trim(), password:password.value,
        ...(register.value && withMail.value && {email:email.value.trim(), code:code.value}),
      })
    }
    password.value = code.value = ''
  } catch (cause) {
    error.value = errorText(cause)
  } finally { busy.value = false }
}
</script>
<template>
  <main class="auth-view" :class="{ 'cloud-login': cloud, 'with-mail':withMail }">
    <section class="auth-card">
      <aside v-if="!cloud" class="auth-art">
        <div class="auth-brand m-row"><img src="/mark-48.png" srcset="/mark-256.png 2x" alt="" width="36" height="36">MaxFoAIchat</div>
        <Meet class="auth-graphic" />
        <div class="auth-caption"><h2>一起，把想法做出来。</h2><p>与好友和智能体在同一个项目群里协作。</p></div>
      </aside>
      <div class="auth-side">
        <form class="auth-form" @submit.prevent="submit">
          <header v-if="cloud" class="cloud-heading">
            <div class="cloud-portrait" aria-hidden="true"><img src="/mark-256.png" alt="" width="78" height="78"></div>
            <h1>{{ register ? '创建账号' : 'MaxFoAIchat' }}</h1>
          </header>
          <ServerPicker v-if="cloud" :disabled="disabled" @switching="switchServer" />
          <div v-if="!cloud" class="auth-brand compact m-row"><img src="/mark-48.png" srcset="/mark-256.png 2x" alt="" width="36" height="36">MaxFoAIchat</div>
          <div v-if="!cloud" class="heading">
            <h1>{{ register ? '创建账号' : '登录协作台' }}</h1>
            <p class="m-row"><component :is="mode === 'embedded' ? Monitor : Cloud" :size="15"/>{{ mode === 'embedded' ? '本机协作服务' : '远程协作服务' }}</p>
          </div>
          <div v-if="withMail && !register" class="m-tabs" role="group" aria-label="登录方式">
            <button type="button" :disabled="disabled" :class="{active:method==='login'}" :aria-pressed="method==='login'" @click="select('login')">密码登录</button>
            <button type="button" :disabled="disabled" :class="{active:method==='email'}" :aria-pressed="method==='email'" @click="select('email')">邮箱登录</button>
          </div>
          <label v-if="method!=='email'" class="m-label">
            <span :class="{ 'visually-hidden': cloud }">用户名</span>
            <span class="auth-input m-focus m-row">
              <UserRound :size="18"/>
              <input ref="userField" v-model="username" name="username" autocomplete="username" required autofocus maxlength="64" :disabled="disabled"
                :placeholder="register ? (cloud ? '设置用户名' : '1–64 个字符') : (cloud ? '用户名' : '输入用户名')">
            </span>
          </label>
          <div v-if="method!=='email'" class="m-label">
            <span class="m-row" :class="{ 'visually-hidden': cloud }"><label class="m-grow" for="login-password">密码</label><button type="button" class="m-link recover" v-if="!cloud && !register" :disabled="disabled" @click="recover">忘记密码？</button></span>
            <span class="auth-input m-focus m-row">
              <LockKeyhole :size="18"/>
              <input id="login-password" v-model="password" name="password" :type="reveal ? 'text':'password'" :autocomplete="register ? 'new-password' : 'current-password'"
                required minlength="8" :disabled="disabled" :placeholder="cloud ? (register ? '设置密码，至少 8 个字符' : '密码') : '至少 8 个字符'">
              <button type="button" class="m-icon" :disabled="disabled" :aria-label="reveal ? '隐藏密码' : '显示密码'" @click="reveal=!reveal">
                <component :is="reveal ? EyeOff : Eye" :size="17"/>
              </button>
            </span>
          </div>
          <EmailVerification v-if="withMail && method!=='login'" :key="method" :command="command" compact
            :purpose="register?'register':'login'" :username="register?username:undefined" :busy="busy"
            v-model:email="email" v-model:code="code" v-model:sending="sending" v-model:error="error"/>
          <p v-if="error" class="m-error" role="alert">{{ error }}</p>
          <button class="m-primary submit" type="submit" :disabled="disabled">
            <LoaderCircle v-if="busy || switching" :size="17" class="m-spinner"/>
            {{ switching ? '正在切换服务器…' : busy && cloud ? (register ? '正在注册' : '正在登录') : register ? '注册并登录' : '登录' }} <ArrowRight v-if="!busy && !cloud" :size="17"/>
          </button>
          <p class="switch"><span v-if="!cloud">{{ register ? '已有账号？' : '还没有账号？' }}</span>
            <button type="button" class="m-link" :disabled="disabled" @click="select(register?'login':'register')">{{ register ? '返回登录' : '注册账号' }}</button>
            <button type="button" v-if="cloud && !register" class="m-link" :disabled="disabled" @click="recover">忘记密码？</button>
          </p>
        </form>
      </div>
    </section>
  </main>
</template>
<style scoped>
.auth-view { flex: 1; min-height: 0; overflow: auto; display: flex; background: #edf4f3; padding: clamp(18px, 6.5vh, 88px) 5vw; }
.auth-card { width: min(100%, 918px); min-height: min(580px, 91vh); margin: auto; display: grid; grid-template-columns: 1fr 1.08fr;
  box-shadow: var(--shadow); border: 1px solid #d8e8e5; border-radius: 26px; overflow: hidden; background: white; }
.auth-art { padding: 34px 36px 44px; display: flex; flex-direction: column; justify-content: space-between; gap: 26px;
  color: white; background: radial-gradient(115% 95% at 85% 0%, #20918066, transparent), linear-gradient(145deg,#174f4e,#133935); }
.auth-brand { font-size: 18px; font-weight: 600; letter-spacing: -.3px; }
.auth-brand img { border-radius: 30%; }
.auth-brand.compact { display: none; }
.auth-graphic { width: 110%; margin-inline: -5%; color: #adf5e5; }
.auth-caption h2 { font-size: clamp(22px, 2.2vw, 28px); letter-spacing: .01em; }
.auth-caption p { margin-top: 10px; color: #c1ded9; font-size: 14px; }
.auth-side { display: flex; align-items: center; justify-content: center; padding: clamp(32px, 4.7vw, 64px); }
.auth-form { display: flex; flex-direction: column; gap: 20px; width: min(100%, 330px); }
.heading { margin-bottom: 8px; }
.heading h1 { font-size: 27px; }
.heading p { color: var(--muted); margin-top: 5px; font-size: 13px; gap: 6px; }
.auth-input { padding: 0 7px 0 14px; background: white; color: var(--muted); border: 1px solid #d8e1e1; height: 46px; border-radius: 10px; }
.auth-input input { flex: 1; min-width: 0; height: 100%; background: transparent; border: none; outline: none; color: var(--ink); }
.submit { font-size: 15px; margin-top: 7px; height: 45px; border-radius: 10px; gap: 10px; }
.switch { text-align: center; font-size: 13px; color: var(--muted); }
.recover { font-size: 12px; }
@media (max-width: 720px) {
  .auth-card { max-width: 450px; grid-template-columns: 1fr; min-height: auto; }
  .auth-art { display: none; }
  .auth-brand.compact { display: flex; margin-bottom: 14px; }
  .auth-side { padding: 36px 24px; }
}
@media (max-height: 650px) and (min-width: 721px) {
  .auth-view { padding-block: 12px; }
  .auth-art { gap: 12px; padding: 22px 30px; }
  .auth-graphic { width: 90%; margin-inline: 5%; }
  .auth-form { gap: 15px; }
  .auth-side { padding-block: 24px; }
}
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.cloud-login { padding: 0; background: #f2f6f6; }
.cloud-login .auth-card {
  display: flex; width: min(100%, 390px); min-height: min(100%, 524px); border: 0; overflow: visible;
  background:
    radial-gradient(ellipse 72% 45% at 9% -2%, #b9efe0 0%, transparent 100%),
    radial-gradient(ellipse 86% 49% at 99% -4%, #c8eafa 0%, transparent 100%),
    linear-gradient(#edf9f8, #fff 46%);
}
.cloud-login .auth-side { width: 100%; padding: 32px clamp(22px, 10vw, 46px) 28px; }
.cloud-login .auth-form { width: 100%; max-width: 300px; gap: 14px; }
.cloud-heading { text-align: center; margin-bottom: 18px; }
.cloud-portrait {
  display: inline-grid; padding: 5px; border-radius: 32px; background: #ffffffed;
  box-shadow: 0 10px 21px #065f5a1b, 0 2px 5px #065f5a0b;
}
.cloud-portrait img { display: block; border-radius: 28%; }
.cloud-heading h1 { margin: 13px 0 0; color: #172e34; font: 650 23px/1.3 "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif; letter-spacing: -.6px; }
.cloud-login .auth-input { height: 46px; border-radius: 12px; border: 1px solid transparent; background: #f2f5f6; gap: 12px; color: #758891; }
.cloud-login .auth-input:focus-within { border-color: #19998a; color: #12786e; background: white; box-shadow: 0 0 0 3px #209c890f; }
.cloud-login .auth-input input { font-size: 15px; }
.cloud-login .auth-input input::placeholder { color: #73858e; }
.cloud-login .submit { margin-top: 9px; border-radius: 12px; font-weight: 600; height: 46px; font-size: 16px; }
.cloud-login .switch { display: flex; align-items: center; justify-content: center; gap: 0; margin-top: 5px; }
.cloud-login .switch button { position: relative; padding: 5px 18px; font-size: 13px; color: #4e6a70; text-decoration: none; }
.cloud-login .switch button:hover { color: var(--accent); }
.cloud-login .switch button + button::before { content: ''; position: absolute; height: 12px; left: 0; top: calc(50% - 6px); border-left: 1px solid #d2dddf; }
.with-mail .auth-side { padding-block: 16px; }
.with-mail .auth-form { gap: 12px; }
.with-mail .cloud-heading { margin-bottom: 5px; }
.with-mail .cloud-portrait { border-radius: 22px; }
.with-mail .cloud-portrait img { width: 52px; height: 52px; }
.with-mail .cloud-heading h1 { font-size: 21px; margin-top: 6px; }
.with-mail .submit, .with-mail .switch { margin-top: 0; }
.with-mail .m-error { padding-block: 5px; }
.cloud-login .auth-form:has(.server-picker) { gap: 11px; }
.cloud-login .auth-form:has(.server-picker) .cloud-heading { margin-bottom: 0; }
.cloud-login .auth-side:has(.server-picker) { padding-block: 16px; }
@media (max-width: 440px) {
  .cloud-login .auth-card { width: 100%; min-height: 100%; border-radius: 0; box-shadow: none; }
}
@media (max-height: 480px) {
  .cloud-login .auth-side { padding-block: 18px; }
  .cloud-login .auth-form { gap: 10px; }
  .cloud-login .cloud-heading { margin-bottom: 8px; }
  .cloud-login .cloud-portrait { border-radius: 24px; }
  .cloud-login .cloud-portrait img { width: 58px; height: 58px; }
  .cloud-login .cloud-heading h1 { font-size: 21px; margin-top: 6px; }
}
@media (max-height: 435px) {
  .cloud-login .auth-side:has(.server-picker) { padding-block: 10px; }
  .cloud-login .auth-form:has(.server-picker) { gap: 8px; }
  .cloud-login .auth-form:has(.server-picker) .cloud-portrait { padding: 3px; border-radius: 16px; }
  .cloud-login .auth-form:has(.server-picker) .cloud-portrait img { width: 36px; height: 36px; }
  .cloud-login .auth-form:has(.server-picker) .cloud-heading h1 { margin-top: 2px; font-size: 18px; }
  .cloud-login .auth-form:has(.server-picker) :is(.submit, .switch) { margin-top: 0; }
}
</style>
