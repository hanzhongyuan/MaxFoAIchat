<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  Archive, ArrowUpRight, Bot, CheckSquare, ChevronRight, FolderPlus, Inbox, MessageCirclePlus, MessagesSquare,
  Network, Plus, Search, UserPlus, UsersRound, X
} from 'lucide-vue-next'
import type { Conversation } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { activeModel, chatModelLabel } from '../model-label.ts'
import { countText, dateLabel, indexMembers, kindNames, pageFor, titleFor, type CreateType } from '../view.ts'
import Face from './Face.vue'
import ListBlocks from './ListBlocks.vue'
import MemberLabel from './MemberLabel.vue'
const props = defineProps<{ active?: Conversation }>()
const { state, page, archive, create, open, inbox, settings } = useDesk()
const labels = { recent: '最近会话', ai: 'AI', direct: '真人', agent: 'AI 互聊', groups: '群聊', contacts: '通讯录', settings: '设置' }
const allCreateItems = [
  { kind: 'friend', title: '添加好友', icon: UserPlus },
  { kind: 'newAgent', title: '创建智能体', icon: Bot },
  { kind: 'direct', title: '新建私聊', icon: MessageCirclePlus },
  { kind: 'group', title: '创建真人群', icon: UsersRound },
  { kind: 'project', title: '新建项目群', icon: FolderPlus },
  { kind: 'agent', title: '发起 AI 互聊', icon: Network }
] as const
const createItems = computed(() => state.value.standalone===true
  ? allCreateItems.filter(item => item.kind==='newAgent' || item.kind==='project' || item.kind==='agent')
  : allCreateItems)
const emptyAction = computed(() => page.value==='system' ? undefined : ({
  recent: state.value.standalone===true ? { kind:'newAgent' as const, title:'创建智能体' } : { kind:'friend' as const, title:'添加好友' },
  direct:{ kind:'friend', title:'添加好友' },
  ai: { kind:'newAgent', title:'创建智能体' }, agent:{ kind:'link', title:'添加 AI 好友' },
  groups: { kind:'project', title:'新建项目群' }, contacts:{ kind:'friend', title:'添加好友' },
  settings:{ kind:'friend', title:'添加好友' }
} as const)[page.value])
const menu = ref(false)
const popover = ref<HTMLElement>()
const menuButton = ref<HTMLButtonElement>()
const query = ref('')
const search = ref<HTMLInputElement>()
const scroller = ref<HTMLElement>()
const heading = computed(() => page.value==='system' ? '' : labels[page.value])
const pendingCount = computed(() => state.value.todos.length +
  (state.value.standalone===true ? 0 : state.value.collaborations.filter(g=>g.status==='pending').length))
