<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ArrowLeft, Check, ChevronRight, Copy, Fingerprint, RefreshCw } from 'lucide-vue-next'
import type { Command, Input } from '../../src/shared/api.ts'
import Sheet from '../features/Sheet.vue'

const roomKinds = { direct: '私聊', group: '群聊', project: '项目群', task: '任务小群' }
interface Renewal {
  conversationId: string
  title: string
  kind: keyof typeof roomKinds
  revision: number
  project: boolean
}
interface Entry {
  accountId: string
  username: string
  friend: boolean
  groups: string[]
  status: 'self' | 'initial' | 'verified' | 'review' | 'missing' | 'conflict'
  fingerprint: string
  identityVersion: number
  changedAt?: number
  previous?: { identityVersion: number; fingerprint: string }
  renewals: Renewal[]
  waiting: number
}
interface Directory { self: Entry; peers: Entry[] }
const props = defineProps<{ command: Command; peerId?: string }>()
const labels = {
  self: '本机身份', initial: '初始身份', verified: '已核实',
  review: '待核实', missing: '未设置', conflict: '身份冲突',
}
const open = ref(false)
const busy = ref(false)
const copied = ref(false)
const directory = ref<Directory>()
const selected = ref<Entry>()
const renewal = ref<Renewal>()
const search = ref('')
const provided = ref('')
const confirmed = ref(false)
const memories = ref(false)
const error = ref('')
const note = ref('')
const peers = computed(() => {
  const term = search.value.trim().toLowerCase()
  return directory.value?.peers.filter(person =>
    [person.username, person.accountId, ...person.groups].some(field => field.toLowerCase().includes(term))) ?? []
})
const raw = computed(() => provided.value.replace(/\s/g, '').toLowerCase())
const matches = computed(() => !!raw.value && raw.value === selected.value?.fingerprint)
const canRenew = computed(() => selected.value?.status === 'self' || selected.value?.status === 'verified')
const title = computed(() => renewal.value ? '确认后续会话授权' : selected.value ? '核对身份指纹' : '身份指纹')
let disposed = false
let copyTicket = 0
onBeforeUnmount(() => { disposed = true; close() })
watch(() => props.peerId, close)
watch(raw, () => { confirmed.value = false })

function choose(person?: Entry, room?: Renewal) {
  copyTicket++
  selected.value = person
  renewal.value = room
  copied.value = confirmed.value = memories.value = false
  error.value = note.value = provided.value = ''
}
function close() {
  open.value = false
  directory.value = undefined
  search.value = ''
  choose()
}
function formatHex(value: string) { return value.match(/.{1,8}/g)?.join(' ') ?? '' }
async function copy() {
  const fingerprint = directory.value?.self.fingerprint
  if (!fingerprint) return
  const ticket = ++copyTicket
  copied.value = false
  error.value = ''
  try {
    await navigator.clipboard.writeText(fingerprint)
    if (ticket === copyTicket) copied.value = true
  } catch {
    if (ticket === copyTicket) error.value = '请选择本人的完整指纹，手动复制。'
  }
}
async function load(success?: string) {
  const id = props.peerId ?? selected.value?.accountId
  const result = await props.command('identity.list', props.peerId ? { accountId: props.peerId } : {}) as Directory
  if (disposed || !open.value) return
  const person = id === result.self.accountId ? result.self : result.peers.find(item => item.accountId === id)
  if (props.peerId && (!person || person.status === 'self')) {
    directory.value = undefined
    choose()
    throw new Error('当前好友或群成员中未找到此账号。')
  }
  directory.value = result
  choose(person)
  note.value = success ?? ''
}
async function run(operation: () => Promise<void>) {
  if (busy.value) return
  copyTicket++
  copied.value = false
  open.value = busy.value = true
  error.value = note.value = ''
  try { await operation() }
  catch (e) {
    if (!disposed) error.value = e instanceof Error ? e.message : '未能核实身份，请稍后重试。'
  } finally { busy.value = false }
}
function verify() {
  const target = selected.value
  if (!target || !matches.value || !confirmed.value || target.status === 'self') return
  const input = {
    accountId: target.accountId, identityVersion: target.identityVersion,
    fingerprint: raw.value, confirmed: true,
  }
  void run(async () => {
    await props.command('identity.verify', input)
    if (!disposed) await load('指纹已核实。需要恢复的会话请逐项确认。')
  })
}
function renew() {
  const target = selected.value, room = renewal.value
  if (!target || !room || !canRenew.value || !confirmed.value || (room.project && !memories.value)) return
  const input: Input = {
    accountId: target.accountId, identityVersion: target.identityVersion, fingerprint: target.fingerprint,
    conversationId: room.conversationId, revision: room.revision, confirmed: true,
    ...(room.project && { memoryHistory: true }),
  }
  void run(async () => {
    await props.command('identity.renew', input)
    if (!disposed) await load('已授权该会话的后续消息。待发消息仍需手动选择。')
  })
}
</script>

