<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { NotebookPen } from 'lucide-vue-next'
import type { TaskPromptView, TaskView } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'

const props = defineProps<{conversationId:string,task:TaskView,heading:string}>()
const { state, command } = useDesk()
const open = ref(false)
const busy = ref(false)
const error = ref('')
const success = ref('')
const prompts = shallowRef<TaskPromptView[]>([])
const selected = shallowRef<TaskPromptView>()
const localVersion = ref(0)
const restricted = computed(() => {
  const item = selected.value
  return item?.versions.find(v=>v.version===(item.handoff?localVersion.value:item.activeVersion))?.restricted
})
const op = operationId()
const stale = computed(() => prompts.value.some(p =>
  state.value.prompts.find(item => item.id === p.id)?.version !== p.activeVersion))
const scope = computed(() => ({conversationId:props.conversationId,taskId:props.task.id}))
let generation = 0
function close() {
  generation++
  open.value = busy.value = false
  prompts.value = []
  selected.value = undefined
  error.value = success.value = ''
  op.clear()
}
// A late response must not restore another assignment's text or confirmation.
watch([() => props.conversationId, () => props.task.id, () => props.task.assigneeId,
  () => props.heading, () => state.value.session?.deviceId], close)
onBeforeUnmount(close)
function read(result:unknown):TaskPromptView[] {
  if (!Array.isArray(result) || !result.length || !result.every(p =>
    typeof p?.id === 'string' && typeof p.title === 'string' && Array.isArray(p.versions)
    && (p.handoff ? p.version===0 && Number.isSafeInteger(p.handoff.sourceVersion) && p.handoff.sourceVersion>0
      && typeof p.handoff.confirmation==='string' && !!p.handoff.confirmation : p.versions.some(
        (v:TaskPromptView['versions'][number])=>v?.version===p.version))
    && p.versions.every((v:TaskPromptView['versions'][number])=>
      Number.isSafeInteger(v?.version) && v.version>0 && typeof v.text==='string')
    && p.versions.some((v:TaskPromptView['versions'][number])=>v.version===p.activeVersion))) {
    throw new Error('无法核对本任务的提示词版本，请重新读取。')
  }
  return result
}
async function load() {
  if (busy.value) return
  const request = ++generation
  open.value = busy.value = true
  selected.value = undefined
  prompts.value = []
  error.value = success.value = ''
  try {
    const result = await command('task.prompt.list',scope.value)
    if (request === generation) prompts.value = read(result)
  } catch (e) {
    if (request === generation) error.value = errorText(e)
  } finally {
    if (request === generation) busy.value = false
  }
}
async function save() {
  const item = selected.value
  if (!item || busy.value || stale.value || restricted.value || item.version === item.activeVersion) return
  const request = ++generation
  const input = {...scope.value,id:item.id,version:item.handoff?localVersion.value:item.activeVersion,expectedVersion:item.version,
    ...(item.handoff&&{confirmation:item.handoff.confirmation}),
    expectedActiveVersion:item.activeVersion,expectedAssigneeId:props.task.assigneeId,confirmed:true}
  busy.value = true
  try {
    const result = await command('task.prompt.switch',{...input,requestId:op.for(input)})
    if (request !== generation) return
    const rows = read(result)
    if (rows.find(p => p.id === item.id)?.version !== input.version) {
      throw new Error('尚未核实切换结果，请重新读取本任务的提示词。')
    }
    op.clear()
    prompts.value = rows
    success.value = item.title+'已切换到第 '+input.version+' 版，下次拼接提示词时生效。'
  } catch (e) {
    if (request !== generation) return
    prompts.value = []
    error.value = errorText(e)
  } finally {
    if (request === generation) {
      busy.value = false
      selected.value = undefined
    }
  }
}
</script>

