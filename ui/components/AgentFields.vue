<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Copy, PencilLine, SlidersHorizontal } from 'lucide-vue-next'
import type { AgentProfileDraft } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { efforts, providers } from '../features/model-options.ts'
import { chatModelLabel } from '../model-label.ts'
import AgentCapabilities from './AgentCapabilities.vue'

const props = defineProps<{
  disabled?: boolean
  agentId?: string
  openCapabilities?: boolean
  resetCount?: number
  template?: { name: string, instructions?: string }
  name?: string
}>()
const draft = defineModel<AgentProfileDraft>({ required: true })
const { state, notify } = useDesk()
const showingCapabilities = ref(!!props.openCapabilities)
const loadedCapabilities = ref(showingCapabilities.value)
const capabilities = computed({
  get: () => draft.value.capabilities,
  set: value => { draft.value = { ...draft.value, capabilities:value } },
})
function openSettings() {
  loadedCapabilities.value = true
  showingCapabilities.value = true
}
const original = computed(() => props.template?.instructions)
const preview = ref(false)
const field = ref<HTMLTextAreaElement>()
const text = computed({
  get: () => draft.value.instructions ?? '',
  set: instructions => { draft.value = { ...draft.value, instructions } }
})
const projectText = computed({
  get: () => draft.value.projectInstructions ?? '',
  set: projectInstructions => { draft.value = { ...draft.value, projectInstructions } }
})
watch([original,()=>props.resetCount], ([source]) => { preview.value = !!source && !text.value }, { immediate: true })
function edit() {
  if (!text.value && original.value && props.template) {
    const name = props.name?.trim() || props.template.name
    text.value = original.value.replace('你是' + props.template.name, () => '你是' + name)
  }
  preview.value = false
  nextTick(() => field.value?.focus())
}
function restore() {
  const next = { ...draft.value }
  delete next.instructions
  draft.value = next
  preview.value = true
}
async function copy() {
  if (!original.value) return
  try { await navigator.clipboard.writeText(original.value); notify('已复制原模板指令') }
  catch { field.value?.select(); notify('请按 Ctrl+C 复制已选中的原文') }
}
const catalog = computed(() => state.value.modelCatalog)
const profiles = computed(() => catalog.value?.profiles.filter(p => p.provider !== 'demo') ?? [])
const selected = computed(() => profiles.value.find(p => p.id === draft.value.profileId))
const currentModel = computed(() => state.value.settings && chatModelLabel(state.value.settings.model))
function chooseModel(event: Event) {
  const profileId = (event.target as HTMLSelectElement).value
  const next = { ...draft.value }
  delete next.effort
  if (profileId) next.profileId = profileId
  else delete next.profileId
  draft.value = next
}
function chooseEffort(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  const next = { ...draft.value }
  if (value) next.effort = value as AgentProfileDraft['effort']
  else delete next.effort
  draft.value = next
}
</script>

