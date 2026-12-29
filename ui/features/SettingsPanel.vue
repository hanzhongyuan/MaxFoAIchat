<script setup lang="ts">
import { computed, defineAsyncComponent, h, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch, type AsyncComponentLoader, type Component } from 'vue'
import {
  Archive, ArrowLeft, BookOpenText, Bot, BotMessageSquare, Brain, ChevronRight, ClipboardList, Blocks,
  FolderKanban, LockKeyhole, NotebookPen, Plug, Puzzle, Search, Settings2, SlidersHorizontal, UserRound, UsersRound, Wrench,
} from 'lucide-vue-next'
import { mcpPermissions, type SettingLink, type SettingsTab as Tab } from './setting-directory.ts'
import { projectAutoInstall, type McpDataPermission } from '../mcp-requests.ts'
import SettingsFinder from './SettingsFinder.vue'
import ProjectOptions from './ProjectOptions.vue'
import type { FeatureProps } from './actions.ts'
import AccountPanel from './AccountPanel.vue'
import ModelPanel from './ModelPanel.vue'
import RolePanel from './RolePanel.vue'
import MemoryPanel from './MemoryPanel.vue'
import ActivityPanel from './ActivityPanel.vue'
import './features.css'

const attempt = ref(0)
function lazyPanel<T extends Component>(name: string, loader: AsyncComponentLoader<T>) {
  return defineAsyncComponent<T>({
    async loader() {
      // Vite remembers failed CSS preloads even after Settings closes. Retry only this panel's link.
      const previous = document.querySelector<HTMLLinkElement>(`link[data-failed-panel="${name}"]`)
      if (previous) {
        const style = previous.cloneNode() as HTMLLinkElement
        await new Promise<void>((resolve, reject) => {
          style.onload = () => resolve()
          style.onerror = () => reject(new Error('样式加载失败'))
          previous.replaceWith(style)
        }).finally(() => { style.onload = style.onerror = null })
        delete style.dataset.failedPanel
      }
      try { return await loader() }
      catch (error) {
        if (error instanceof Error) {
          const failed = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))
            .find(style => error.message.endsWith(style.href))
          if (failed) failed.dataset.failedPanel = name
        }
        throw error
      }
    },
    loadingComponent: () => h('p', { class: 'mf-note', role: 'status' }, '正在加载设置…'),
    errorComponent: () => h('div', { class: 'mf-line' }, [
      h('p', { class: 'mf-warning', role: 'alert' }, '未能加载此设置页，请重试。'),
      h('button', { class: 'mf-btn', type: 'button', onClick: () => attempt.value++ }, '重试'),
    ]),
  })
}
const PreferencesPanel = lazyPanel('preferences', () => import('./PreferencesPanel.vue'))
const AgentsPanel = lazyPanel('agents', () => import('./AgentsPanel.vue'))
const BackupsPanel = lazyPanel('backups', () => import('./BackupsPanel.vue'))
const KnowledgePanel = lazyPanel('knowledge', () => import('./KnowledgePanel.vue'))
const CatalogPanel = lazyPanel('catalog', () => import('./CatalogPanel.vue'))
const McpManagement = lazyPanel('mcp', () => import('./McpManagement.vue'))
const PartsPanel = lazyPanel('harness', () => import('../harness/PartsPanel.vue'))

