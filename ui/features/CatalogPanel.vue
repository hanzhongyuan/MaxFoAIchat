<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NotebookPen, Pencil, Search, Wrench } from 'lucide-vue-next'
import type { AppState } from '../../src/shared/api.ts'
import { activeModel } from '../model-label.ts'
import SkillsPanel from '../skills/SkillsPanel.vue'
import { useAction, type FeatureProps } from './actions.ts'
import Sheet from './Sheet.vue'
import LocalServices from './LocalServices.vue'
import ToolLab from './ToolLab.vue'
import PublicMcp from './PublicMcp.vue'
import CodexSearch from './CodexSearch.vue'
import OutboundPanel from '../outbound/OutboundPanel.vue'

const props = defineProps<FeatureProps & { kind:'prompts'|'skills'|'tools' }>()
const { busy, error, success, run, notify } = useAction(props)
const sections = {
  prompts: { icon:NotebookPen, intro:'框架指令需先通过试跑。新任务使用新版提示词，已有任务保留原版，可在「任务详情」中单独切换。', placeholder:'查找提示词', empty:'尚未加载可编辑的提示词' },
  tools: { icon:Wrench, intro:'智能体按需查找工具。目录中的工具仍需核对当前任务和操作权限。', placeholder:'查找工具', empty:'暂无可用工具' },
}
const details = computed(() => props.kind === 'skills' ? undefined : sections[props.kind])
const query = ref('')
const matching = (parts: string[]) => parts.join(' ').toLowerCase().includes(query.value.trim().toLowerCase())
const prompts = computed(() => props.state.prompts.filter(p => matching([p.title,p.text])))
const category = ref<'featured'|'registry'|'web'>('featured')
const hasCodex = computed(() => activeModel(props.state.settings?.model, 'chat')?.provider==='codex')
watch(hasCodex, value => { if (!value && category.value==='web') category.value='featured' })
const selected = ref<AppState['prompts'][number]>()
const draft = ref('')
const trial = ref(false)
const output = ref('')
const outdated = computed(() => selected.value?.version !== props.state.prompts.find(p => p.id === selected.value?.id)?.version)
const canTrial = computed(() => props.state.settings?.model.roles.includes('chat') === true)
function edit(item: AppState['prompts'][number]) {
  error.value = ''
  selected.value = { ...item }
  draft.value = item.text
  trial.value = item.id === 'framework'
}
function cancel() {
  error.value = ''
  selected.value = undefined
  draft.value = ''
}
watch(() => props.state.prompts, values => {
  if (selected.value && !values.some(p => p.id === selected.value?.id)) cancel()
})
async function save() {
  const item = selected.value
  if (!item || !props.state.online || !draft.value.trim() || outdated.value || (trial.value && !canTrial.value)) return
  await run('prompt.save', { id:item.id, version:item.version, text:draft.value, trial:trial.value }, result => {
    output.value = result && typeof result === 'object' && 'output' in result && typeof result.output === 'string'
      ? result.output : ''
    cancel()
    notify('提示词已保存，新任务将使用新版')
  })
}
</script>

<template>
  <SkillsPanel v-if="kind === 'skills'" :state="state" :command="command" />
  <div v-else-if="details" class="mf-stack">
    <div v-if="kind==='tools'" role="group" aria-label="工具来源" class="category">
      <button type="button" :aria-pressed="category==='featured'" @click="category='featured'">精选工具</button>
      <button type="button" :aria-pressed="category==='registry'" @click="category='registry'">在线 MCP 目录</button>
      <button v-if="hasCodex" type="button" :aria-pressed="category==='web'" @click="category='web'">Codex 联网查询</button>
    </div>
    <p v-if="kind==='prompts'" class="mf-note">{{ details.intro }}</p>
    <p v-else-if="category==='featured'" class="mf-note">点击即可在本机试用，试用内容不会发给模型。智能体处理任务时按需查找工具。</p>
    <p v-if="kind === 'prompts' && !state.online" class="mf-note">连接协作服务后才能试跑或保存提示词。</p>
    <label v-if="kind==='prompts'||category==='featured'" class="mf-find"><Search :size="16" /><input v-model="query" type="search" :placeholder="details.placeholder" :aria-label="details.placeholder"></label>
    <p v-if="success" class="mf-feedback" role="status">{{ success }}</p>
    <div v-if="output" class="mf-banner">
      <div class="mf-copy"><h4>试跑通过 · 模拟回执</h4><p class="mf-text">{{ output }}</p></div>
      <button class="mf-link" @click="output = ''">收起</button>
    </div>
    <template v-if="kind==='tools'">
      <ToolLab v-if="category==='featured'" :state="state" :command="command" :query="query" />
      <PublicMcp v-else-if="category==='registry'" :state="state" :command="command"/>
      <CodexSearch v-else-if="hasCodex" :state="state" :command="command"/>
      <LocalServices :state="state" :command="command" />
      <OutboundPanel :state="state" :command="command" />
    </template>
    <div v-else-if="!prompts.length" class="mf-empty">
      <component :is="details.icon" :size="32" />
      <h3>{{ query ? '没有匹配的内容' : details.empty }}</h3>
    </div>
    <div v-else-if="kind === 'prompts'" class="mf-box">
      <div v-for="item of prompts" :key="item.id" class="mf-block">
        <div class="mf-line">
          <h4>{{ item.title }} <span class="mf-note">第 {{ item.version }} 版</span></h4>
          <button class="mf-link" :aria-label="'编辑' + item.title" @click="edit(item)"><Pencil :size="14" />编辑</button>
        </div>
        <p class="mf-text">{{ item.text }}</p>
      </div>
    </div>
    <Sheet v-if="selected" :title="'编辑' + selected.title" :busy="busy" :error="error" @close="cancel">
      <label class="mf-field">基于第 {{ selected.version }} 版
        <textarea v-model="draft" rows="8" autofocus :disabled="busy" maxlength="32000"></textarea>
      </label>
      <p v-pre class="mf-note">可用 {{name}} 表示智能体名称，{{role}} 表示岗位。修改文本不会更改工具或文件访问权限。</p>
      <label class="mf-check"><input v-model="trial" type="checkbox" :disabled="busy || selected.id === 'framework'">用模拟回执试跑，通过后才保存</label>
      <p v-if="trial" class="mf-note">{{ canTrial ? '将调用日常对话模型判断草稿状态，不执行真实工具。' : '请先在「设置 → 岗位」启用日常对话模型。' }}</p>
      <p v-if="outdated" class="mf-warning">提示词版本已经更新。请取消，核对新版后再编辑。</p>
      <p v-else-if="!state.online" class="mf-warning">协作服务已断开。请连接后再提交。</p>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="cancel">取消</button>
        <button class="mf-btn primary" :disabled="busy || !state.online || outdated || !draft.trim() || draft === selected.text || (trial && !canTrial)" @click="save">
          {{ busy ? '处理中…' : trial ? '试跑并保存' : '保存新版' }}
        </button>
      </template>
    </Sheet>
  </div>
</template>
<style scoped>
.category { display: flex; gap: 4px; padding: 4px; border-radius: 11px; background: #eff4f4; flex-wrap: wrap; }
.category button { flex: 1 0 auto; font-size: 14px; font-weight: 500; padding: 9px 12px; color: #51676f; border-radius: 8px; }
.category button[aria-pressed=true] { color: var(--accent); background: white; box-shadow: 0 2px 6px #16363110; }
</style>
