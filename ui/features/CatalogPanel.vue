<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { History, NotebookPen, Pencil, Search, Wrench } from 'lucide-vue-next'
import type { AppState, PromptHistory } from '../../src/shared/api.ts'
import { activeModel } from '../model-label.ts'
import SkillsPanel from '../skills/SkillsPanel.vue'
import { personalAccess, useAction, type FeatureProps } from './actions.ts'
import Sheet from './Sheet.vue'
import LocalServices from './LocalServices.vue'
import ToolLab from './ToolLab.vue'
import PublicMcp from './PublicMcp.vue'
import CodexSearch from './CodexSearch.vue'
import OutboundPanel from '../outbound/OutboundPanel.vue'

const props = defineProps<FeatureProps & { kind:'prompts'|'skills'|'tools' }>()
const { busy, error, success, run, notify } = useAction(props)
const sections = {
  prompts: { icon:NotebookPen, intro:'框架指令需先通过试跑。新任务采用新版，已有任务保留原版，可在「任务详情」中单独切换。专项提炼只用于记忆分析和知识精读，已开始提炼的材料沿用原版。', placeholder:'查找提示词', empty:'尚未加载可编辑的提示词' },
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
const history = ref<PromptHistory>()
const version = ref(0)
const previous = computed(() => history.value?.versions.find(v => v.version === version.value))
const usable = computed(() => !props.state.session?.locked && personalAccess(props.state))
const draft = ref('')
const trial = ref(false)
const output = ref('')
const outdated = computed(() => selected.value?.version !== props.state.prompts.find(p => p.id === selected.value?.id)?.version)
const trialModel = computed(() => activeModel(props.state.settings?.model, 'chat'))
const changed = computed(() => history.value ? !!previous.value && !previous.value.restricted && version.value !== history.value.activeVersion
  : !!draft.value.trim() && draft.value !== selected.value?.text)
const blocked = computed(() => busy.value || !usable.value || outdated.value || !changed.value || (trial.value && !trialModel.value))
function edit(item: AppState['prompts'][number]) {
  error.value = ''
  history.value = undefined
  selected.value = { ...item }
  draft.value = item.text
  trial.value = item.id === 'framework'
}
async function browse(item: AppState['prompts'][number]) {
  if (!usable.value) return
  await run('prompt.history', { id:item.id }, result => {
    const data = result as PromptHistory
    if (!usable.value || data?.id !== item.id || data.activeVersion !== item.version || !data.versions?.some(v => v.version === data.activeVersion)) {
      throw new Error('未能核对本机提示词历史，请重新打开。')
    }
    edit(item)
    history.value = data
    version.value = data.activeVersion
  })
}
function cancel() {
  error.value = ''
  selected.value = undefined
  history.value = undefined
  draft.value = ''
}
watch(() => props.state.prompts, values => {
  if (selected.value && !values.some(p => p.id === selected.value?.id)) cancel()
})
async function save() {
  const item = selected.value
  if (!item || blocked.value) return
  const changes = history.value ? { restoreVersion:version.value } : { text:draft.value }
  await run('prompt.save', { id:item.id, version:item.version, ...changes, trial:trial.value }, result => {
    output.value = result && typeof result === 'object' && 'output' in result && typeof result.output === 'string'
      ? result.output : ''
    cancel()
    notify(item.id === 'special' ? '提示词已保存，新提炼的材料将使用新版' : '提示词已保存，新任务将使用新版')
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
    <p v-if="kind === 'prompts' && !state.online" class="mf-note">{{ usable ? '当前离线，可查看和编辑本机提示词。试跑仍需已授权的模型可用。' : '本机离线授权不可用，重新连接协作服务后可查看历史和编辑。' }}</p>
    <p v-if="error && !selected" class="mf-warning" role="alert">{{ error }}</p>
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
          <div class="mf-controls">
            <button class="mf-link" :disabled="!usable || busy" :aria-label="item.title + '历史版本'" @click="browse(item)"><History :size="14" />历史版本</button>
            <button class="mf-link" :disabled="!usable || busy" :aria-label="'编辑' + item.title" @click="edit(item)"><Pencil :size="14" />编辑</button>
          </div>
        </div>
        <p v-if="item.restricted" class="mf-warning">旧版可能包含敏感内容或不支持的变量，正文已隐藏。请重新编辑或恢复其他版本。</p>
        <p v-else class="mf-text">{{ item.text }}</p>
      </div>
    </div>
    <Sheet v-if="selected" :title="history ? selected.title + '历史版本' : '编辑' + selected.title" :busy="busy" :error="error" @close="cancel">
      <template v-if="history">
        <label class="mf-field">已启用的版本
          <select v-model="version" :disabled="busy" aria-label="选择提示词版本">
            <option v-for="v in history.versions" :key="v.version" :value="v.version">
              第 {{ v.version }} 版{{ v.version===history.activeVersion ? ' · 当前使用' : '' }}{{ v.restoredFrom ? ' · 恢复自第 ' + v.restoredFrom + ' 版' : '' }}
            </option>
          </select>
        </label>
        <p v-if="previous?.restricted" class="mf-warning">该版本可能包含敏感内容或不支持的变量，正文已隐藏，不能恢复。请选择其他版本。</p>
        <template v-else>
          <textarea :value="previous?.text" readonly rows="7" aria-label="版本正文"></textarea>
          <p class="mf-note">{{ changed ? '恢复后将另存为新版，原有版本和在途工作保留。' : history.versions.length===1 ? '目前只有这一版。' : '选择较早的版本后可以恢复。' }}</p>
        </template>
      </template>
      <label v-else class="mf-field">基于第 {{ selected.version }} 版
        <textarea v-model="draft" rows="8" autofocus :disabled="busy" maxlength="32000"></textarea>
      </label>
      <p v-if="selected.id==='special'" class="mf-note">只填写提炼规则。<span v-pre>{{name}} 和 {{role}}</span> 都会替换为「记忆分析」或「知识精读」。请勿填写私聊内容、凭据或密钥。</p>
      <p v-else class="mf-note"><span v-pre>可用 {{name}} 表示智能体名称，{{role}} 表示岗位。</span>修改文本不会更改工具或文件访问权限。</p>
      <label class="mf-check"><input v-model="trial" type="checkbox" :disabled="busy || selected.id === 'framework'">用模拟回执试跑，通过后才保存</label>
      <p v-if="trial" class="mf-note">{{ !trialModel ? '请先在「设置 → 岗位」启用日常对话模型。' : trialModel.provider==='demo' ? '当前选择了离线演示，试跑仅使用演示模型。' : '将提示词和模拟回执交给当前日常对话模型核对，不执行真实工具。' }}</p>
      <p v-if="outdated" class="mf-warning">提示词版本已经更新。请取消，核对新版后再编辑。</p>
      <p v-else-if="!usable" class="mf-warning">请在已登录的可信设备上操作。</p>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="cancel">{{ history ? '关闭' : '取消' }}</button>
        <button class="mf-btn primary" :disabled="blocked" @click="save">
          {{ busy ? '处理中…' : history ? trial ? '试跑并恢复为新版' : '恢复为新版' : trial ? '试跑并保存' : '保存新版' }}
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
