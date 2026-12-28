<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { TaskView } from '../../src/shared/api.ts'
import { modelName } from '../model-label.ts'
import { type FeatureProps, snapshot } from './actions.ts'
import { providers } from './model-options.ts'

const props = defineProps<FeatureProps & {
  task:TaskView
  conversationId:string
}>()
const emit = defineEmits<{ close: [], busy:[value:boolean] }>()
const settings = computed(() => props.state.settings?.model)
const catalog = computed(() => props.state.modelCatalog)
const profiles = computed(() => catalog.value?.profiles.filter(p => p.provider !== 'demo') ?? [])
const defaults = computed(() => settings.value?.overrides?.chat ?? settings.value)
const required = computed(() => !!props.task.modelSelectionRequired)
const individual = computed(() => required.value ? undefined : props.task.modelOverride)
const revision = computed(() => snapshot([props.conversationId, props.task.id, props.task.assigneeId,
  props.task.title, props.task.status, props.task.pauseId, required.value, individual.value, settings.value,
  props.state.session?.accountId, props.state.session?.deviceId, props.state.session?.locked, props.state.online,
  catalog.value?.revision]))
const baseline = revision.value
// A transferred task with no verifiable binding needs two fresh choices, even on a configured device.
const model = ref(required.value ? '' : individual.value?.model ?? defaults.value?.model ?? '')
const effort = ref(required.value ? '' : individual.value?.effort ?? defaults.value?.effort ?? 'default')
const profileId = ref(individual.value?.profileId ?? '')
const profile = computed(() => profiles.value.find(item => item.id === profileId.value))
let manual = profileId.value
  ? {model:defaults.value?.model ?? '', effort:defaults.value?.effort ?? 'default'}
  : {model:model.value, effort:effort.value}
