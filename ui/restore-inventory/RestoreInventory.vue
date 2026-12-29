<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { Archive, FileCheck, Files, ListChecks, Paperclip, RefreshCw, Search } from 'lucide-vue-next'
import type { RecoveryInventory, RecoveryItem } from '../../src/shared/recovery-inventory.ts'
import type { FeatureProps } from '../features/actions.ts'
import { lines } from '../temporary/index.ts'
import { titleFor } from '../view.ts'
import Sheet from '../components/Sheet.vue'
import BackupRestore from './BackupRestore.vue'

const props = defineProps<FeatureProps>()
const standalone = computed(()=>props.state.standalone===true)
const groups = [
  {kind:'source', title:'本地原件', icon:Files, hint:'请从原设备找回同一版本的原件。'},
  {kind:'delivery', title:'正式文件', icon:FileCheck, hint:'尚未核实对应备份，请在原设备查找文件。'},
  {kind:'backup', title:'成果备份', icon:Archive, hint:'可批量补齐到本机，或在「成果备份」中按版本下载。'},
  {kind:'attachment', title:'聊天附件', icon:Paperclip, hint:'在原会话中找到对应消息，按当前权限下载。'},
] as const
const labels: Record<RecoveryItem['status'],string> = {
  'version-only':'仅有交付记录', downloadable:'可下载', verified:'本机缓存已核验', 'missing-original':'需重新提供原件',
}
const open = ref<'inventory'|'restore'>()
const busy = ref(false)
const failed = ref(false)
const inventory = shallowRef<RecoveryInventory>()
const query = ref('')
const limit = ref<Partial<Record<RecoveryItem['kind'],number>>>({})
const session = computed(() => {
  const {online,session,devices} = props.state
  if (online && session && !session.locked &&
      devices.some(d=>d.current && d.id===session.deviceId && d.trusted && !d.revoked)) return session
})
const rooms = computed(()=>new Map(props.state.conversations.map(room=>[room.id,room])))
const tasks = computed(()=>new Map(props.state.projects.map(project=>[
  project.conversationId,new Map(project.tasks.map(task=>[task.id,task.title])),
])))
function location(item:RecoveryItem) {
  const room = rooms.value.get(item.conversationId)
  const task = item.taskId && tasks.value.get(item.conversationId)?.get(item.taskId)
  return room && [titleFor(props.state,room),task].filter(Boolean).join(' · ')
}
function valid(item:RecoveryItem) {
  if (![item?.id,item?.name,item?.version,item?.conversationId].every(v=>typeof v==='string' && v) ||
      [item.sha256,item.projectVersion].some(v=>v!==undefined && typeof v!=='string') ||
      (item.expiresAt!==undefined && !Number.isFinite(item.expiresAt))) return false
  if (item.kind==='source') return item.status==='missing-original' &&
    (!item.ranges || (Array.isArray(item.ranges) && item.ranges.every(r=>
      Number.isSafeInteger(r.from) && Number.isSafeInteger(r.to) && r.from>=1 && r.to>=r.from)))
  if (item.kind==='delivery') return item.status==='version-only'
  return (item.kind==='backup' || item.kind==='attachment') &&
    (item.status==='downloadable' || item.status==='verified')
}
const sections = computed(()=>{
  const search = query.value.trim().toLowerCase()
  const items = (inventory.value?.items ?? []).filter(item=>!search ||
    [item.name,item.version,item.projectVersion,item.sha256,location(item)].some(s=>s?.toLowerCase().includes(search)))
  return groups.map(group=>({...group,items:items.filter(item=>item.kind===group.kind),limit:limit.value[group.kind] ?? 12}))
    .filter(group=>group.items.length)
})
watch(query,()=>{ limit.value = {} })

let ticket = 0
let timer: number | undefined
function close() {
  ++ticket
  window.clearTimeout(timer)
  inventory.value = undefined
  open.value = undefined
  busy.value = failed.value = false
  query.value = ''
  limit.value = {}
  document.removeEventListener('visibilitychange',hide)
  window.removeEventListener('offline',close)
}
function hide() { if (document.hidden) close() }
function expire(at:number) {
  if (!Number.isFinite(at)) return
  if (at<=Date.now()) return close()
  timer = window.setTimeout(()=>expire(at),Math.min(at-Date.now(),2_147_483_647))
}
onBeforeUnmount(close)
// A projection can invalidate access before a slow response arrives. Do not reuse its records.
watch(()=>open.value ? JSON.stringify([session.value?.accountId,session.value?.deviceId,
  props.state.settings?.workspace,
  props.state.conversations.map(r=>[r.id,r.revision,r.asAgentId]).sort(),
  props.state.projects.map(p=>[p.conversationId,p.control?.canRun,p.control?.holderId]).sort(),
  props.state.identityNotices?.map(n=>[n.accountId,n.identityVersion,n.groupIds]).sort(),
]) : '', (next,prev)=>{ if (next && prev) close() })

