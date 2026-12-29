<script setup lang="ts">
import { computed, ref } from 'vue'
import { ClipboardCheck, GitFork } from 'lucide-vue-next'
import type { Conversation, ProjectView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { dateLabel, nameFor, timeOfDay } from '../view.ts'
import Sheet from './Sheet.vue'
import TaskPlan from '../task-flow/TaskPlan.vue'

const props = defineProps<{chat: Conversation, project: ProjectView, writable: boolean}>()
const { state, me, command, notify } = useDesk()
const open = ref(false)
const busy = ref(false)
const error = ref('')
const rejecting = ref('')
const focusPlan = ref('')
const op = operationId()
const labels = { plan:'分工计划', message:'消息派工', schedule:'本期周期任务' }
const writable = computed(() => props.writable && !props.chat.viewerMembershipStale &&
  props.chat.ownerId === me && !props.chat.asAgentId && props.chat.id === props.project.conversationId)
const tasks = computed(() => new Map(props.project.tasks.map(t => [t.id, t])))
const selected = ref('')
const selectedTask = computed(() => tasks.value.get(selected.value))
const pending = computed(() => (props.project.pendingPlans ?? []).map(plan => {
  const steps = plan.steps.map(row => ({ ...row, task: tasks.value.get(row.taskId) }))
  const stale = plan.goalVersion !== props.project.goalVersion
  const blocked = steps.some(({task}) => !task || !props.chat.agentIds.includes(task.assigneeId) ||
    task.blockers?.some(reason => !['计划待审批','等待前置成果'].includes(reason)))
  return { ...plan, steps, issue: stale ? '目标版本已变化，请拒绝后按当前目标重新安排。'
    : blocked ? '请核对目标或执行者的授权，也可以拒绝后重新安排。' : '' }
}).sort((a,b) => Number(b.id===focusPlan.value) - Number(a.id===focusPlan.value)))

function show(id = '') {
  error.value = ''
  rejecting.value = ''
  focusPlan.value = id
  open.value = true
}
defineExpose({show})

async function submit(action: 'setPlanReview'|'approvePlan'|'rejectPlan', plan?: typeof pending.value[number]) {
  if (busy.value || !writable.value || action === 'approvePlan' && plan?.issue) return
  const enabled = !props.project.reviewPlans
  const input = { conversationId:props.chat.id, confirmed:true,
    ...(plan ? {planId:plan.id, goalVersion:plan.goalVersion} : {enabled}) }
  busy.value = true
  error.value = ''
  try {
    const result = await command('project.' + action, { ...input, requestId:op.for([action,input]) })
    const expected = action === 'setPlanReview' ? enabled ? 'enabled' : 'disabled' :
      action === 'approvePlan' ? 'approved' : 'rejected'
    if (!result || typeof result !== 'object' || !('status' in result) || result.status !== expected)
      throw new Error('尚未确认操作结果，请刷新后核对')
    op.clear()
    rejecting.value = ''
    notify({ enabled:'本大群的新计划须先审批', disabled:'本大群的新计划直接派发',
      approved:'计划已批准，请在任务中查看执行进度', rejected:'计划已拒绝，待批工作已撤销' }[expected])
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
</script>

<template>
  <button class="m-text entry" type="button" aria-haspopup="dialog" @click="show()">
    <ClipboardCheck :size="15"/>计划审批 · {{ project.reviewPlans?'先审批':'直接派发' }}
    <span v-if="pending.length" class="m-badge">{{ pending.length }} 待批</span>
  </button>
  <Sheet v-if="open" title="计划审批" :width="540" :busy="busy" @close="open=false">
    <div class="m-form">
      <template v-if="chat.kind==='project'">
        <strong class="m-wrap">「{{ chat.title }}」的新计划{{ project.reviewPlans?'须先审批':'直接派发' }}</strong>
        <p>开启后，本大群的新计划、点名派工、管理员分工和每期周期任务都要等群主批准后才开工。</p>
        <p class="m-muted">现有分工及修订不受影响。小群单独安排，外部协作沿用原授权。关闭后，待批计划仍须逐份处理。</p>
        <div class="m-end">
          <button type="button" class="m-btn" :disabled="busy || !writable" @click="submit('setPlanReview')">
            {{ project.reviewPlans?'关闭审批':'开启审批' }}
          </button>
        </div>
      </template>
      <p v-if="!writable" class="m-tip">请在拥有项目调度权的设备上处理审批。</p>
      <strong>待批计划 · {{ pending.length }}</strong>
      <p v-if="!pending.length" class="m-muted">暂无需要审批的计划。</p>
      <article v-for="plan in pending" :key="plan.id" class="m-form plan">
        <header class="m-row"><strong class="m-grow">{{ labels[plan.kind] }} · {{ plan.steps.length }} 项</strong>
          <small class="m-muted">{{ dateLabel(plan.publishedAt) }} {{ timeOfDay(plan.publishedAt) }}</small>
        </header>
        <div v-for="({task,taskId,detail},i) in plan.steps" :key="taskId" class="step">
          <template v-if="task">
            <strong class="m-wrap">{{ i+1 }} · {{ nameFor(state,task.assigneeId) }}</strong>
            <p class="m-wrap">{{ task.title }}</p>
            <p v-if="detail" class="m-muted m-wrap">{{ detail }}</p>
            <p v-if="task.dueAt" class="m-muted">交期 · {{ dateLabel(task.dueAt) }} {{ timeOfDay(task.dueAt) }}</p>
            <p v-for="dep in task.dependsOn" :key="dep" class="m-muted m-wrap">等待前置成果 · {{ tasks.get(dep)?.title }}</p>
            <button type="button" class="m-text chart" @click="selected=task.id"><GitFork :size="15"/>任务规划图</button>
          </template>
          <p v-else class="m-tip">任务记录尚未同步。</p>
        </div>
        <p v-if="plan.issue" class="m-tip">{{ plan.issue }}</p>
        <template v-if="rejecting===plan.id">
          <p class="m-tip">拒绝将撤销这份计划的全部待批工作，保留原记录。{{ plan.kind==='schedule'?'后续期次不受影响。':'' }}</p>
          <div class="m-end">
            <button class="m-btn" :disabled="busy" @click="rejecting=''">取消</button>
            <button class="m-danger" :disabled="busy || !writable" @click="submit('rejectPlan',plan)">确认拒绝并撤销</button>
          </div>
        </template>
        <div v-else class="m-end">
          <button class="m-btn" :disabled="busy || !writable" @click="rejecting=plan.id">拒绝计划</button>
          <button class="m-primary" :disabled="busy || !writable || !!plan.issue" @click="submit('approvePlan',plan)">批准并派发</button>
        </div>
      </article>
    </div>
    <template v-if="error" #footer><p class="m-error" role="alert">{{ error }}</p></template>
  </Sheet>
  <TaskPlan v-if="open && selectedTask" :project="project" :task="selectedTask" @close="selected=''"/>
</template>
<style scoped>
.entry { margin:7px 0 -4px -4px; }
.plan { border:1px solid var(--line); border-radius:10px; padding:14px; }
.step { display:grid; gap:5px; min-width:0; padding-top:10px; border-top:1px solid var(--line); }
.step p { white-space:pre-wrap; }
.chart { justify-self:start; }
</style>
