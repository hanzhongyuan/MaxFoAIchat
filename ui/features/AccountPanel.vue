<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  Fingerprint, KeyRound, Laptop, LockKeyhole, LogOut, Mail, ShieldCheck, UnlockKeyhole,
} from 'lucide-vue-next'
import { useAction, type FeatureProps } from './actions.ts'
import Sheet from './Sheet.vue'
import AccountRecovery from '../recovery/AccountRecovery.vue'
import EmailVerification from '../recovery/EmailVerification.vue'
import Fingerprints from '../recovery/Fingerprints.vue'

type Dialog = 'password' | 'email' | 'recovery' | 'export' | 'rotate' | 'unlock' | 'trust' | 'challenge' | 'revoke' | 'logout'
const labels: Record<Dialog, string> = {
  email: '绑定邮箱',
  password: '修改登录密码', recovery: '生成账号恢复码', export: '查看历史恢复密钥', rotate: '更换历史恢复密钥',
  unlock: '解锁本机历史', trust: '认可设备', challenge: '查看设备核验码', revoke: '撤销设备', logout: '退出登录',
}
const props = defineProps<FeatureProps>()
const { busy, error, success, run, notify } = useAction(props)
const dialog = ref<Dialog>()
const chosenId = ref('')
const handoffs = ref(new Set<string>())
const devices = computed(() => props.state.devices.map(row => {
  const canVerify = row.canVerify ?? !handoffs.value.has(row.id)
  const status = row.revoked ? '已撤销' : row.trusted ? '已认可'
    : row.current || canVerify ? '待核实' : handoffs.value.has(row.id) ? '已发送，等待新设备解锁' : '暂无可用核验码'
  return { ...row, canVerify, status }
}))
const chosen = computed(() => devices.value.find(d => d.id === chosenId.value))
const current = computed(() => devices.value.find(d => d.current))
const email = ref('')
const code = ref('')
const sending = ref(false)
const disabled = computed(() => busy.value || sending.value)
const oldPassword = ref('')
const newPassword = ref('')
const repeated = ref('')
const recoveryKey = ref('')
const challenge = ref('')
const confirmRotation = ref(false)
const secret = ref('')
const secretKind = ref<'code' | 'recoveryKey' | 'challenge'>('code')
const locked = computed(() => props.state.session?.locked)
const bound = computed(() => !locked.value && props.state.session?.email)
const canBind = computed(() => props.state.emailEnabled && props.state.mode === 'remote' &&
  !bound.value && !locked.value && current.value?.trusted && !current.value.revoked)
const pendingTrust = computed(() => current.value?.trusted === false || (locked.value && !current.value))
const secretTitles = {code:'请保存账号恢复码', recoveryKey:'请保存历史恢复密钥', challenge:'本机设备核验码'}
const sheetTitle = computed(() => secret.value
  ? secretTitles[secretKind.value]
  : dialog.value ? labels[dialog.value] : '')

