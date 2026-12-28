<script setup lang="ts">
import { computed, ref } from 'vue'
import { ChevronDown, UserRoundCheck } from 'lucide-vue-next'
import type { Conversation, ProjectView, TaskView } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { dateLabel, nameFor, timeOfDay } from '../view.ts'

const props = defineProps<{chat:Conversation, project:ProjectView, task:TaskView, writable:boolean}>()
const { state, me, command, notify } = useDesk()
const op = operationId()
const editing = ref('')
const busy = ref(false)
const error = ref('')
const assignee = ref('')
const preview = ref('')
const reason = ref('')
const confirmed = ref(false)
const offer = computed(()=>props.task.reassignment)
const ordinal = computed(()=>props.project.tasks.findIndex(t=>t.id===props.task.id)+1)
const members = computed(()=>state.value.agents.filter(a=>props.chat.agentIds.includes(a.id)
  && a.id!==props.chat.managerId && a.ownerId===me && !a.manager))
const allowed = computed(()=>{
  const {chat,project,task} = props
  const {online,session,activeId} = state.value
  return !!offer.value && props.writable && online && session?.accountId===me && !session.locked
    && activeId===chat.id && chat.ownerId===me && !chat.asAgentId && project.conversationId===chat.id
    && (!project.control?.holderId || project.control.holderId===session.deviceId)
    && ordinal.value>0 && members.value.some(a=>a.id===task.assigneeId)
    && ['assigned','running'].includes(task.status) && !task.blockers?.length && !task.pauseId && !task.waits?.length
    && !task.version && !task.text && !task.pendingCreate && !task.path
})
function memberName(id:string) {
  const name = nameFor(state.value,id)
  const duplicate = members.value.some(a=>a.id!==id && a.name===name)
  return duplicate ? name+'（'+id.slice(-8)+'）' : name
}
const candidates = computed(()=>{
  const eligible = new Set(offer.value?.candidates)
  return members.value.filter(a=>eligible.has(a.id) && a.id!==props.task.assigneeId)
    .map(({id,role})=>({id,name:memberName(id),role}))
})
const selected = computed(()=>candidates.value.find(a=>a.id===assignee.value))
const original = computed(()=>memberName(props.task.assigneeId))
const sources = computed(()=>props.task.dependsOn.map(id=>props.project.tasks.find(t=>t.id===id)))
// Invalidate an open confirmation if the current assignment, scope, evidence or roster changes.
const snapshot = computed(()=>JSON.stringify([props.chat.id,props.chat.title,props.chat.revision,props.project.goalVersion,
  ordinal.value,props.task.id,props.task.title,props.task.status,props.task.assigneeId,original.value,props.task.updatedAt,props.task.dueAt,
  props.task.dependsOn,sources.value.map(t=>t && [t.title,t.version,t.status,t.reason]),offer.value,candidates.value]))
const stale = computed(()=>!allowed.value || editing.value!==snapshot.value)
const ready = computed(()=>!busy.value && !stale.value && !!selected.value && !!reason.value.trim()
  && reason.value.length<=1000 && confirmed.value)