<template>
  <button type="button" class="m-text" aria-haspopup="dialog" @click="load"><NotebookPen :size="15"/>本任务提示词</button>
  <Sheet v-if="open" :title="selected?'切换'+selected.title:'本任务提示词'" :width="500"
    :busy="busy && !!selected" @close="close">
    <div class="m-form">
      <strong class="m-wrap">{{ heading }}</strong>
      <p v-if="error" role="alert" class="m-error">{{ error }}</p>
      <p v-else-if="stale" role="alert" class="m-tip">默认版本已变化，请重新读取后再核对。</p>
      <template v-else-if="selected">
        <template v-if="selected.handoff">
          <p class="m-tip">接管时未找到与原设备第 {{ selected.handoff.sourceVersion }} 版内容相同的已启用版本。请核对并选择本机版本，已有成果不受影响。</p>
          <label class="m-label">本任务后续使用
            <select v-model.number="localVersion" class="m-input" :disabled="busy">
              <option v-for="v in selected.versions" :key="v.version" :value="v.version" :disabled="v.restricted">
                本机第 {{ v.version }} 版{{ v.version===selected.activeVersion?'（当前默认）':'' }}{{ v.restricted?'（受限）':'' }}
              </option>
            </select>
          </label>
          <p class="m-wrap m-scroll preview" tabindex="0">{{ selected.versions.find(v=>v.version===localVersion)?.text }}</p>
        </template>
        <template v-else>
          <p class="m-tip">仅更换本任务的「{{ selected.title }}」，下次拼接提示词时生效。已发出的请求、已有成果和其他任务不受影响。</p>
          <section v-for="n in [selected.version,selected.activeVersion]" :key="n">
            <h4>{{ n===selected.version?'本任务使用':'切换到当前默认' }} · 第 {{ n }} 版</h4>
            <p class="m-wrap m-scroll preview" tabindex="0">{{ selected.versions.find(v => v.version===n)?.text || '该版本含受限内容，正文已隐藏。' }}</p>
          </section>
        </template>
        <p v-if="restricted" class="m-tip">这个版本无法启用。请另选版本，或在「设置 → 提示词」中修改后重新读取。</p>
      </template>
      <p v-else-if="busy" role="status" class="m-muted">正在读取提示词…</p>
      <template v-else>
        <p v-if="success" role="status" class="success">{{ success }}</p>
        <p v-if="prompts.some(p=>p.handoff)" class="m-tip">接管后有提示词待确认。请逐项选择本机版本，确认前不会生成新稿。</p>
        <p v-else-if="!success" class="m-muted">新任务使用当前默认版。已有任务保留原版，可逐项切换。</p>
        <div v-for="p in prompts" :key="p.id" class="m-row prompt">
          <h4 class="m-wrap">{{ p.title }} <span class="m-muted">{{ p.handoff?'待确认':'第 '+p.version+' 版' }}</span></h4>
          <button v-if="p.handoff" type="button" class="m-btn m-sm" :aria-label="p.title+'选择本机版本'"
            @click="localVersion=p.activeVersion;selected=p;success=''">选择本机版本</button>
          <span v-else-if="p.version===p.activeVersion" class="m-tag">当前默认版</span>
          <button v-else type="button" class="m-btn m-sm" :aria-label="p.title+'切换到第 '+p.activeVersion+' 版'"
            @click="selected=p;success=''">切换到第 {{ p.activeVersion }} 版</button>
        </div>
      </template>
    </div>
    <template #footer>
      <div class="m-end">
        <button v-if="error || stale" type="button" class="m-btn" :disabled="busy" @click="load">重新读取</button>
        <template v-else-if="selected">
          <button type="button" class="m-btn" :disabled="busy" @click="selected=undefined">取消</button>
          <button type="button" class="m-primary" :disabled="busy || restricted" @click="save">{{ busy?'正在切换…':'确认切换' }}</button>
        </template>
        <button v-else type="button" class="m-btn" @click="close">返回任务详情</button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.m-form { gap:13px; }
.prompt { justify-content:space-between; flex-wrap:wrap; border-top:1px solid var(--line); padding-top:12px; }
.prompt span { font-weight:400; }
.preview { max-height:22dvh; margin-top:6px; padding:11px; border-radius:9px; background:var(--soft); }
.success { color:var(--accent-hover); font-size:13px; }
</style>
