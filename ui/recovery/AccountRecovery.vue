<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { CircleUserRound, Fingerprint, History, RefreshCw, ShieldCheck } from 'lucide-vue-next'
import type { Command, Input } from '../../src/shared/api.ts'
import Sheet from '../features/Sheet.vue'

interface Application {
  username: string
  requestId: string
  expiresAt: number
  verified: boolean
  approved: boolean
}
const props = defineProps<{ command: Command; admin: boolean; trusted: boolean; locked: boolean; emailBound?: boolean }>()
const panel = ref<'verify' | 'review' | 'rebuild' | 'activity'>()
interface SecurityLog { accountId: string; notices: { id: string; event: string; at: number }[] }
const log = ref<SecurityLog>()
const names: Record<string, string> = {
  registered: '注册账号', 'device.pending': '新设备请求认可', 'device.revoked': '撤销设备',
  'device.trusted': '认可设备', 'device.unlocked': '设备解锁历史', 'device.handoff': '授权新设备接收历史',
  'identity.changed': '重建加密身份', 'history.backedUp': '更新加密恢复材料',
  'email.bound': '绑定邮箱', 'password.changed': '修改密码', 'password.reset': '重置密码',
  'recovery.verified': '核实找回申请', 'recovery.approved': '管理员签发临时口令',
  'recovery.rotated': '更新账号恢复码',
}
const mayRebuild = ref(false)
const password = ref('')
onMounted(async () => {
  if (!props.locked) return
  try {
    const result = await props.command('recovery.canRebuild')
    if (!disposed) mayRebuild.value = (result as { available: boolean }).available === true
  } catch { /* No proof of eligibility, keep the replacement action hidden. */ }
})
const chosen = ref<Application>()
const queue = ref<Application[]>([])
const requestId = ref('')
const checked = ref(false)
const busy = ref(false)
const error = ref('')
const message = ref('')
let disposed = false
onBeforeUnmount(() => { disposed = true; password.value = '' })

function reset() {
  panel.value = undefined
  chosen.value = undefined
  requestId.value = ''
  queue.value = []
  log.value = undefined
  error.value = message.value = ''
  checked.value = false
  password.value = ''
}
async function run(action: string, input: Input, receive: (result: unknown) => void) {
  if (busy.value) return
  busy.value = true
  error.value = message.value = ''
  try {
    const result = await props.command(action, input)
    if (!disposed) receive(result)
  } catch (e) {
    if (!disposed) error.value = e instanceof Error ? e.message : '办理未成功，请稍后再试。'
  } finally { busy.value = false }
}
function review() {
  panel.value = 'review'
  chosen.value = undefined
  checked.value = false
  void run('recovery.pending', {}, result => {
    queue.value = (result as { requests: Application[] }).requests.filter(request => request.verified)
  })
}
function activity() {
  panel.value = 'activity'
  void run('recovery.activity', {}, result => { log.value = result as SecurityLog })
}
function confirm() {
  if (!checked.value || !requestId.value.trim()) return
  void run('recovery.confirm', { requestId: requestId.value.trim() }, () => {
    message.value = '已核实本人的申请。请回到发起申请的窗口，等待系统管理员批准。'
    requestId.value = ''
  })
}
function approve() {
  const request = chosen.value
  if (!checked.value || !request) return
  void run(request.approved ? 'recovery.reissue' : 'recovery.approve', { requestId: request.requestId }, () => {
    message.value = '已签发。申请人可在原窗口刷新进度并设置新密码。'
    chosen.value = undefined
  })
}
function rebuild() {
  if (!checked.value || !password.value || !mayRebuild.value || !props.locked) return
  const credential = password.value
  password.value = ''
  void run('identity.rebuild', { password: credential, confirmed: true }, reset)
}
</script>