const CustomizationPanel = lazyPanel('customization', () => import('./CustomizationPanel.vue'))
const props = defineProps<FeatureProps & { initialSection?: Tab, initialPermission?: McpDataPermission }>()
const emit = defineEmits<{ close: [], project: [id:string] }>()
const allTabs = [
  { id: 'account', name: '账号与设备', icon: UserRound },
  { id: 'preferences', name: '通用设置', icon: SlidersHorizontal },
  { id: 'customization', name: '个性化', icon: Settings2 },
  { id: 'backups', name: '成果备份', icon: Archive },
  { id: 'models', name: '模型', icon: Bot },
  { id: 'roles', name: '岗位', icon: UsersRound },
  { id: 'agents', name: '智能体', icon: BotMessageSquare },
  { id: 'projects', name: '项目配置', icon: FolderKanban },
  { id: 'memory', name: '长期记忆', icon: Brain },
  { id: 'knowledge', name: '知识库', icon: BookOpenText },
  { id: 'skills', name: '技能库', icon: Puzzle },
  { id: 'prompts', name: '提示词', icon: NotebookPen },
  { id: 'tools', name: '工具目录', icon: Wrench },
  { id: 'mcp', name: 'MCP 管理', icon: Plug },
  { id: 'harness', name: 'Harness 部件', icon: Blocks },
  { id: 'activity', name: '工作记录', icon: ClipboardList },
] as const
const standalone = computed(() => props.state.standalone === true)
const tabs = computed(() => standalone.value ? allTabs.filter(tab => tab.id !== 'account') : allTabs)
const section = ref<Tab>(props.initialSection ?? 'account')
provide('openMcp', () => { section.value = 'mcp' })
const navigation = ref<HTMLElement>()
const content = ref<HTMLElement>()
const search = ref(false)
const jump = shallowRef<SettingLink>()
let observer: MutationObserver | undefined
let timeout: number | undefined
function stopLocating() {
  window.clearTimeout(timeout)
  observer?.disconnect()
  observer = undefined
}
function pick(tab: Tab) {
  stopLocating()
  jump.value = undefined
  section.value = standalone.value && tab === 'account' ? 'preferences' : tab
}
function choose(target: SettingLink) {
  stopLocating()
  search.value = false
  section.value = target.tab
  jump.value = target
  const selector = target.selector
  void nextTick(() => {
    const node = content.value
    if (jump.value !== target || !node || !selector || props.state.session?.locked) return
    function focus() {
      const item = node?.querySelector<HTMLElement>(selector!)
      if (!item || jump.value !== target) return false
      const details = item.closest('details')
      if (details) details.open = true
      if (item.matches(':disabled')) {
        item.scrollIntoView({block:'center'})
        return false
      }
      if (item.tabIndex < 0) item.tabIndex = -1
      item.focus({preventScroll:true})
      item.scrollIntoView({block:'center'})
      stopLocating()
      return true
    }
    if (focus()) return
    // A lazy module or a desktop status read can finish after the dialog closes.
    // Leave focus alone if the user has already moved to another control.
    const origin = document.activeElement
    observer = new MutationObserver(() => {
      if (document.activeElement !== origin && document.activeElement !== document.body) stopLocating()
      else focus()
    })
    observer.observe(node,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled']})
    timeout = window.setTimeout(stopLocating, 5000)
  })
}
onBeforeUnmount(stopLocating)
function reveal() {
  navigation.value?.querySelector('button[aria-current]')?.scrollIntoView({inline:'nearest', block:'nearest'})
}
onMounted(reveal)
watch(section, reveal, {flush:'post'})
const pendingMemory = computed(() => !props.state.session?.locked && props.state.memories.some(m => !m.confirmed))
const pendingAgents = computed(() => !props.state.session?.locked && !!props.state.agentTemplateUpdates?.length)
function notice(tab: Tab) {
  if (tab === 'memory' && pendingMemory.value) return '有待确认记忆'
  if (tab === 'agents' && pendingAgents.value) return '有可用的模板更新'
  if (tab === 'mcp' && !props.state.session?.locked && props.state.mcpRequests?.some(r =>
    r.status === 'pending' && !projectAutoInstall(props.state.conversations?.find(room=>room.id===r.conversationId)))) return '有工具申请待确认'
}
const selected = computed(() => tabs.value.find(t => t.id === section.value) ?? tabs.value[0])
const key = computed(() => JSON.stringify([props.state.session?.accountId, props.state.session?.deviceId, section.value]))
watch([() => props.initialSection, () => props.initialPermission, standalone], ([value,permission]) => {
  if (value === 'mcp' && permission) choose({...mcpPermissions,selector:'[data-mcp-permission="' + permission + '"]'})
  else pick(value ?? 'account')
}, {immediate:true})
watch(() => props.state.session?.accountId, () => { search.value=false; pick('account') })
const child = computed(() => ({ state: props.state, command: props.command }))
</script>

<template>
  <section v-if="state.session" class="mf-settings" aria-label="设置">
    <aside class="mf-side">
      <div class="mf-side-title">
        <button class="mf-icon" type="button" aria-label="返回聊天" title="返回聊天" @click="emit('close')"><ArrowLeft :size="18" /></button>
        <strong>设置</strong>
        <button type="button" class="mf-search-launch" title="搜索设置" aria-label="搜索设置" aria-haspopup="dialog" @click="search=true">
          <Search :size="16"/><span>搜索设置</span>
        </button>
      </div>
      <nav ref="navigation" aria-label="设置分类">
        <template v-for="item in tabs" :key="item.id">
          <hr v-if="item.id === 'models' || item.id === 'prompts'">
          <button type="button" :aria-current="section === item.id ? 'page' : undefined"
                  :aria-description="notice(item.id)" :title="notice(item.id)" @click="pick(item.id)">
            <component :is="item.icon" :size="18" />
            {{ item.name }}
            <span v-if="notice(item.id)" class="mf-dot" aria-hidden="true"></span>
            <ChevronRight v-if="section === item.id" class="mf-arrow" :size="14" />
          </button>
        </template>
      </nav>
    </aside>

    <section :key="key" class="mf-body" :aria-label="selected.name">
      <header class="mf-head">
        <h2>{{ selected.name }}</h2>
        <span v-if="!standalone && !state.online" class="mf-chip amber">离线</span>
      </header>
      <div ref="content" :key="attempt" class="mf-content">
        <div v-if="standalone && state.session.locked" class="mf-empty">暂时无法打开本机设置</div>
        <div v-else-if="state.session.locked && section !== 'account'" class="mf-empty">
          <LockKeyhole :size="31" />
          <h3>这台设备还未解锁</h3>
          <p>先用历史恢复密钥解锁，再查看此账号的资料。</p>
          <button class="mf-btn primary" @click="section = 'account'">前往账号与设备</button>
        </div>
        <CustomizationPanel v-else-if="section === 'customization' && state.settings" v-bind="child" :settings="state.settings" :jump="jump" />
        <ProjectOptions v-else-if="section === 'projects'" :state="state" @select="emit('project',$event)"/>
        <AccountPanel v-else-if="!standalone && section === 'account'" v-bind="child" />
        <BackupsPanel v-else-if="section === 'backups'" v-bind="child" />
        <PreferencesPanel v-else-if="section === 'preferences' && state.settings" v-bind="child" :settings="state.settings" />
        <template v-else-if="section === 'models' || section === 'roles'">
          <p v-if="!state.modelCatalog" class="mf-note" role="status">尚未读取本机模型列表，请检查服务连接后重试。</p>
          <ModelPanel v-else-if="section === 'models'" v-bind="child" :catalog="state.modelCatalog" @roles="section='roles'"/>
          <RolePanel v-else v-bind="child" :catalog="state.modelCatalog" @models="section='models'"/>
        </template>
        <AgentsPanel v-else-if="section === 'agents'" v-bind="child" />
        <MemoryPanel v-else-if="section === 'memory'" v-bind="child" />
        <KnowledgePanel v-else-if="section === 'knowledge'" v-bind="child" />
        <CatalogPanel v-else-if="section === 'prompts' || section === 'skills' || section === 'tools'" v-bind="child" :kind="section" />
        <McpManagement v-else-if="section === 'mcp'" v-bind="child" :jump="jump" />
        <PartsPanel v-else-if="section === 'harness'" v-bind="child" :jump="jump" />
        <ActivityPanel v-else-if="section === 'activity'" v-bind="child" />
        <p v-else class="mf-note">尚未读取本机设置，请检查服务连接后重试。</p>
      </div>
    </section>
    <SettingsFinder v-if="search" :tabs="tabs" :standalone="standalone" @close="search=false" @choose="choose"/>
  </section>
</template>

<style scoped>
.mf-search-launch { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 33px; padding: 0 12px; font-size: 13px; margin-left: auto; color: var(--muted); background: #edf3f3; border-radius: 8px; }
.mf-search-launch:hover { color: var(--accent-hover); background: var(--tint); }
.mf-content :deep([tabindex="-1"]:focus) { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 5px; }
@media (max-width:1040px) {
  .mf-search-launch { width: 33px; padding: 0; }
  .mf-search-launch span { display:none; }
}
@media (max-width:760px) {
  .mf-side-title { flex-direction: column; gap: 5px; }
}
</style>
