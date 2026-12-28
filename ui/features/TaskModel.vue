<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { TaskView } from '../../src/shared/api.ts'
import { type FeatureProps, snapshot } from './actions.ts'

const props = defineProps<FeatureProps & {
  task:TaskView
  conversationId:string
}>()
const emit = defineEmits<{ close: [], busy:[value:boolean] }>()
const settings = computed(() => props.state.settings?.model)
const defaults = computed(() => settings.value?.overrides?.chat ?? settings.value)
const required = computed(() => !!props.task.modelSelectionRequired)
const individual = computed(() => required.value ? undefined : props.task.modelOverride)
const revision = computed(() => snapshot([props.conversationId, props.task.id, props.task.assigneeId,
  props.task.title, props.task.status, props.task.pauseId, required.value, individual.value, settings.value]))
const baseline = revision.value
// A transferred task with no verifiable binding needs two fresh choices, even on a configured device.
const model = ref(required.value ? '' : individual.value?.model ?? defaults.value?.model ?? '')
const effort = ref(required.value ? '' : individual.value?.effort ?? defaults.value?.effort ?? 'default')
const levels = { default:'使用服务默认值，不指定强度', low:'低', medium:'中', high:'高' }
const clear = ref(false)
const confirmed = ref(false)
const busy = ref(false)
const error = ref('')
watch(revision, () => { confirmed.value = false })
const endpoint = computed(() => {
  const address = settings.value?.endpoint
  if (!address || !URL.canParse(address)) return
  const url = new URL(address)
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash || !/^\/[\w./-]*$/.test(url.pathname)) return
  return address
})
const problem = computed(() => {
  if (baseline !== revision.value) return '模型配置已更新，请关闭后重新核对。'
  if (props.task.status === 'running') return '任务正在运行，请先暂停再更换模型。'
  if (['accepted','delivered','cancelled'].includes(props.task.status)) return '这项任务已经结束。'
  if (settings.value?.provider !== 'local') return '请先在「设置 → 模型与岗位」启用本机模型。'
  if (!settings.value.roles.includes('chat')) return '请先在「模型与岗位」启用日常对话模型。'
  if (!endpoint.value) return '请先在「模型与岗位」核对本机服务地址，移除地址中的凭据和参数。'
  if (!props.state.online) return '连接协作服务后才能修改任务配置。'
  return ''
})
const ready = computed(() => clear.value ? !!individual.value : !!model.value.trim() && Object.hasOwn(levels, effort.value))
const invalid = computed(() => !!problem.value || busy.value || !confirmed.value || !ready.value)
let disposed = false
onBeforeUnmount(() => { disposed = true })
async function save() {
  if (invalid.value) return
  busy.value = true
  error.value = ''
  emit('busy', true)
  const input = { conversationId:props.conversationId, taskId:props.task.id, confirmed:true,
    ...(clear.value ? {clear:true} : {model:model.value.trim(), effort:effort.value}) }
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
    <p v-if="required" class="m-tip">本机无法核实原模型或服务，不会自动使用岗位默认模型。请核对服务地址，手动选择模型和推理强度。</p>
    <p class="m-wrap">仅修改「{{ task.title }}」。其他任务和岗位默认配置保持不变，保存后不会自动恢复执行。</p>
    <p v-if="problem" class="m-tip" role="alert">{{ problem }}</p>
    <template v-else>
      <p class="m-muted m-wrap">使用当前本机服务 {{ endpoint }}</p>
      <label v-if="individual" class="m-check">
        <input v-model="clear" type="checkbox" :disabled="busy" @change="confirmed=false">
        取消单独设置，恢复岗位默认模型
      </label>
      <p v-if="clear" class="m-tip m-wrap">下次使用 {{ defaults?.model }} · {{ levels[defaults?.effort ?? 'default'] }}</p>
      <template v-else>
        <label class="m-label">任务模型
          <input v-model="model" class="m-input" aria-label="任务模型" type="text" maxlength="256" autocomplete="off"
                 spellcheck="false" required :disabled="busy" @input="confirmed=false">
        </label>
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
