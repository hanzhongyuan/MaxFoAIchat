<script setup lang="ts">
import { ref } from 'vue'
import { ArrowRight, Cloud, Eye, EyeOff, LoaderCircle, LockKeyhole, Monitor, UserRound } from 'lucide-vue-next'
import { errorText } from '../host.ts'
import Meet from './Meet.vue'
const emit = defineEmits<{ recover: [] }>()

const props = defineProps<{ mode: 'embedded' | 'remote', authenticate: (mode: 'register' | 'login', username: string, password: string) => Promise<void> }>()
const register = ref(false)
const username = ref('')
const password = ref('')
const reveal = ref(false)
const busy = ref(false)
const error = ref('')
function toggle() {
  register.value = !register.value
  password.value = ''
  reveal.value = false
  error.value = ''
}
async function submit() {
  if (busy.value) return
  error.value = ''
  if (!username.value.trim()) { error.value = '请输入用户名'; return }
  busy.value = true
  try {
    await props.authenticate(register.value ? 'register' : 'login', username.value.trim(), password.value)
    password.value = ''
  } catch (cause) {
    error.value = errorText(cause)
  } finally { busy.value = false }
}
</script>
<template>
  <main class="auth-view">
    <section class="auth-card">
      <aside class="auth-art">
        <div class="auth-brand m-row"><img src="/mark.svg" alt="" width="36" height="36">MaxFoAIchat</div>
        <Meet class="auth-graphic" />
        <div class="auth-caption"><h2>一起，把想法做出来。</h2><p>与好友和智能体在同一个项目群里协作。</p></div>
      </aside>
      <div class="auth-side">
        <form class="auth-form" @submit.prevent="submit">
          <div class="auth-brand compact m-row"><img src="/mark.svg" alt="" width="36" height="36">MaxFoAIchat</div>
          <div class="heading">
            <h1>{{ register ? '创建账号' : '登录协作台' }}</h1>
            <p class="m-row"><component :is="mode === 'embedded' ? Monitor : Cloud" :size="15"/>{{ mode === 'embedded' ? '本机协作服务' : '远程协作服务' }}</p>
          </div>
          <label class="m-label">
            <span>用户名</span>
            <span class="auth-input m-focus m-row">
              <UserRound :size="18"/>
              <input v-model="username" name="username" autocomplete="username" required autofocus maxlength="64" :disabled="busy"
                :placeholder="register ? '1–64 个字符' : '输入用户名'">
            </span>
          </label>
          <div class="m-label">
            <span class="m-row"><label class="m-grow" for="login-password">密码</label><button type="button" class="m-link recover" v-if="!register" :disabled="busy" @click="emit('recover')">忘记密码？</button></span>
            <span class="auth-input m-focus m-row">
              <LockKeyhole :size="18"/>
              <input id="login-password" v-model="password" name="password" :type="reveal ? 'text':'password'" :autocomplete="register ? 'new-password' : 'current-password'"
                required minlength="8" :disabled="busy" placeholder="至少 8 个字符">
              <button type="button" class="m-icon" :disabled="busy" :aria-label="reveal ? '隐藏密码' : '显示密码'" @click="reveal=!reveal">
                <component :is="reveal ? EyeOff : Eye" :size="17"/>
              </button>
            </span>
          </div>
          <p v-if="error" class="m-error" role="alert">{{ error }}</p>
          <button class="m-primary submit" type="submit" :disabled="busy">
            <LoaderCircle v-if="busy" :size="17" class="m-spinner"/>
            {{ register ? '注册并登录' : '登录' }} <ArrowRight v-if="!busy" :size="17"/>
          </button>
          <p class="switch">{{ register ? '已有账号？' : '还没有账号？' }}
            <button type="button" class="m-link" :disabled="busy" @click="toggle">{{ register ? '返回登录' : '注册账号' }}</button>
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
</style>
