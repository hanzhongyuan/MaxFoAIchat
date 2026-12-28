<script setup lang="ts">
import { computed, ref } from 'vue'
import { CircleCheck, Clock3, ListChecks } from 'lucide-vue-next'
import type { TaskView } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'

type Wait = NonNullable<TaskView['waits']>[number]
type Extra = Exclude<Wait['kind'], 'manual'>
const props = defineProps<{ conversationId:string, task:TaskView, writable:boolean }>()
const emit = defineEmits<{ select:[id:string] }>()
const { command, notify } = useDesk()
const labels = {
  manual: { name:'人工恢复', action:'确认人工恢复', detail:'同意恢复这项任务。其他等待条件仍需分别确认。' },
  material: { name:'材料', action:'确认材料齐备', detail:'请先核对任务所需的材料。此操作只记录确认，不会上传文件。' },
  approval: { name:'批准', action:'批准本次任务', detail:'仅批准本次暂停中的这一版请求。下次暂停或重新申请时，需要再次批准。' },
}
const extras: Extra[] = ['material','approval']
const rows = computed(() => props.task.waits ?? [])
const remaining = computed(() => rows.value.filter(row => !row.satisfied).length)
const paused = computed(() => ['paused','failed'].includes(props.task.status))
const allowed = computed(() => props.writable && (paused.value ? !!props.task.pauseId :
  ['waiting','assigned','running'].includes(props.task.status)))
const options = computed(() => extras.filter(kind => !rows.value.some(row => row.kind === kind && !row.satisfied)))
const again = (kind:Extra) => rows.value.some(row => row.kind === kind && row.satisfied)
const editing = ref<{ snapshot:string, row?:Wait }>()
const otherWaits = computed(() => rows.value
  .filter(row => !row.satisfied && row.kind!==editing.value?.row?.kind).map(row => labels[row.kind].name).join('、'))
const chosen = ref<Extra[]>([])
const busy = ref(false)
const error = ref('')
const op = operationId()
// Keep the confirmation bound to what was shown when the dialog opened, across live state refreshes.
const snapshot = computed(() => JSON.stringify([props.conversationId,props.task.id,props.task.assigneeId,
  props.task.title,props.task.status,props.task.pauseId,rows.value]))
const stale = computed(() => !allowed.value || editing.value?.snapshot !== snapshot.value)
function open(row?:Wait) {
  chosen.value = []
  error.value = ''
  editing.value = { snapshot:snapshot.value, row:row && { ...row } }
}
async function confirm() {
  if (!editing.value || busy.value || stale.value) return
  const { row } = editing.value
  if (!row && !chosen.value.length) return
  const action = row ? 'project.satisfy' : 'project.pause'
  const input = {
    conversationId:props.conversationId, taskId:props.task.id, pauseId:props.task.pauseId,
    ...(row ? { kind:row.kind, revision:row.revision } : { waits:extras.filter(k => chosen.value.includes(k)) }),
  }
  busy.value = true
  error.value = ''
  try {
    const result = await command(action, { ...input, requestId:op.for([action,input]) })
    op.clear()
    editing.value = undefined
    if (result && typeof result === 'object' && 'taskId' in result && typeof result.taskId === 'string'
        && result.taskId !== input.taskId) emit('select',result.taskId)
    const pending = result && typeof result === 'object' && 'status' in result && result.status === 'paused'
    if (!row) notify('已设置暂停条件')
    else notify(pending ? '已确认' + labels[row.kind].name + '，仍在等待其他条件' : '已请求恢复任务')
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
</script>

<template>
  <section v-if="rows.length || allowed" aria-label="暂停条件" class="waits">
    <template v-if="rows.length">
      <div class="m-row">
        <strong class="m-grow">恢复条件</strong>
        <span class="m-muted" role="status">还需确认 {{ remaining }} 项</span>
      </div>
      <ul>
        <li v-for="row in rows" :key="row.kind + row.revision" class="m-row">
          <CircleCheck v-if="row.satisfied" :size="16" class="done" />
          <Clock3 v-else :size="16" class="pending" />
          <span class="m-grow">{{ labels[row.kind].name }}<small v-if="row.revision>1"> · 第 {{ row.revision }} 版</small></span>
          <span v-if="row.satisfied" class="m-tag">已确认</span>
          <button v-else-if="allowed" class="m-btn m-sm" @click="open(row)">{{ labels[row.kind].action }}</button>
          <span v-else class="m-muted">待确认</span>
        </li>
      </ul>
      <p class="m-muted">可按任意顺序确认。全部满足后，系统会重新检查任务能否继续。</p>
    </template>
    <button v-if="allowed && options.length" class="m-text" @click="open()">
      <ListChecks :size="16"/>{{ paused ? '追加暂停条件' : '设置暂停条件' }}
    </button>
  </section>

  <Sheet v-if="editing" :title="editing.row ? labels[editing.row.kind].action : paused ? '追加暂停条件' : '设置暂停条件'"
    :busy="busy" @close="editing=undefined">
    <div class="m-form">
      <strong class="m-wrap">{{ task.title }}</strong>
      <p v-if="stale" role="alert" class="m-error">任务状态或权限已变化，请返回详情重新核对。</p>
      <template v-else-if="editing.row">
        <p>{{ labels[editing.row.kind].name }} · 第 {{ editing.row.revision }} 版</p>
        <p>{{ labels[editing.row.kind].detail }}</p>
        <p class="m-tip" v-if="remaining===1">这是最后一项条件。确认后，系统会重新检查任务，符合要求就继续执行。</p>
        <p v-else class="m-muted">确认后仍需等待{{ otherWaits }}。</p>
      </template>
      <template v-else>
        <p v-if="!rows.length">除了人工恢复，还要等待哪些条件？</p>
        <p v-else>请选择需要增加或重新确认的条件。其他条件保持原状。</p>
        <label v-for="kind in options" :key="kind" class="m-check">
          <input type="checkbox" :value="kind" v-model="chosen" :disabled="busy">
          {{ again(kind) ? '重新等待' : '等待' }}{{ labels[kind].name }}
        </label>
        <p v-if="again('approval') && chosen.includes('material') && !chosen.includes('approval')" class="m-tip">
          之前的批准仍然有效。如需重新审批，请同时勾选“重新等待批准”。
        </p>
        <p v-else class="m-muted">全部条件确认并通过检查后，任务才能继续。</p>
      </template>
      <p v-if="error && !stale" role="alert" class="m-error">{{ error }}</p>
    </div>
    <template #footer>
      <div class="m-end">
        <button class="m-btn" :disabled="busy" @click="editing=undefined">取消</button>
        <button class="m-primary" :disabled="busy || stale || (!editing.row && !chosen.length)" @click="confirm">
          {{ editing.row ? (editing.row.kind==='approval' ? '仅批准本次' : '确认') : paused ? '确认追加' : '确认暂停' }}
        </button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.waits { display:grid; gap:9px; }
.waits > button { justify-self:start; }
ul { padding:0 13px; margin:0; border:1px solid var(--line); border-radius:10px; }
li { min-height:47px; padding-block:7px; flex-wrap:wrap; }
li + li { border-top:1px solid var(--line); }
li .m-grow { flex-basis:auto; }
.done { color:var(--accent); }
.pending { color:#987133; }
small { color:var(--muted); }
</style>
