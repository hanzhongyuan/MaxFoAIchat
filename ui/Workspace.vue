<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { Bot, BookUser, CloudOff, FolderOpen, Inbox, MessageCircle, MessagesSquare, Network, Settings, Shapes, X } from 'lucide-vue-next'
import type { AppState, Command } from '../src/shared/api.ts'
import type { SystemRoleId } from '../src/shared/system-roles.ts'
import { countText, listenNarrow, pageFor, titleFor, type CreateType } from './view.ts'
import type { Notice, Page, Section } from './host.ts'
import { key } from './desk.ts'
import { Drafts } from './drafts.ts'
import Face from './components/Face.vue'
import ConversationList from './components/ConversationList.vue'
import ChatWindow from './components/ChatWindow.vue'
import Welcome from './components/Welcome.vue'
import Contacts from './components/Contacts.vue'
import SystemFriends from './components/SystemFriends.vue'
import CreateSheet from './components/CreateSheet.vue'
import AddFriendSheet from './components/AddFriendSheet.vue'
import InboxSheet from './components/InboxSheet.vue'
import SettingsPanel from './features/SettingsPanel.vue'
import IdentityNotices from './recovery/IdentityNotices.vue'

const props = defineProps<{ state: AppState, command: Command, notify: Notice }>()
const state = computed(() => props.state)
const me = props.state.session!.accountId
const page = ref<Page>('recent')
const systemRole = ref<SystemRoleId>('manager')
let previous = { page:'recent' as Page, detail:false, archive:false }
const section = ref<Section>('account')
const archive = ref(false)
const detail = ref(false)
const compact = listenNarrow(760)
const small = ref(compact.matches)
const createForm = ref<{ kind: Exclude<CreateType,'friend'>, parentId?: string } | { kind:'friend', username?:string }>()
const tray = ref<'pending' | 'outbox'>()
const opening = ref<string>()
const active = computed(() => {
  const c = props.state.conversations.find(row => row.id === (opening.value ?? props.state.activeId))
  if (!c || props.state.session?.locked) return undefined
  if (page.value === 'recent' || pageFor(c.kind) === page.value) return c
})
const list = ref<InstanceType<typeof ConversationList>>()
const chat = ref<InstanceType<typeof ChatWindow>>()
const pendingTask = ref<{ chat: string, task: string }>()
const drafts = new Drafts(props.command)
const settingsCommand:Command=async(action,input)=>{
  if(['logout','changePassword','identity.rebuild'].includes(action)) {
    // Finish any autosave already in flight before the host tears down this session.
    try { await drafts.flushAll() }
    catch { /* An inaccessible conversation must not prevent signing out. */ }
  }
  return props.command(action,input)
}
let removeQuitHandler: (()=>void) | undefined
const dismissedNotice = ref('')
const locked = computed(() => props.state.session?.locked)
const nav = [
  { id: 'recent', icon: MessagesSquare, label: '最近' },
  { id: 'direct', icon: MessageCircle, label: '真人' },
  { id: 'ai', icon: Bot, label: 'AI' },
  { id: 'agent', icon: Network, label: 'AI 互聊' },
  { id: 'groups', icon: FolderOpen, label: '群聊' },
  { id: 'contacts', icon: BookUser, label: '通讯录' },
  { id: 'system', icon: Shapes, label: '系统好友' }
] as const
const badges = computed(() => {
  const s = props.state
  const counts: Record<Page, number> = { recent: 0, direct: 0, ai: 0, agent: 0, groups: 0, contacts: 0, system: 0, settings: 0 }
  if (locked.value) return counts
  for (const c of s.conversations) counts[pageFor(c.kind)] += c.unread
  counts.contacts = s.requests.filter(r => r.to.accountId === me && r.status === 'pending').length +
    s.links.filter(l => l.status === 'pending' && s.agents.some(a => a.id === l.toAgentId && a.ownerId === me)).length
  return counts
})
const totals = computed(() => [
  props.state.conversations.reduce((n,c)=>n+c.unread,0),
  props.state.todos.length + badges.value.contacts + props.state.collaborations.filter(c=>c.status==='pending').length,
  !!props.state.settings?.notifications
] as const)
watch([() => totals.value[0], () => totals.value[1], () => totals.value[2], locked], ([unread,todos,enabled,concealed]) => {
  window.maxfoDesktop?.setBadge?.(concealed?0:unread,concealed?0:todos,enabled&&!concealed)
}, {immediate:true})