function show(view:'inventory'|'restore') {
  if (open.value || !session.value) return
  open.value = view
  document.addEventListener('visibilitychange',hide)
  window.addEventListener('offline',close)
  if (view==='inventory') void load()
}
async function load() {
  if (busy.value || !session.value) return
  const requested = ++ticket
  busy.value = true
  failed.value = false
  inventory.value = undefined
  window.clearTimeout(timer)
  try {
    const result = await props.command('restore.inventory',{}) as RecoveryInventory
    if (requested!==ticket) return
    if (!session.value || result?.accountId!==session.value.accountId || result.deviceId!==session.value.deviceId ||
        typeof result.partial!=='boolean' || !Array.isArray(result.items) || !result.items.every(valid)) {
      throw new Error()
    }
    inventory.value = result
    expire(result.items.reduce((at,item)=>Math.min(at,item.expiresAt ?? Infinity),Infinity))
  } catch {
    if (requested===ticket) failed.value = true
  } finally {
    if (requested===ticket) busy.value = false
  }
}
</script>

<template>
  <button v-if="session" type="button" class="mf-link" aria-haspopup="dialog" @click="show('inventory')">
    <ListChecks :size="16"/>{{ standalone ? '本机文件清单' : '换机清单' }}
  </button>
  <button v-if="session" type="button" class="mf-btn" aria-haspopup="dialog" @click="show('restore')">批量恢复</button>
  <BackupRestore v-if="open==='restore' && session" :state="state" :command="command" @close="close"/>
  <Sheet v-if="open==='inventory' && session" :title="standalone ? '本机文件清单' : '换机文件清单'" :width="580" @close="close">
    <div class="m-form">
      <p v-if="busy" class="mf-note" role="status">正在核对本机可见的文件记录…</p>
      <p v-else-if="failed" class="m-error" role="alert">{{ standalone ? '暂时无法核对本机文件清单，请重试。' : '暂时无法核对清单，请检查连接和设备权限后重试。' }}</p>
      <template v-else-if="inventory">
        <p class="mf-note">查看清单不会下载文件。文字副本无法还原原表和公式。</p>
        <p v-if="inventory.partial" class="m-tip" role="status">{{ standalone ? '部分记录暂时无法核对，请刷新后重试。' : '部分记录尚未同步或暂时无权核对。请确认项目移交和访问权限后刷新。' }}</p>
        <label v-if="inventory.items.length>12 || query" class="mf-find"><Search :size="16"/>
          <input v-model="query" type="search" aria-label="查找恢复记录" placeholder="查找文件名、会话或版本">
        </label>
        <p v-if="!sections.length" class="mf-note">{{ query ? '没有匹配的记录。' : standalone ? '暂无可核对的文件记录。' : '暂无可核对的文件记录。请在原设备确认本地原件。' }}</p>
        <section v-for="group in sections" :key="group.kind" :aria-label="group.title">
          <h3 class="m-row"><component :is="group.icon" :size="17"/>{{ group.title }} <span class="m-muted">{{ group.items.length }} 项</span></h3>
          <p class="mf-caption">{{ standalone ? group.hint.replace('原设备','本机') : group.hint }}</p>
          <article v-for="item in group.items.slice(0,group.limit)" :key="JSON.stringify([item.id,item.messageId,item.version])">
            <div class="mf-line">
              <strong><bdi>{{ item.name }}</bdi></strong>
              <span class="mf-chip" :class="{amber:group.kind==='source'||group.kind==='delivery'}">{{ labels[item.status] }}</span>
            </div>
            <p v-if="location(item) || item.projectVersion" class="mf-note">
              {{ location(item) }}<template v-if="item.projectVersion"> · 正式交付版本 {{ item.projectVersion }}</template>
            </p>
            <p v-if="item.ranges?.length" class="mf-note">文字副本范围 {{ item.ranges.map(lines).join('、') }}</p>
            <details>
              <summary>版本 {{ item.version.length>16 ? item.version.slice(0,12)+'…' : item.version }}<span v-if="item.size!==undefined"> · {{ item.size }} 字节</span></summary>
              <p>{{ item.sha256===item.version?'版本（SHA-256）':'版本' }} <code>{{ item.version }}</code></p>
              <p v-if="item.sha256 && item.sha256!==item.version">SHA-256 <code>{{ item.sha256 }}</code></p>
              <p v-if="item.expiresAt">副本于 {{ new Date(item.expiresAt).toLocaleString('zh-CN') }} 到期</p>
            </details>
          </article>
          <button v-if="group.items.length>group.limit" type="button" class="mf-link" @click="limit[group.kind]=group.limit+12">显示更多{{ group.title }}</button>
        </section>
      </template>
    </div>
    <template #footer>
      <div class="mf-line">
        <span class="mf-note">只读核对 · 不自动下载</span>
        <button type="button" class="mf-btn" :disabled="busy" @click="load"><RefreshCw :size="15"/>刷新清单</button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
h3 svg { color:var(--accent); }
.m-form { gap:14px; }
.mf-caption { margin:5px 0 3px; }
article { padding:7px 0; overflow-wrap:anywhere; }
article:last-child { padding-bottom:0; }
article + article { border-top:1px solid var(--line); }
article .mf-line { flex-wrap:wrap; gap:4px 10px; }
details { font-size:13px; }
summary { color:var(--accent-hover); cursor:pointer; padding:2px 0; }
code { user-select:all; }
</style>