<template>
  <div class="m-tabs sections" role="group" aria-label="智能体设置">
    <button type="button" :aria-pressed="!showingCapabilities" :class="{active:!showingCapabilities}"
      @click="showingCapabilities=false">指令与模型</button>
    <button type="button" :aria-pressed="showingCapabilities" :class="{active:showingCapabilities}" @click="openSettings">
      <SlidersHorizontal :size="14" aria-hidden="true"/>能力设置
    </button>
  </div>
  <AgentCapabilities v-if="loadedCapabilities" v-show="showingCapabilities" v-model="capabilities" :agent-id="agentId" :disabled="disabled"/>
  <div v-show="!showingCapabilities" class="agent-fields">
    <div v-if="preview && original" class="m-label">
      <div class="m-row tools">
        <span class="m-grow">原模板指令 <span class="m-tag">只读</span></span>
        <button type="button" class="m-text" @click="copy"><Copy :size="14"/>复制</button>
        <button type="button" class="m-text" :disabled="disabled" @click="edit">
          <PencilLine :size="14"/>{{ text ? '返回副本' : '编辑副本' }}
        </button>
      </div>
      <textarea ref="field" class="m-input" aria-label="原模板指令" rows="7" readonly :value="original"></textarea>
      <p v-if="text" class="m-muted">正在查看原文，保存时使用你的副本。
        <button type="button" class="m-link" :disabled="disabled" @click="restore">还原模板指令</button>
      </p>
    </div>
    <div v-else class="m-label">
      <div class="m-row tools">
        <span class="m-grow">私聊工作指令</span>
        <button v-if="original" type="button" class="m-text" @click="preview = true">查看原模板</button>
        <span class="m-muted">{{ text.length }} / 8000</span>
      </div>
      <textarea ref="field" class="m-input" aria-label="工作指令" :disabled="disabled" v-model="text"
        :rows="original ? 7 : 4" maxlength="8000"
        placeholder="例如，负责整理周报。先核对数字和来源，再用表格列出进度、风险和下周计划。"></textarea>
      <p v-if="original && !text.trim()" class="m-muted">留空沿用原模板指令。</p>
    </div>
    <p v-if="text.length > 8000" class="m-error" role="alert">工作指令超过 8000 字，请删减后再保存。</p>
    <div class="models">
      <label class="m-label">个人对话模型
        <select aria-label="个人对话模型" class="m-input" :disabled="disabled || !profiles.length && !draft.profileId"
          :value="draft.profileId ?? ''" @change="chooseModel">
          <option value="">跟随日常对话{{ currentModel ? ' · ' + currentModel : '' }}</option>
          <option v-if="draft.profileId && !selected" :value="draft.profileId" disabled>原模型已不可用，请重新选择</option>
          <option v-for="p in profiles" :key="p.id" :value="p.id">{{ p.name }} · {{ providers[p.provider] }}</option>
        </select>
      </label>
      <label v-if="selected" class="m-label">推理强度
        <select aria-label="推理强度" class="m-input" :disabled="disabled" :value="draft.effort ?? ''" @change="chooseEffort">
          <option value="">沿用模型 · {{ efforts[selected.effort] }}</option>
          <option v-for="(label, key) in efforts" :key="key" :value="key">{{ label }}</option>
        </select>
      </label>
    </div>
    <p class="m-muted">上方自定义指令和个人模型仅用于你与它的私聊。<template v-if="!profiles.length">可在「设置 → 模型」中添加模型。</template></p>
    <label class="m-label">
      <span class="m-row tools">
        <span class="m-grow">本人项目岗位指令 <span class="m-muted">选填</span></span>
        <span class="m-muted">{{ projectText.length }} / 8000</span>
      </span>
      <textarea v-model="projectText" class="m-input" aria-label="本人项目岗位指令" :disabled="disabled"
        rows="3" maxlength="8000" placeholder="例如，核对报告中的金额和单位，逐项标明依据并列出差异。"></textarea>
    </label>
    <p v-if="projectText.length > 8000" class="m-error" role="alert">项目岗位指令超过 8000 字，请删减后再保存。</p>
    <p class="m-muted">仅在你是群主且它执行项目任务时发给任务模型。留空沿用默认岗位指令，不使用私聊指令。修改仅对新派任务生效。</p>
    <p class="m-muted">两种自定义指令仅保存在本机，不随名片共享。</p>
  </div>
</template>

<style scoped>
.sections button { display:inline-flex; align-items:center; justify-content:center; gap:5px; }
.agent-fields { display: grid; gap: 12px; min-width: 0; }
.tools { flex-wrap: wrap; gap: 6px; }
.tools > .m-grow { min-width: max-content; }
textarea[readonly] { background: var(--soft); }
.models { display: flex; gap: 12px; flex-wrap: wrap; }
.models label { flex: 2 1 205px; }
.models label + label { flex: 1 1 162px; }
</style>