function go(id: Page) {
  ++openTicket
  opening.value = undefined
  pendingTask.value = undefined
  if (id==='settings' && page.value!=='settings') {
    previous={page:page.value,detail:detail.value && (page.value==='system' || !!active.value),archive:archive.value}
  }
  page.value = id
  detail.value = false
  if (id === 'groups') archive.value = false
}
function returnFromSettings() {
  page.value=previous.page
  archive.value=previous.archive
  detail.value=previous.detail && (page.value==='system' || !!active.value)
}
function settings(id: Section) {
  section.value = id
  go('settings')
}
function create(kind: CreateType, parentId?: string) {
  createForm.value = kind === 'friend' ? { kind } : { kind, parentId }
}
function searchFriend(username:string) { createForm.value = { kind:'friend', username } }
function inbox(which: 'pending' | 'outbox') { tray.value = which }
function created() {
  ++openTicket
  opening.value = undefined
  const c = props.state.conversations.find(row => row.id === props.state.activeId)
  if (!c) return
  page.value = pageFor(c.kind)
  archive.value = c.archived
  detail.value = true
}
let openTicket = 0
async function open(id: string, taskId?: string): Promise<boolean> {
  const c = props.state.conversations.find(row => row.id === id)
  if (!c) { props.notify('此会话已不可用', 'error'); return false }
  const ticket = ++openTicket
  const current = props.state.activeId
  const changed = current !== id || !!opening.value
  if (page.value !== 'recent' || taskId || c.kind === 'task') page.value = pageFor(c.kind)
  archive.value = c.archived
  detail.value = true
  pendingTask.value = undefined
  opening.value = id
  // The draft is owned by its room for the entire login. Saving the old
  // viewport must not hold up a click or decide which room gets the focus.
  if (current && current !== id) void drafts.flush(current).catch(() => {})
  try {
    // A → B → A also needs a real second selection while B is still pending.
    if (changed) await props.command('open', { conversationId: id })
  } catch { return false }
  finally { if (ticket === openTicket) opening.value = undefined }
  if (ticket !== openTicket) return false
  pendingTask.value = taskId ? { chat: id, task: taskId } : undefined
  tray.value = undefined
  await nextTick()
  if (taskId && active.value?.id === id && chat.value) {
    chat.value.showTask(taskId)
    pendingTask.value = undefined
  }
  return true
}
provide(key, { state, me, command: props.command, notify: props.notify, page, archive, detail, drafts,
  go, settings, open, create, searchFriend, inbox, created })
provide('openMcp',()=>settings('mcp'))

watch(() => props.state, snapshot => {
  drafts.prune(new Set(snapshot.conversations.map(c => c.id)))
  drafts.reconcile(snapshot)
})
watch(() => props.state.notice, () => { dismissedNotice.value = '' })
watch(() => active.value?.id, async id => {
  if (!id) { detail.value = false; return }
  await nextTick()
  if (pendingTask.value?.chat === id && chat.value) {
    chat.value.showTask(pendingTask.value.task)
    pendingTask.value = undefined
  }
})
function onPending() {
  if (locked.value || document.querySelector('dialog[open]')) return
  go('ai')
  inbox('pending')
}
function onKey(event: KeyboardEvent) {
  if (locked.value || document.querySelector('dialog[open]')) return
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    go('recent')
    void nextTick(() => list.value?.focusSearch())
  } else if (event.key === 'Escape' && !event.defaultPrevented && small.value) detail.value = false
}
function resized() { small.value = compact.matches }
onMounted(() => {
  removeQuitHandler = window.maxfoDesktop?.onBeforeQuit?.(() => drafts.flushAll())
  window.addEventListener('keydown', onKey)
  window.addEventListener('maxfo:pending', onPending)
  compact.addEventListener('change', resized)
})
onBeforeUnmount(() => {
  window.maxfoDesktop?.setBadge?.(0,0,false)
  removeQuitHandler?.()
  ++openTicket
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('maxfo:pending', onPending)
  compact.removeEventListener('change', resized)
  drafts.close()
})
</script>
<template>
  <main class="workspace" :class="{'show-detail':detail}">
    <nav class="rail" aria-label="主要功能">
      <button class="self" :title="state.session?.username" aria-label="账号与设备" @click="settings('account')">
        <Face :name="state.session!.username" :seed="me" :size="38"/>
        <span :class="['presence',{offline:!state.online}]"></span>
      </button>
      <div class="rail-links">
        <button v-for="item in nav" :key="item.id" :title="item.label" :aria-label="item.label"
          :aria-description="badges[item.id] ? badges[item.id] + ' 条未读' : undefined" :aria-current="page===item.id ? 'page':undefined"
          :class="['nav-button',{active:page===item.id,system:item.id==='system'}]" @click="go(item.id)">
          <component :is="item.icon" :size="21"/><span>{{ item.label }}</span>
          <span v-if="badges[item.id]" class="m-badge">{{ countText(badges[item.id]) }}</span>
          <span v-else-if="item.id==='ai' && !locked && (state.todos.length || state.collaborations.some(g=>g.status==='pending'))"
            class="attention" aria-label="有待处理事项"></span>
        </button>
      </div>
      <div class="rail-end">
        <button v-if="!locked && state.outbox.length" class="nav-button" title="待发箱" @click="inbox('outbox')">
          <Inbox :size="20"/><span>待发</span><span class="m-badge">{{ countText(state.outbox.length) }}</span>
        </button>
        <button :class="['nav-button',{active:page==='settings'}]" title="设置" @click="settings('account')">
          <Settings :size="21"/><span>设置</span>
        </button>
      </div>
    </nav>
    <div class="body m-col m-grow">
      <div v-if="!state.online" class="bar offline-bar m-row">
        <CloudOff :size="15"/><span class="m-clip">协作服务离线，发往他人的消息须在重连后手动发送</span>
        <button v-if="!locked" class="m-link" @click="inbox('outbox')">待发箱</button>
      </div>
      <div v-if="state.notice && state.notice !== dismissedNotice" class="bar m-row">
        <span class="m-clip" :title="state.notice">{{ state.notice }}</span>
        <button class="m-icon" aria-label="关闭通知" @click="dismissedNotice=state.notice"><X :size="15"/></button>
      </div>
      <IdentityNotices/>
      <div class="content m-grow">
        <SettingsPanel v-if="page==='settings'" :state="state" :command="settingsCommand" :initial-section="section" @close="returnFromSettings"/>
        <Welcome v-else-if="locked"/>
        <Contacts v-else-if="page==='contacts'"/>
        <SystemFriends v-else-if="page==='system'" v-model="systemRole" :small="small"/>
        <template v-else>
          <ConversationList ref="list" v-show="!small || !detail" :active="active"/>
          <section v-if="active && active.id!==state.activeId" v-show="!small || detail" class="opening m-grow" aria-busy="true">
            <strong class="m-clip">{{ titleFor(state,active) }}</strong>
            <div role="status" class="m-muted">正在打开会话…</div>
          </section>
          <ChatWindow v-else-if="active" v-show="!small || detail" ref="chat" :key="active.viewKey??active.id" :chat="active" :visible="!small || detail"/>
          <Welcome v-else-if="!small"/>
        </template>
      </div>
    </div>
    <template v-if="createForm && !locked">
      <AddFriendSheet v-if="createForm.kind==='friend'" :username="createForm.username" @close="createForm=undefined"/>
      <CreateSheet v-else :key="createForm.kind" v-bind="createForm" @close="createForm=undefined"/>
    </template>
    <InboxSheet v-if="tray && !locked" :which="tray" @close="tray=undefined"/>
  </main>