function clear() {
  email.value = code.value = ''
  sending.value = false
  secret.value = ''
  oldPassword.value = ''
  newPassword.value = ''
  repeated.value = ''
  recoveryKey.value = ''
  challenge.value = ''
  confirmRotation.value = false
  chosenId.value = ''
  dialog.value = undefined
  error.value = ''
}
function show(key: Dialog, id = '') {
  clear()
  chosenId.value = id
  dialog.value = key
}
function done(message: string) {
  clear()
  notify(message)
}
function receive(result: unknown, key: typeof secretKind.value) {
  const value = result && typeof result === 'object' ? (result as Record<string, unknown>)[key] : undefined
  if (typeof value !== 'string' || !value) throw new Error(key === 'challenge' ? '未取得核验码，请重新登录后再试。' : '未收到恢复材料，请检查服务状态')
  secretKind.value = key
  secret.value = value
}
async function submit() {
  if (disabled.value) return
  if (secret.value) return clear()
  const action = dialog.value
  switch (action) {
    case 'email':
      if (!canBind.value) { error.value = '请在已认可的设备上检查邮箱绑定状态'; return }
      await run('email.bind', { email:email.value.trim(), code:code.value, password:oldPassword.value }, () => done('邮箱已绑定'))
      break
    case 'password':
      if (repeated.value !== newPassword.value) { error.value = '两次输入的新密码不一致'; return }
      if (newPassword.value === oldPassword.value) { error.value = '新密码与当前密码相同'; return }
      await run('changePassword', { oldPassword: oldPassword.value, newPassword: newPassword.value }, () => done('密码已修改，请重新登录'))
      break
    case 'trust':
    case 'revoke': {
      const device = chosen.value
      if (!device || device.revoked || device.current || (action === 'trust' && (device.trusted || !device.canVerify))) {
        error.value = '设备状态已变化，请重新选择'
        return
      }
      const input = action === 'trust' ? {deviceId:device.id, challenge:challenge.value.trim()} : {deviceId:device.id}
      await run('device.' + action, input, () => {
        if (action === 'trust') {
          handoffs.value.add(device.id)
          done('已发送加密密钥，等待新设备完成解锁')
        } else {
          handoffs.value.delete(device.id)
          done('已撤销设备')
        }
      })
      break
    }
    case 'challenge':
      await run('device.challenge', {}, result => receive(result, 'challenge'))
      break
    case 'recovery':
      await run('recovery.create', {}, result => receive(result, 'code'))
      break
    case 'export':
      await run('history.export', {}, result => receive(result, 'recoveryKey'))
      break
    case 'rotate':
      if (confirmRotation.value) await run('history.rotate', {confirmed:true}, result => receive(result, 'recoveryKey'))
      break
    case 'unlock':
      await run('unlock', { recoveryKey: recoveryKey.value.trim() }, () => done('已提交解锁，请核对设备状态'))
      break
    case 'logout':
      await run('logout', {}, clear)
  }
}
watch(locked, value => {
  // The trusted computer may finish the handoff while the challenge is on screen.
  if (value || dialog.value === 'challenge' || dialog.value === 'unlock') clear()
})
onBeforeUnmount(clear)
</script>