<template>
  <div v-if="trusted || mayRebuild">
    <h3 class="mf-heading">账号找回</h3>
    <div class="mf-box">
      <div v-if="trusted && !emailBound" class="mf-row">
        <ShieldCheck :size="18"/>
        <div class="mf-copy">
          <h4>核实找回申请</h4>
          <p>仅核实自己在另一台设备上发起的申请。</p>
        </div>
        <button class="mf-btn" @click="panel='verify'">输入申请号</button>
      </div>
      <div v-if="trusted && admin" class="mf-row">
        <CircleUserRound :size="18"/>
        <div class="mf-copy">
          <h4>密码重置审核</h4>
          <p>仅显示已通过账号核验且在有效期内的申请。</p>
        </div>
        <button class="mf-btn" @click="review">查看申请</button>
      </div>
      <div v-if="trusted" class="mf-row">
        <History :size="18"/>
        <div class="mf-copy">
          <h4>账号安全记录</h4>
          <p>查看账号编号、设备授权和近期找回操作。</p>
        </div>
        <button class="mf-btn" @click="activity">查看记录</button>
      </div>
      <div v-if="mayRebuild && locked" class="mf-row">
        <Fingerprint :size="18"/>
        <div class="mf-copy">
          <h4>重建加密身份</h4>
          <p>仅在无法恢复原身份时使用。旧密文仍保留，新身份无法解锁它们。</p>
        </div>
        <button class="mf-btn danger" @click="panel='rebuild'">重建身份</button>
      </div>
    </div>
    <Sheet v-if="panel==='activity'" title="账号安全记录" :busy="busy" :error="error" @close="reset">
      <div v-if="log" class="queue m-scroll">
        <strong>我的账号编号</strong>
        <code>{{ log.accountId }}</code>
        <p class="mf-caption">最近 20 条安全记录</p>
        <div v-for="item in log.notices" :key="item.id" class="activity m-row">
          <span class="m-grow">{{ names[item.event] || '账号变更' }}</span>
          <time class="m-muted">{{ new Date(item.at).toLocaleString() }}</time>
        </div>
      </div>
      <p v-else-if="busy">正在读取…</p>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="activity"><RefreshCw :size="15"/>刷新</button>
        <button class="mf-btn primary" :disabled="busy" @click="reset">完成</button>
      </template>
    </Sheet>
    <Sheet v-else-if="panel==='rebuild'" title="确认重建加密身份" :busy="busy" :error="error" @close="reset">
      <form id="rebuild-identity" class="m-form" @submit.prevent="rebuild">
        <p class="m-tip">请先尝试使用原设备或历史恢复密钥。重建后会退出其他设备，原有历史不能用新密钥打开。</p>
        <p>好友和所在群会收到身份变化提示。共享授权须重新核实，旧的任务权限不会自动继承。</p>
        <label class="m-label">当前登录密码
          <input v-model="password" class="m-input" type="password" autocomplete="current-password"
            required :disabled="busy"/>
        </label>
        <label class="m-check">
          <input v-model="checked" type="checkbox" required :disabled="busy"/>原身份无法恢复，我同意创建新身份
        </label>
      </form>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="reset">取消</button>
        <button class="mf-btn danger" :disabled="busy || !password || !checked" form="rebuild-identity"
          type="submit">确认重建</button>
      </template>
    </Sheet>
    <Sheet v-else-if="panel==='verify'" title="核实找回申请" :busy="busy" :error="error" @close="reset">
      <p v-if="message" role="status">{{ message }}</p>
      <form v-else id="verify-reset" class="m-form" @submit.prevent="confirm">
        <label class="m-label">申请号
          <input v-model="requestId" class="m-input" autocomplete="off" spellcheck="false" required
            placeholder="从自己的找回密码窗口复制" :disabled="busy" @input="checked=false"/>
        </label>
        <p class="m-tip">请勿填写他人发送的申请号。核实后，发起申请的设备可以申请重置本账号的密码。</p>
        <label class="m-check">
          <input v-model="checked" type="checkbox" :disabled="busy" required/>
          我已核对申请号，确实是我本人发起
        </label>
      </form>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="reset">{{ message ? '完成' : '取消' }}</button>
        <button v-if="!message" class="mf-btn primary" form="verify-reset" type="submit"
          :disabled="busy || !checked || !requestId.trim()">确认申请</button>
      </template>
    </Sheet>
    <Sheet v-else-if="panel==='review' && admin" title="密码重置审核" :busy="busy" :error="error" @close="reset">
      <p v-if="message" role="status">{{ message }}</p>
      <div v-else-if="chosen" class="m-form">
        <div>
          <h4>{{ chosen.username }}</h4>
          <code>{{ chosen.requestId }}</code>
        </div>
        <p v-if="chosen.approved" class="m-tip">重新签发会立即作废前一份临时口令。</p>
        <p class="m-muted">只允许申请人在原窗口修改登录密码。历史密钥、项目权限和设备授权保持独立。</p>
        <label class="m-check">
          <input v-model="checked" type="checkbox" :disabled="busy"/>我已确认账号和本次申请
        </label>
      </div>
      <div v-else class="queue m-scroll" aria-live="polite">
        <p v-if="busy">正在读取已核验申请…</p>
        <p v-else-if="!queue.length && !error">当前没有待办理的申请。</p>
        <div v-for="request in queue" :key="request.requestId" class="entry">
          <div class="m-row">
            <strong class="m-grow m-wrap">{{ request.username }}</strong>
            <button class="mf-btn" :disabled="busy" @click="chosen=request;checked=false">
              {{ request.approved ? '重新签发' : '审核' }}
            </button>
          </div>
          <code>{{ request.requestId }}</code>
          <p class="m-muted">已核实 · 有效至 {{ new Date(request.expiresAt).toLocaleTimeString() }}</p>
        </div>
      </div>
      <template #actions>
        <button v-if="chosen" class="mf-btn" :disabled="busy" @click="review">返回列表</button>
        <button v-if="chosen" class="mf-btn primary" :disabled="busy || !checked" @click="approve">
          {{ chosen.approved ? '重新签发' : '批准重置' }}
        </button>
        <button v-else class="mf-btn" :disabled="busy" @click="review">
          <RefreshCw :size="15"/>{{ message ? '返回列表' : '刷新' }}
        </button>
      </template>
    </Sheet>
  </div>
</template>

<style scoped>
.queue { max-height: 54vh; }
.activity { padding: 8px 0; border-bottom: 1px solid var(--line); }
.entry + .entry { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
code { display: block; margin: 4px 0; font-size: 13px; overflow-wrap: anywhere; user-select: all; }
</style>