</template>
<style scoped>
.workspace { display: flex; flex: 1; min-height: 0; }
.content { display: flex; position: relative; overflow: hidden; }
.opening { min-width:0; padding:18px; background:var(--panel,#fff); }
.opening strong { display:block; font-size:17px; }
.opening [role=status] { margin-top:24px; font-size:13px; }
.content > :deep(.mf-settings) { flex: 1; }
.rail { width: 76px; flex-shrink: 0; display: flex; align-items: center; flex-direction: column; gap: 18px; padding: 18px 6px 11px;
  color: #bad1ce; background: linear-gradient(165deg,#164845,var(--rail) 42%,#102f30); z-index: 2; }
.self { position: relative; padding: 0; border-radius: 50%; }
.self:focus-visible, .rail button:focus-visible { outline-color: #94f6d9; }
.presence, .attention { display: block; border-radius: 50%; position: absolute; bottom: 0; right: 0; width: 12px; height: 12px; background: #5ce9b7; border: 2px solid #164845; }
.presence.offline { background: #a9b8b9; }
.rail-links { flex: 1; min-height: 0; width: 100%; overflow: auto; scrollbar-width: none; display: flex; flex-direction: column; align-items: center; gap: 5px; padding: 3px; }
.rail-end { display: flex; flex-direction: column; gap: 6px; }
.nav-button { position: relative; width: 56px; min-height: 56px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  font-size: 11px; line-height: 1.3; border-radius: 12px; white-space: nowrap; }
.nav-button:hover { background: #ffffff14; color: white; }
.nav-button.active { background: #baf3e4; color: #124f47; font-weight: 600; }
.nav-button .m-badge { position: absolute; top: 1px; right: -2px; font-size: 10px; min-width: 16px; line-height: 16px; }
.attention { bottom: auto; top: 4px; right: 7px; height: 9px; width: 9px; border: 0; background: #ffb16c; }
.bar { padding: 5px 15px; color: var(--accent-hover); background: var(--tint); font-size: 13px; justify-content: center; flex: none; }
.bar .m-icon { height: 23px; width: 23px; }
.bar .m-link { flex: none; }
.offline-bar { color: #815e29; background: #fff7df; }
@media (max-height: 620px) {
  .rail { padding-block: 10px; gap: 9px; }
  .nav-button { min-height: 47px; }
}
@media (max-width: 1024px) { .rail { width: 67px; } }
@media (max-width: 760px) {
  .workspace { flex-direction: column-reverse; }
  .rail { width: 100%; padding: 5px 4px; flex-direction: row; justify-content: space-between; gap: 1px; }
  .rail-links, .rail-end { flex-direction: row; width: auto; gap: 1px; padding: 0; }
  .rail-links { justify-content: space-evenly; }
  .nav-button { min-width: 39px; width: 54px; min-height: 48px; }
  .rail .self, .workspace.show-detail .rail { display: none; }
}
@media (max-width: 460px) { .rail-end .nav-button { width: 41px; } .rail .nav-button { font-size: 10px; } }
@media (max-width: 390px) {
  .rail-links .nav-button { flex:1; min-width:29px; }
  .rail-links .system { flex:1.45; min-width:46px; }
  .rail-end .nav-button { width:35px; min-width:35px; }
}
</style>