const queryTerm = computed(() => query.value.trim().toLowerCase())
const members = computed(() => indexMembers(state.value))
// The order and small-group rollups depend on the snapshot, not on the typed search.
const ordered = computed(() => {
  const data = state.value, index = members.value
  const tasks = new Map<string, Conversation[]>()
  const roots: Conversation[] = []
  for (const c of data.conversations) {
    if (c.kind !== 'task' || !c.parentId || !index.rooms.has(c.parentId)) {
      roots.push(c)
      continue
    }
    const list = tasks.get(c.parentId) ?? []
    list.push(c)
    tasks.set(c.parentId, list)
  }
  return roots.map(c => {
    const subs = tasks.get(c.id) ?? []
    let latest = c.lastAt, unseen = 0
    for (const task of subs) {
      latest = Math.max(latest, task.lastAt)
      if (task.unread > 0) unseen++
    }
    return { c, subs, unseen, latest, match: undefined as Conversation | undefined, name: titleFor(data, c, index) }
  }).sort((a,b) => b.latest - a.latest)
})
const visible = computed(() => {
  const tab = page.value, archived = archive.value
  return ordered.value.filter(({c}) => tab === 'recent' ? !c.archived :
    pageFor(c.kind) === tab && (tab !== 'groups' || c.archived === archived))
    .map(row => {
      // Formatting old dates allocates an Intl formatter. Defer it until this row is mounted.
      let date: string | undefined
      return { ...row, get date() { return date ??= row.latest ? dateLabel(row.latest, true) : '' } }
    })
})
function fields(c: Conversation, name: string) {
  return [name.toLowerCase(), c.draft?.toLowerCase(), c.lastText?.toLowerCase()]
}
// Build only while searching. Keep fields separate so a match cannot cross a field boundary.
const searchable = computed(() => visible.value.map(row => ({
  row, text: fields(row.c, row.name),
  subs: row.subs.map(c => ({ c, text: fields(c, titleFor(state.value, c, members.value)) }))
})))
const rows = computed(() => {
  const term = queryTerm.value
  if (!term) return visible.value
  const result: typeof visible.value = []
  const contains = (text: string) => text?.includes(term)
  for (const {row, text, subs} of searchable.value) {
    if (text.some(contains)) result.push(row)
    else {
      const match = subs.find(task => task.text.some(contains))
      if (match) result.push({ ...row, match: match.c })
    }
  }
  return result
})
const sections = computed(() => {
  if (page.value !== 'groups') return [{ title: '', list: rows.value }]
  return [
    { title:'AI 项目群', list:rows.value.filter(r => r.c.kind === 'project') },
    { title:'真人群聊', list:rows.value.filter(r => r.c.kind === 'group') },
    { title:'受邀小群', list:rows.value.filter(r => r.c.kind === 'task') }
  ].filter(s => s.list.length)
})
const current = computed(() => props.active?.parentId || props.active?.id)
function make(kind: CreateType) {
  menu.value = false
  create(kind)
}
function outside(e: Event) {
  if (menu.value && !popover.value?.contains(e.target as Node)) menu.value = false
}
function escape() {
  if (menu.value) { menu.value = false; menuButton.value?.focus() }
  else if (query.value) query.value = ''
  else search.value?.blur()
}
function first() {
  const row = sections.value[0]?.list[0]
  if (row) void open(row.match?.id ?? row.c.id)
}
function focusSearch() {
  search.value?.focus()
  search.value?.select()
}
defineExpose({ focusSearch })
onMounted(() => {
  document.addEventListener('pointerdown', outside)
  document.addEventListener('focusin', outside)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', outside)
  document.removeEventListener('focusin', outside)
})
watch(page, () => { menu.value = false; query.value = '' })
watch([page, archive, queryTerm], () => { if (scroller.value) scroller.value.scrollTop = 0 })
</script>
<template>
  <aside class="list m-col" aria-label="会话列表" @keydown.esc.stop.prevent="escape">
    <header class="m-header">
      <h2 class="m-grow">{{ heading }}</h2>
      <button v-if="state.standalone!==true || state.outbox.length" class="m-icon" title="待发箱" aria-label="待发箱" @click="inbox('outbox')"><Inbox :size="19"/></button>
      <div class="menu-root" ref="popover">
        <button class="m-icon plus" ref="menuButton" aria-label="新建" title="新建" :aria-expanded="menu" @click="menu=!menu"><Plus :size="20"/></button>
        <div v-if="menu" class="menu m-col">
          <button v-for="item in createItems" :key="item.kind" @click="make(item.kind)">
            <component :is="item.icon" :size="17"/>{{ item.title }}
          </button>
        </div>
      </div>
    </header>
    <div class="filters m-col">
      <label class="search m-focus m-row">
        <Search :size="16"/><input ref="search" v-model="query" aria-label="搜索会话" :placeholder="'搜索' + (page==='groups'?'群聊':'会话')"
          @keydown.enter.prevent="!$event.isComposing && first()">
        <button v-if="query" class="m-round" aria-label="清空搜索" @click="query=''"><X :size="14"/></button>
        <kbd v-else-if="page==='recent'">Ctrl K</kbd>
      </label>
      <div v-if="page==='groups'" class="m-tabs">
        <button :class="{active:!archive}" :aria-pressed="!archive" @click="archive=false">进行中</button>
        <button :class="{active:archive}" :aria-pressed="archive" @click="archive=true">已归档</button>
      </div>
      <button v-if="page==='ai' || (page==='recent' && pendingCount)" class="pending m-row" aria-label="待我处理" @click="inbox('pending')">
        <CheckSquare :size="17"/><strong class="m-grow">待我处理</strong>
        <span v-if="pendingCount" class="m-badge">{{ countText(pendingCount) }}</span>
        <ChevronRight :size="17"/>
      </button>
      <button v-if="page==='agent'" class="m-text quick" @click="make('link')"><Network :size="15"/>添加 AI 好友</button>
    </div>
    <div ref="scroller" class="rows m-scroll m-grow">
      <section v-for="group in sections" :key="group.title">
        <h3 v-if="group.title" class="section-title">{{ group.title }} <span>{{ group.list.length }}</span></h3>
        <ListBlocks :items="group.list" :row-height="74" v-slot="{ items }">
        <button v-for="{c,unseen,date,match,name} in items" :key="c.id" class="item"
          :class="{active:c.id===current || c.id===active?.id}" :aria-current="c.id===current ? 'true' : undefined"
          @click="open(match?.id ?? c.id)">
          <Face :kind="c.kind" :seed="c.id" :name="name" :size="42" :index="members"/>
          <span class="m-col m-grow">
            <span class="m-row"><strong class="m-clip m-grow" :title="name">
              <MemberLabel v-if="c.kind==='ai' || c.kind==='agent'" :ids="c.agentIds" :index="members"/>
              <template v-else>{{ name }}</template>
            </strong><time v-if="date">{{ date }}</time></span>
            <span class="m-row last">
              <span class="m-clip m-grow">
                <template v-if="match">小群 · {{ match.title }}</template>
                <template v-else-if="c.draft"><span class="draft">[草稿]</span> {{ c.draft }}</template>
                <template v-else>{{ c.lastText || kindNames[c.kind] }}</template>
              </span>
              <span v-if="c.unread" class="m-badge" :aria-label="c.unread+' 条未读'">{{ countText(c.unread) }}</span>
            </span>
            <span v-if="unseen" class="sub-unread">{{ unseen }} 个小群有新消息</span>
          </span>
        </button>
        </ListBlocks>
      </section>
      <div v-if="!rows.length" class="m-empty">
        <component :is="queryTerm ? Search : page==='groups' && archive ? Archive : MessagesSquare" :size="29"/>
        <p>{{ queryTerm ? '没有匹配的会话' : archive && page==='groups' ? '暂无归档群聊' : '暂无会话' }}</p>
        <button v-if="queryTerm" class="m-text" @click="query=''">清空搜索</button>
        <button v-else-if="emptyAction && (!archive || page!=='groups')" class="m-text" @click="make(emptyAction.kind)"><Plus :size="15"/>{{ emptyAction.title }}</button>
      </div>
    </div>
    <button v-if="(page==='ai' || page==='recent') && state.settings" class="footer m-row" @click="settings('models')">
      <Bot :size="16"/>
      <span v-if="state.standalone===true && activeModel(state.settings.model,'chat')?.provider==='demo'" class="m-grow">设置 → 模型<br>当前为演示，可接入本机 Codex 或 API</span>
      <span v-else class="m-grow m-clip">{{ chatModelLabel(state.settings.model) }}</span>
      <ArrowUpRight :size="14"/>
    </button>
  </aside>
