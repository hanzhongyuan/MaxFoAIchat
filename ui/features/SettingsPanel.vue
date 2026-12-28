<script setup lang="ts">
import { computed, defineAsyncComponent, h, onMounted, ref, watch, type AsyncComponentLoader, type Component } from 'vue'
import {
  Archive, ArrowLeft, BookOpenText, Bot, Brain, ChevronRight, ClipboardList,
  LockKeyhole, NotebookPen, Puzzle, SlidersHorizontal, UserRound, Wrench,
} from 'lucide-vue-next'
import type { Section } from '../host.ts'
import type { FeatureProps } from './actions.ts'
import AccountPanel from './AccountPanel.vue'
import ModelPanel from './ModelPanel.vue'
import ModelConnection from './ModelConnection.vue'
import Sheet from './Sheet.vue'
import { useAction } from './actions.ts'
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
const BackupsPanel = lazyPanel('backups', () => import('./BackupsPanel.vue'))
const KnowledgePanel = lazyPanel('knowledge', () => import('./KnowledgePanel.vue'))
const CatalogPanel = lazyPanel('catalog', () => import('./CatalogPanel.vue'))

type Tab = Section | 'preferences' | 'backups'
const props = defineProps<FeatureProps & { initialSection?: Tab }>()
const emit = defineEmits<{ close: [] }>()
const tabs = [
  { id: 'account', name: '账号与设备', icon: UserRound },
  { id: 'preferences', name: '通用设置', icon: SlidersHorizontal },
  { id: 'backups', name: '成果备份', icon: Archive },
  { id: 'models', name: '模型与岗位', icon: Bot },
  { id: 'memory', name: '长期记忆', icon: Brain },
  { id: 'knowledge', name: '知识库', icon: BookOpenText },
  { id: 'skills', name: '技能库', icon: Puzzle },
  { id: 'prompts', name: '提示词', icon: NotebookPen },
  { id: 'tools', name: '工具目录', icon: Wrench },
  { id: 'activity', name: '工作记录', icon: ClipboardList },
] as const
const section = ref<Tab>(props.initialSection ?? 'account')
const alternate = ref(false)
const demo = ref(false)
const savedConnection = computed(() => ['api', 'codex'].includes(props.state.settings?.model.provider ?? ''))
const {busy:changing, run, error:demoError} = useAction(props)
watch(section, () => { alternate.value=false; demo.value=false })
async function restoreDemo() {
  const settings = props.state.settings
  if (!demo.value || !settings || props.state.mode!=='embedded') return
  await run('settings.save', {settings:{...settings,model:{
    provider:'demo', endpoint:'http://127.0.0.1:11434/v1', model:'演示助手', roles:settings.model.roles, effort:'default'
  }}}, () => { alternate.value=false; demo.value=false })
}
const navigation = ref<HTMLElement>()
function reveal() {
  navigation.value?.querySelector('button[aria-current]')?.scrollIntoView({inline:'nearest', block:'nearest'})
}
onMounted(reveal)
watch(section, reveal, {flush:'post'})
const pendingMemory = computed(() => !props.state.session?.locked && props.state.memories.some(m => !m.confirmed))
const selected = computed(() => tabs.find(t => t.id === section.value) ?? tabs[0])
const key = computed(() => JSON.stringify([props.state.session?.accountId, props.state.session?.deviceId, section.value]))
watch(() => props.initialSection, value => { section.value = value ?? 'account' })
watch(() => props.state.session?.accountId, () => { section.value = 'account' })
const child = computed(() => ({ state: props.state, command: props.command }))
</script>

<template>
  <section v-if="state.session" class="mf-settings" aria-label="设置">
    <aside class="mf-side">
      <div class="mf-side-title">
        <button class="mf-icon" type="button" aria-label="返回聊天" title="返回聊天" @click="emit('close')"><ArrowLeft :size="18" /></button>
        <strong>设置</strong>
      </div>
      <nav ref="navigation" aria-label="设置分类">
        <template v-for="item in tabs" :key="item.id">
          <hr v-if="item.id === 'models' || item.id === 'prompts'">
          <button type="button" :aria-current="section === item.id ? 'page' : undefined"
                  :aria-description="item.id === 'memory' && pendingMemory ? '有待确认记忆' : undefined" @click="section = item.id">
            <component :is="item.icon" :size="18" />
            {{ item.name }}
            <span v-if="item.id === 'memory' && pendingMemory" class="mf-dot" aria-hidden="true"></span>
            <ChevronRight v-if="section === item.id" class="mf-arrow" :size="14" />
          </button>
        </template>
      </nav>
    </aside>

    <section :key="key" class="mf-body" :aria-label="selected.name">
      <header class="mf-head">
        <h2>{{ selected.name }}</h2>
        <span v-if="!state.online" class="mf-chip amber">离线</span>
      </header>
      <div :key="attempt" class="mf-content">
        <div v-if="state.session.locked && section !== 'account'" class="mf-empty">
          <LockKeyhole :size="31" />
          <h3>这台设备还未解锁</h3>
          <p>先用历史恢复密钥解锁，再查看此账号的资料。</p>
          <button class="mf-btn primary" @click="section = 'account'">前往账号与设备</button>
        </div>
        <AccountPanel v-else-if="section === 'account'" v-bind="child" />
        <BackupsPanel v-else-if="section === 'backups'" v-bind="child" />
        <PreferencesPanel v-else-if="section === 'preferences' && state.settings" v-bind="child" :settings="state.settings" />
        <div v-else-if="section === 'models' && state.settings" class="mf-stack">
          <div v-if="state.mode==='embedded'" class="mf-line">
            <button v-if="savedConnection" type="button" class="mf-link" @click="demo=true">切换回离线演示</button>
            <button v-else type="button" class="mf-link" @click="alternate=!alternate">{{alternate?'返回本机模型与演示设置':'使用 API 或本机 Codex'}}</button>
          </div>
          <ModelConnection v-if="state.mode==='remote' || alternate || savedConnection" :model="state.settings.model" :command="command" />
          <ModelPanel v-else v-bind="child" :settings="state.settings" />
          <Sheet v-if="demo && state.mode==='embedded'" title="恢复离线演示" :busy="changing" :error="demoError" @close="demo=false">
            <p class="mf-note">将移除当前账号在本机保存的模型连接和 API 密钥。需要真实推理的任务会等待重新配置。</p>
            <template #actions>
              <button class="mf-btn" :disabled="changing" @click="demo=false">取消</button>
              <button class="mf-btn primary" :disabled="changing" @click="restoreDemo">确认恢复演示</button>
            </template>
          </Sheet>
        </div>
        <MemoryPanel v-else-if="section === 'memory'" v-bind="child" />
        <KnowledgePanel v-else-if="section === 'knowledge'" v-bind="child" />
        <CatalogPanel v-else-if="section === 'prompts' || section === 'skills' || section === 'tools'" v-bind="child" :kind="section" />
        <ActivityPanel v-else-if="section === 'activity'" v-bind="child" />
        <p v-else class="mf-note">尚未读取本机设置，请检查服务连接后重试。</p>
      </div>
    </section>
  </section>
</template>