<template>
  <div v-if="state.session" class="mf-stack">
    <div class="mf-line">
      <span class="mf-portrait">{{ Array.from(state.session.username)[0]?.toUpperCase() }}</span>
      <div class="mf-copy">
        <h3>{{ state.session.username }}</h3>
        <p>{{ state.mode === 'remote' ? '协作服务器' : '本机协作服务' }} · {{ state.online ? '已连接' : '暂时离线' }}</p>
      </div>
      <button class="mf-btn" @click="show('logout')"><LogOut :size="15" />退出登录</button>
    </div>

    <div v-if="locked" class="mf-banner warning">
      <LockKeyhole :size="20" />
      <div class="mf-copy">
        <h4>历史内容仍锁定</h4>
        <p>请使用历史恢复密钥，或从已解锁的设备核验本机并传递密钥。修改登录密码无法解锁历史。</p>
        <button class="mf-btn primary" @click="show('unlock')">输入历史恢复密钥</button>
      </div>
    </div>

    <div>
      <h3 data-setting="login" class="mf-heading">登录与恢复</h3>
      <div class="mf-box">
        <Fingerprints v-if="state.online && !locked && current?.trusted && !current.revoked" :command="command" />
        <div class="mf-row">
          <KeyRound :size="18" />
          <div class="mf-copy"><h4>登录密码</h4><p>修改后，原登录会话失效。</p></div>
          <button class="mf-btn" :disabled="!state.online || pendingTrust" @click="show('password')">修改密码</button>
        </div>
        <div v-if="bound || canBind" class="mf-row">
          <Mail :size="18" />
          <div class="mf-copy">
            <h4>{{ bound ? '已绑定邮箱' : '邮箱' }}</h4>
            <p>{{ bound || '绑定后，可用邮箱登录和找回密码。' }}</p>
          </div>
          <button v-if="canBind" class="mf-btn" :disabled="!state.online" @click="show('email')">绑定邮箱</button>
        </div>
        <div v-if="!bound && (!state.emailEnabled || canBind)" class="mf-row">
          <ShieldCheck :size="18" />
          <div class="mf-copy"><h4>账号恢复码</h4><p>忘记密码时用于核验身份，仅可使用一次。</p></div>
          <button class="mf-btn" :disabled="!state.online || pendingTrust" @click="show('recovery')">生成恢复码</button>
        </div>
        <div class="mf-row">
          <Fingerprint :size="18" />
          <div class="mf-copy">
            <h4>历史恢复密钥</h4>
            <p v-if="bound || state.emailEnabled">请单独备份历史恢复密钥。邮箱只验证账号，新设备解锁历史仍需已认可的设备或备份密钥。</p>
            <p v-else>在新设备解锁历史数据。请与账号恢复码分开保管。</p>
          </div>
          <button v-if="locked" class="mf-btn" @click="show('unlock')"><UnlockKeyhole :size="15" />解锁</button>
          <div v-else class="mf-buttons">
            <button class="mf-link" :disabled="!state.online" @click="show('rotate')">更换</button>
            <button class="mf-btn" :disabled="!state.online" @click="show('export')">查看密钥</button>
          </div>
        </div>
      </div>
      <p v-if="!state.online" class="mf-caption">连接协作服务后才能修改登录设置或管理其他设备。</p>
      <p v-else-if="pendingTrust" class="mf-caption">请先通过设备核验，再修改登录设置。</p>
    </div>

    <div>
      <h3 data-setting="devices" class="mf-heading">登录设备</h3>
      <div v-if="pendingTrust" class="mf-banner">
        <div class="mf-copy">
          <h4>新设备待认可 · 尾号 {{ state.session.deviceId.slice(-8) }}</h4>
          <p>在已解锁的设备上打开「账号与设备」，核对尾号后输入本机核验码。本机会自动接收加密的历史密钥。</p>
          <button class="mf-btn" :disabled="!state.online" @click="show('challenge')">查看设备核验码</button>
        </div>
      </div>
      <div class="mf-box">
        <div v-for="device in devices" :key="device.id" class="mf-row">
          <Laptop :size="19" />
          <div class="mf-copy">
            <h4>{{ device.name || '未命名设备' }}
              <span v-if="device.current" class="mf-chip">本机</span>
            </h4>
            <p>{{ device.status }} · 尾号 {{ device.id.slice(-8) }}</p>
          </div>
          <div v-if="!device.current && !device.revoked" class="mf-buttons">
            <button v-if="!device.trusted && device.canVerify" class="mf-btn" :disabled="!state.online || locked || pendingTrust || current?.revoked" @click="show('trust', device.id)">认可</button>
            <button class="mf-btn danger" :disabled="!state.online || pendingTrust || current?.revoked" @click="show('revoke', device.id)">撤销</button>
          </div>
        </div>
        <p v-if="!devices.length && !pendingTrust" class="mf-row mf-note">暂未获取到设备列表。</p>
      </div>
      <p class="mf-caption">撤销后，设备仍可能保留之前下载的内容。认可设备不会自动接管任务。</p>
    </div>
    <AccountRecovery v-if="state.online && !current?.revoked" :command="command" :admin="Boolean(state.session.admin)"
      :trusted="!!current?.trusted" :locked="!!locked" :email-bound="!!bound" />
    <p v-if="success" class="mf-feedback" role="status">{{ success }}</p>

    <Sheet v-if="dialog" :title="sheetTitle" :busy="disabled" :error="error" @close="clear">
      <div v-if="secret" class="mf-form">
        <p v-if="secretKind === 'code'" class="mf-note">关闭后不再显示此恢复码。请保存在安全位置，不要交给他人。</p>
        <p v-else-if="secretKind === 'challenge'" class="mf-note">仅在已认可的本人设备上输入此码，核对设备尾号 {{ state.session.deviceId.slice(-8) }} 后操作。过期时请重新登录。</p>
        <p v-else class="mf-note">此密钥可用于解锁加密历史。请在可信环境保存，不要在会话中发送。</p>
        <textarea :value="secret" :aria-label="sheetTitle" readonly spellcheck="false" autocomplete="off" rows="4" @focus="($event.target as HTMLTextAreaElement).select()"></textarea>
      </div>
      <form v-else id="mf-account-form" class="mf-form" @submit.prevent="submit">
        <template v-if="dialog === 'email'">
          <input type="hidden" name="username" autocomplete="username" :value="state.session.username">
          <EmailVerification :command="command" purpose="bind" :busy="busy"
            v-model:email="email" v-model:code="code" v-model:sending="sending" v-model:error="error"/>
          <label>当前密码<input v-model="oldPassword" :disabled="disabled" required type="password" autocomplete="current-password"></label>
          <p class="mf-note">绑定后使用邮箱找回密码，旧账号恢复码将失效。历史恢复密钥保持不变。</p>
        </template>
        <template v-else-if="dialog === 'password'">
          <input type="hidden" name="username" autocomplete="username" :value="state.session.username">
          <label>当前密码<input v-model="oldPassword" required autofocus type="password" autocomplete="current-password"></label>
          <label>新密码<input v-model="newPassword" required type="password" autocomplete="new-password" placeholder="8 至 1024 个字符" minlength="8" maxlength="2048"></label>
          <label>确认新密码<input v-model="repeated" required type="password" autocomplete="new-password"></label>
          <p class="mf-note">修改后需要重新登录。{{bound?'':'原账号恢复码会失效。'}}历史恢复密钥保持不变。</p>
        </template>
        <template v-else-if="dialog === 'unlock'">
          <label>历史恢复密钥<input v-model="recoveryKey" required autofocus type="password" autocomplete="off" spellcheck="false"></label>
          <p class="mf-note">请使用在已解锁设备上保存的密钥。{{state.emailEnabled?'邮箱验证码':'账号恢复码'}}仅用于身份核验。</p>
        </template>
        <template v-else-if="dialog === 'trust' || dialog === 'revoke'">
          <p class="mf-note">
            {{ chosen?.name || '未命名设备' }} · 尾号 {{ chosenId.slice(-8) }}<br>
            {{ dialog === 'trust' ? '认可后将向这台设备加密传递历史密钥。请核对设备尾号，确认是你本人使用的设备。' : '将停止该设备继续同步和使用此账号。已经下载的内容不会被远程清除。' }}
          </p>
          <label v-if="dialog === 'trust'">新设备核验码<input v-model="challenge" required autofocus type="password" autocomplete="off" spellcheck="false"></label>
        </template>
        <p v-else-if="dialog === 'challenge'" class="mf-note">核验码用于在另一台受信设备上认可本机。请勿向他人转发。</p>
        <p v-else-if="dialog === 'recovery'" class="mf-note">新码生成后，旧码将立即失效。请准备好安全的保存位置。</p>
        <p v-else-if="dialog === 'export'" class="mf-note">下一步会显示解锁历史所需的密钥。请先确认周围无人查看屏幕。</p>
        <template v-else-if="dialog === 'rotate'">
          <p class="mf-note">更换后，其他新设备需要使用新密钥解锁历史。此操作不会撤销已认可的设备，也不会修改{{bound?'已绑定邮箱':'账号恢复码'}}。</p>
          <label class="mf-check">
            <input v-model="confirmRotation" required type="checkbox">
            我已准备好保存新密钥，确认更换
          </label>
        </template>
        <p v-else-if="dialog === 'logout'" class="mf-note">确定退出 {{ state.session.username }} 吗？本机保存的记录仍会保留。</p>
      </form>
      <template #actions>
        <button v-if="secret" class="mf-btn primary" @click="clear">{{ secretKind === 'challenge' ? '关闭' : '已保存，关闭' }}</button>
        <template v-else>
          <button class="mf-btn" :disabled="disabled" @click="clear">取消</button>
          <button class="mf-btn primary" :class="{ danger: dialog === 'revoke' }" form="mf-account-form" type="submit"
                  :disabled="disabled || (dialog === 'unlock' && !recoveryKey.trim()) || (dialog === 'trust' && !challenge.trim()) || (dialog === 'rotate' && !confirmRotation)">
            {{ busy ? '处理中…' : dialog==='email' ? '确认绑定' : labels[dialog] }}
          </button>
        </template>
      </template>
    </Sheet>
  </div>
</template>