</template>
<style scoped>
.list { width: clamp(270px, 23vw, 312px); flex-shrink: 0; background: #fbfcfc; border-right: 1px solid var(--line); }
.m-header { gap: 4px; padding-right: 15px; }
.menu-root { position: relative; }
.plus { color: var(--accent); background: #e6f2ef; }
.plus:hover { color: var(--accent-hover); background: #d4ece6; }
.menu { position: absolute; right: 0; top: calc(100% + 7px); z-index: 20; background: #fff; box-shadow: var(--shadow); padding: 6px; border: 1px solid var(--line); border-radius: 12px; min-width: 171px; animation: m-in .15s; }
.menu button { text-align: left; padding: 9px 10px; display: flex; gap: 10px; align-items: center; border-radius: 7px; font-size: 13px; }
.menu svg { color: #56706f; }
.menu button:hover { background: var(--soft); }
.filters { padding: 0 15px 12px; gap: 13px; flex-shrink: 0; }
.search { height: 37px; padding: 0 10px; gap: 7px; color: #7e8e95; background: #eef3f3; border-radius: 9px; border: 1px solid transparent; }
.search:focus-within { background: #fff; border-color: #6cada4; }
.search input { width: 0; flex: 1; background: none; color: var(--ink); padding: 0; border: none; outline: none; font-size: 13px; }
.search kbd { font: 11px 'Segoe UI',sans-serif; background: #ffffffaa; border-radius: 5px; border: 1px solid #dce5e5; padding: 1px 5px; }
.search button { width: 22px; height: 22px; }
.pending { background: #ebf5f1; color: #195f54; padding: 12px; border-radius: 9px; text-align: left; font-size: 13px; }
.pending:hover { background: var(--tint); }
.quick { margin-right: auto; }
.rows { padding: 0 9px 12px; }
.section-title { display: flex; align-items: center; gap: 7px; font-size: 12px; color: var(--muted); margin: 14px 10px 5px; }
.section-title span { font-size: 11px; font-weight: 400; }
.item { display: flex; align-items: center; gap: 12px; padding: 13px 11px; width: 100%; border-radius: 10px; margin-bottom: 3px; text-align: left; }
.item:hover { background: #eef4f3; }
.item.active { background: var(--tint); color: #124943; }
.item time { font-size: 11px; color: #75888d; font-variant-numeric: tabular-nums; }
.item .last { margin-top: 3px; font-size: 13px; color: var(--muted); }
.item.active .last, .item.active time { color: #4d766f; }
.draft { color: #bd6444; }
.sub-unread { margin-top: 4px; font-size: 12px; color: var(--accent-hover); font-weight: 500; }
.footer { margin: 0 15px; padding: 13px 5px; font-size: 12px; color: var(--muted); border-top: 1px solid var(--line); text-align: left; }
.footer:hover { color: var(--accent); }
@media (max-width: 1024px) { .list { width: 248px; } }
@media (max-width: 760px) { .list { width: 100%; border-right: none; } }
</style>