<template>
  <button v-if="peerId" type="button" class="mf-btn" :disabled="busy" @click="run(() => load())">
    <Fingerprint :size="15"/><slot>核对身份</slot>
  </button>
  <div v-else class="mf-row">
    <Fingerprint :size="18"/>
    <div class="mf-copy">
      <h4>身份指纹</h4>
      <p>查看本人指纹，核对好友及群成员的身份变化。</p>
    </div>
    <button type="button" class="mf-btn" :disabled="busy" @click="run(() => load())">查看并核对</button>
  </div>
  <Sheet v-if="open" :title="title" :busy="busy" :error="error" @close="close">
    <section v-if="directory" class="m-scroll body">
      <p v-if="note" role="status" class="mf-feedback">{{ note }}</p>
      <template v-if="selected && renewal">
        <h4>{{ roomKinds[renewal.kind] }} · {{ renewal.title }}</h4>
        <p class="mf-note m-wrap">会话编号 {{ renewal.conversationId }}</p>
        <p>允许 {{ selected.username }} 的第 {{ selected.identityVersion }} 版身份接收该会话的后续消息。</p>
        <p class="m-tip">旧聊天、原有任务授权、付款和外发权限不会恢复。其他成员仍需各自核实身份。</p>
        <label v-if="renewal.project" class="mf-check">
          <input type="checkbox" v-model="memories" :disabled="busy"/>
          允许查看本群保留的全部记忆及历次修订
        </label>
        <label class="mf-check">
          <input type="checkbox" v-model="confirmed" :disabled="busy"/>我确认只恢复这一个会话的后续消息
        </label>
      </template>
      <template v-else-if="selected">
        <div class="m-row">
          <strong class="m-grow m-wrap">{{ selected.username }}</strong>
          <span class="m-tag" :class="{warn:!canRenew}">{{ labels[selected.status] }}</span>
        </div>
        <p class="mf-note m-wrap">账号编号 {{ selected.accountId }}</p>
        <div v-if="selected.fingerprint">
          <p class="mf-note">第 {{ selected.identityVersion }} 版
            <span v-if="selected.changedAt"> · 更新于 {{ new Date(selected.changedAt).toLocaleString() }}</span>
          </p>
          <code>{{ formatHex(selected.fingerprint) }}</code>
        </div>
        <details v-if="selected.previous">
          <summary>查看先前的第 {{ selected.previous.identityVersion }} 版指纹</summary>
          <code>{{ formatHex(selected.previous.fingerprint) }}</code>
        </details>
        <p v-if="selected.waiting" class="mf-note">另有 {{ selected.waiting }} 个会话需要由对方或群主恢复。</p>
        <p v-if="selected.status==='conflict'" class="m-error">本机与服务记录冲突，请暂停联系并核对设备，不能直接覆盖原指纹。</p>
        <p v-else-if="selected.status==='missing'" class="m-tip">对方尚无可核实的公钥。</p>
        <template v-else-if="!canRenew">
          <p class="m-tip">请在当面或其他可信渠道取得对方的「本人指纹」。切勿直接复制上面显示的指纹，也不要使用待核实会话中发来的内容。</p>
          <label>对方独立提供的完整指纹
            <textarea v-model="provided" rows="2" autocomplete="off" spellcheck="false" :disabled="busy"
              maxlength="192" placeholder="64 位十六进制字符，可含空格"/>
          </label>
          <p v-if="raw && !matches" class="m-error" role="alert">
            {{ raw.length < 64 ? '请填写完整指纹。' : '指纹不同，请暂停操作，联系本人核对。' }}
          </p>
          <label class="mf-check">
            <input type="checkbox" v-model="confirmed" :disabled="busy || !matches"/>
            我已通过独立渠道核实账号和完整指纹
          </label>
        </template>
        <template v-if="selected.renewals.length">
          <strong>单独恢复会话</strong>
          <p v-if="!canRenew" class="mf-note">先核实身份，再分别授权后续消息。</p>
          <p v-else-if="selected.status==='self'" class="mf-note">恢复群主身份前，其他群成员需先核实你的新指纹。</p>
          <button v-for="room in selected.renewals" :key="room.conversationId" class="entry"
            :disabled="busy || !canRenew" @click="choose(selected, room)">
            <span class="m-grow m-wrap">{{ room.title }}
              <small class="m-muted">{{ roomKinds[room.kind] }} · 编号末尾 {{ room.conversationId.slice(-8) }}</small>
            </span><ChevronRight :size="15"/>
          </button>
        </template>
      </template>
      <template v-else>
        <div class="m-row">
          <strong class="m-grow">本人指纹 · 第 {{ directory.self.identityVersion }} 版</strong>
          <button class="m-text" :disabled="busy" @click="copy">
            <component :is="copied ? Check : Copy" :size="15"/>{{ copied ? '已复制' : '复制本人指纹' }}
          </button>
        </div>
        <code>{{ formatHex(directory.self.fingerprint) }}</code>
        <p class="mf-note">可当面出示或通过其他可信渠道交给对方核实。请保管好账号恢复码和历史密钥。</p>
        <p v-if="directory.self.waiting" class="mf-note">
          你的 {{ directory.self.waiting }} 个旧会话正等待私聊对方或群主核实新身份并恢复。
        </p>
        <button v-if="directory.self.renewals.length" class="mf-btn" :disabled="busy" @click="choose(directory.self)">
          查看本人待恢复的群聊
        </button>
        <input type="search" aria-label="查找好友或群成员" placeholder="查找账号或群名" v-model="search"/>
        <p v-if="peers.length===0" class="mf-note">{{ search ? '没有匹配的成员。' : '暂无好友或群成员。' }}</p>
        <div>
          <button v-for="person in peers" :key="person.accountId" class="entry"
            :disabled="busy" @click="choose(person)">
            <span class="m-grow m-clip">
              <strong>{{ person.username }}</strong>
              <small class="m-muted m-clip">{{ person.friend ? '好友' : '群成员' }} {{ person.groups.join('、') }}</small>
            </span>
            <span v-if="person.renewals.length && person.status==='verified'" class="m-tag warn">待授权</span>
            <span v-else class="m-tag" :class="{warn:person.status==='review'||person.status==='conflict'}">
              {{ labels[person.status] }}
            </span>
            <ChevronRight :size="16"/>
          </button>
        </div>
      </template>
    </section>
    <p v-else-if="busy" role="status">正在核对身份资料…</p>
    <template #actions>
      <button v-if="selected && (!peerId || renewal)" class="mf-btn" :disabled="busy" @click="choose(renewal ? selected : undefined)">
        <ArrowLeft :size="14"/>返回
      </button>
      <button class="mf-btn" :disabled="busy" @click="run(() => load())"><RefreshCw :size="14"/>刷新</button>
      <button v-if="renewal" class="mf-btn primary" :disabled="busy || !confirmed || (renewal.project && !memories)"
        @click="renew">允许后续消息</button>
      <button v-else-if="selected && (selected.status==='review'||selected.status==='initial')"
        class="mf-btn primary" :disabled="busy || !matches || !confirmed" @click="verify">确认核实</button>
      <button v-else class="mf-btn primary" :disabled="busy" @click="close">完成</button>
    </template>
  </Sheet>
</template>

<style scoped>
.body { max-height: 58vh; display: flex; flex-direction: column; gap: 12px; }
.body > * { flex-shrink: 0; }
.entry { width: 100%; display: flex; text-align: left; align-items: center; gap: 8px; padding: 9px 4px; border-bottom: 1px solid var(--line); }
.entry:hover { background: var(--soft); }
.entry small { display: block; }
.warn { color: #805e18; background: #fff4d7; }
code { display: block; font-size: 13px; line-height: 1.8; background: var(--soft); border-radius: 8px; padding: 10px; user-select: all; word-break: normal; }
summary { cursor: pointer; color: var(--muted); }
</style>