const levels = { default:'使用服务默认值，不指定强度', low:'低', medium:'中', high:'高' }
const clear = ref(false)
const connection = computed(() => clear.value || !profileId.value ? settings.value : profile.value)
const codex = computed(() => connection.value?.provider === 'codex')
const confirmed = ref(false)
const busy = ref(false)
const error = ref('')
watch(revision, () => { confirmed.value = false })
function selectProfile(event: Event) {
  if (!profileId.value) manual = {model:model.value, effort:effort.value}
  confirmed.value = false
  error.value = ''
  profileId.value = (event.target as HTMLSelectElement).value
  model.value = profile.value?.model ?? manual.model
  effort.value = profile.value ? required.value ? '' : profile.value.effort : manual.effort
}
const service = computed(() => {
  const address = connection.value?.endpoint
  if (codex.value) return address === 'http://127.0.0.1:0/codex/v1'
    ? '通过本机 Codex 处理，计入当前登录的 Codex 账号用量。' : undefined
  if (!address || !URL.canParse(address) || /[\s\\?#@]/.test(address)) return
  const url = new URL(address)
  if (url.username || url.password || url.port === '0' || !/^\/[\w./-]*$/.test(url.pathname)) return
  if (connection.value?.provider === 'api') {
    if (!/^https:\/\//i.test(address) || url.protocol !== 'https:' || /\/chat\/completions\/*$/i.test(url.pathname)) return
    return '本任务的材料将发送至 API 服务 ' + address + '，调用费用计入该连接绑定的账号。'
  }
  if (connection.value?.provider === 'local' && ['http:', 'https:'].includes(url.protocol)
    && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return '使用当前本机服务 ' + address
})
const problem = computed(() => {
  if (baseline !== revision.value) return '模型配置已更新，请关闭后重新核对。'
  if (props.task.status === 'running') return '任务正在运行，请先暂停再更换模型。'
  if (['accepted','delivered','cancelled'].includes(props.task.status)) return '这项任务已经结束。'
  if (!settings.value || settings.value.provider === 'demo') return '请先在「设置 → 模型」添加模型，再到「岗位」分配日常对话。'
  if (!settings.value.roles.includes('chat')) return '请先在「设置 → 岗位」启用日常对话模型。'
  if (!props.state.online) return '连接协作服务后才能修改任务配置。'
  return ''
})
const validName = computed(() => codex.value ? /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(model.value.trim()) : !!model.value.trim())
const ready = computed(() => !!service.value && (clear.value ? !!individual.value :
  validName.value && Object.hasOwn(levels, effort.value) && (!profileId.value || profile.value?.model === model.value && !!catalog.value?.revision)))
const invalid = computed(() => !!problem.value || busy.value || !confirmed.value || !ready.value)
let disposed = false
onBeforeUnmount(() => { disposed = true })
async function save() {
  if (invalid.value) return
  busy.value = true
  error.value = ''
  emit('busy', true)
  const input = { conversationId:props.conversationId, taskId:props.task.id, confirmed:true,
    ...(catalog.value && {catalogRevision:catalog.value.revision}),
    ...(clear.value ? {clear:true} : {model:model.value.trim(), effort:effort.value,
      ...(profileId.value && {profileId:profileId.value})}) }
  try {
    await props.command('task.model', input)
  } catch (e) {
    if (!disposed) error.value = e instanceof Error ? e.message : '未能更新当前任务，请重试。'
    return
  } finally {
    busy.value = false
    if (!disposed) emit('busy', false)
  }
  if (!disposed) emit('close')
}
</script>

<template>
  <form class="m-form" @submit.prevent="save">
    <p v-if="required" class="m-tip">本机无法核实原模型或服务，不会自动使用岗位默认模型。请核对当前服务，手动选择模型和推理强度。</p>
    <p class="m-wrap">仅修改「{{ task.title }}」。其他任务和岗位默认配置保持不变，保存后不会自动恢复执行。</p>
    <p v-if="problem" class="m-tip" role="alert">{{ problem }}</p>
    <template v-else>
      <label v-if="individual" class="m-check">
        <input v-model="clear" type="checkbox" :disabled="busy" @change="confirmed=false">
        取消单独设置，恢复岗位默认模型
      </label>
      <label v-if="!clear && profiles.length" class="m-label">已保存模型
        <select class="m-input" aria-label="已保存模型" :value="profileId" :disabled="busy" @change="selectProfile">
          <option value="">手动输入（日常对话连接）</option>
          <option v-for="item in profiles" :key="item.id" :value="item.id">{{ item.name }} · {{ providers[item.provider] }}</option>
        </select>
      </label>
      <p v-if="service" class="m-muted m-wrap" aria-live="polite">{{ service }}</p>
      <p v-else class="m-tip" role="alert">{{ codex ? '请先在「设置 → 模型」重新连接本机 Codex。'
        : '请先在「设置 → 模型」核对服务地址，移除地址中的凭据和参数。' }}</p>
      <p v-if="clear" class="m-tip m-wrap">下次使用 {{ modelName(settings?.provider,defaults?.model ?? '') }} · {{ levels[defaults?.effort ?? 'default'] }}</p>
      <template v-else>
        <label class="m-label">任务模型
          <input v-model="model" class="m-input" aria-label="任务模型" type="text" :maxlength="codex ? 128 : 256" autocomplete="off"
                 spellcheck="false" required :readonly="!!profileId" :disabled="busy" @input="confirmed=false">
        </label>
        <p v-if="codex && !profileId" class="m-muted">
          <button type="button" class="m-text" :disabled="busy" @click="model='codex-default'; confirmed=false">使用 Codex 默认模型</button>
          <span v-if="model.trim() && !validName" role="alert">模型名应以字母或数字开头，可包含点、短横线和下划线。</span>
        </p>
        <label class="m-label">推理强度
          <select v-model="effort" class="m-input" aria-label="任务推理强度" required :disabled="busy" @change="confirmed=false">
            <option v-if="required" disabled value="">请选择推理强度</option>
            <option v-for="(label,value) in levels" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <p class="m-muted">若模型无法调节推理强度，请明确选择使用服务默认值。不支持指定强度时，任务需等待重新选择。</p>
      </template>
      <label class="m-check">
        <input v-model="confirmed" type="checkbox" :disabled="busy || !ready">
        {{ required ? '本人已核对服务、模型和推理强度，确认绑定并同意处理本任务的材料' : '已核对模型与推理强度，同意用它处理本任务的材料' }}
      </label>
    </template>
    <p v-if="error" class="m-error" role="alert">{{ error }}</p>
    <div class="m-end">
      <button type="button" class="m-btn" :disabled="busy" @click="emit('close')">取消</button>
      <button class="m-primary" :disabled="invalid">{{ busy ? '保存中…' : '仅修改当前任务' }}</button>
    </div>
  </form>
</template>