function open() {
  if (!allowed.value || !candidates.value.length) return
  editing.value = snapshot.value
}
function close() {
  editing.value = ''
  assignee.value = reason.value = error.value = preview.value = ''
  confirmed.value = false
  op.clear()
}
async function submit() {
  if (!ready.value || !offer.value || !selected.value) return
  const {attempt,nudgedAt} = offer.value
  const {id:assigneeId,name} = selected.value
  const input = {conversationId:props.chat.id,taskId:props.task.id,expectedAssigneeId:props.task.assigneeId,
    attempt,nudgedAt,assigneeId,reason:reason.value.trim(),confirmed:true}
  busy.value = true
  error.value = ''
  try {
    const result = await command('project.reassign',{...input,requestId:op.for(input)})
    if (!result || typeof result!=='object' || !('status' in result) || result.status!=='reassigned'
      || !('taskId' in result) || result.taskId!==input.taskId) {
      throw new Error('未收到本任务的改派回执，请核对当前执行者。')
    }
    close()
    notify('本任务已改派给'+name+'，原执行资格已收回')
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
</script>

<template>
  <section v-if="allowed && offer" class="handoff m-row" aria-label="任务改派">
    <span class="m-muted">已于{{ dateLabel(offer.nudgedAt) }} {{ timeOfDay(offer.nudgedAt) }} 催问进度</span>
    <button v-if="candidates.length" type="button" class="m-text" @click="open">
      <UserRoundCheck :size="16"/>改派任务
    </button>
    <p v-else class="m-muted">本群暂无其他已授权的本人智能体可接手。</p>
  </section>
  <Sheet v-if="editing" title="改派任务" :width="490" :busy="busy" @close="close">
    <p v-if="stale" role="alert" class="m-error">任务、成果或授权已变化，请返回详情重新核对。</p>
    <div v-else class="m-form">
      <section class="scope" tabindex="-1" data-focus>
        <span class="m-muted m-wrap">{{ chat.title }} · 仅改派第 {{ ordinal }} 项任务</span>
        <strong class="m-wrap">{{ task.title }}</strong>
        <span class="m-wrap">原执行者 · {{ original }}</span>
        <span v-if="task.dueAt" class="m-muted">交期不变 · {{ dateLabel(task.dueAt) }} {{ timeOfDay(task.dueAt) }}</span>
      </section>
      <div v-if="sources.length" class="sources">
        <p>保留以下前置成果</p>
        <div v-for="(source,i) in sources" :key="task.dependsOn[i]">
          <button v-if="source?.text" type="button" class="m-text source" :aria-expanded="preview===source.id"
            @click="preview=preview===source.id?'':source.id">
            <span class="m-wrap">{{ source.title }} · {{ source.version }}</span><ChevronDown :size="15"/>
          </button>
          <p v-else class="m-muted m-wrap">{{ source?.title || '待核对的前置任务' }} · {{ source?.version || '版本待核对' }}</p>
          <p v-if="source && preview===source.id" class="m-wrap m-scroll evidence" tabindex="0">{{ source.text }}</p>
        </div>
      </div>
      <label class="m-label">接手人
        <select class="m-input" v-model="assignee" :disabled="busy" required @change="confirmed=false">
          <option value="" disabled>选择本群已授权的本人智能体</option>
          <option v-for="a in candidates" :key="a.id" :value="a.id">{{ a.name }} · {{ a.role }}</option>
        </select>
      </label>
      <label class="m-label">无法继续的原因
        <textarea v-model="reason" :disabled="busy" class="m-input" rows="2" required maxlength="1000"
          placeholder="请填写催问后核实的情况，原因不发到群里"></textarea>
      </label>
      <p class="m-tip">先收回原执行资格，再由接手人执行。迟交的进度或结果不能覆盖新稿。</p>
      <label class="m-check">
        <input type="checkbox" v-model="confirmed" :disabled="busy || !selected">
        <span class="m-wrap">已核实{{ original }}无法继续，无已完成或待核对的外发、写入。同意{{ selected?.name || '所选智能体' }}接手并复核已有成果。</span>
      </label>
      <p v-if="error" role="alert" class="m-error">{{ error }}</p>
    </div>
    <template #footer>
      <div class="m-end">
        <button type="button" class="m-btn" :disabled="busy" @click="close">取消</button>
        <button type="button" class="m-primary" :disabled="!ready" @click="submit">{{ busy?'正在改派':'确认改派' }}</button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.handoff { flex-wrap:wrap; justify-content:space-between; background:var(--soft); padding:9px 12px; border-radius:9px; }
.m-form { gap:13px; }
.scope, .sources { display:grid; gap:3px; }
.scope { border-left:3px solid var(--accent); padding-left:11px; }
.scope:focus { outline:none; }
.source { max-width:100%; text-align:left; }
.source[aria-expanded=true] svg { transform:rotate(180deg); }
.evidence { max-height:26dvh; padding:10px; background:var(--soft); border-radius:8px; }
textarea.m-input { min-height:62px; }
.m-check { align-items:flex-start; }
.m-check input { margin-top:2px; }
</style>
