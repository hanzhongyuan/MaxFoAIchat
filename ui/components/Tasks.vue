<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChevronRight, ClipboardCheck, FileText, FolderCheck, History, ListPlus, Laptop, Share2, MessagesSquare, Flag } from 'lucide-vue-next'
import type { Conversation, Message, ProjectView, TaskView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { canReplyToTask, canViewDeliveries, nameFor, needsSupplement, taskReason, taskReview, taskStatusLabel, timeOfDay, dateLabel } from '../view.ts'
import { errorText, operationId } from '../host.ts'
import PlanSheet from './PlanSheet.vue'
import PlanApproval from './PlanApproval.vue'
import Sheet from './Sheet.vue'
import ProjectControl from './ProjectControl.vue'
import { ProjectReceipts } from '../project-receipts/index.ts'
import { ComponentSwitch } from '../components-switch/index.ts'
import DirectoryGrant from '../directory-grant/DirectoryGrant.vue'
import DuplicateCheck from './DuplicateCheck.vue'
import TaskDetail from './TaskDetail.vue'
import TaskReconnect from './TaskReconnect.vue'
import Collaborations from './Collaborations.vue'
import TaskCreatorSheet from './TaskCreatorSheet.vue'
import GoalSheet from '../goals/GoalSheet.vue'
import ReviewSheet from '../goals/ReviewSheet.vue'
import { ScheduleEntry, scheduleLabel } from '../schedules/index.ts'

const props=defineProps<{chat:Conversation,project?:ProjectView,history?:Message[]}>()
const emit=defineEmits<{info:[]}>()
const { state,me,command,notify }=useDesk()
const sheet = ref<'plan'|'close'|'control'|'collab'|'goal'|'creator'>()
const selected = ref('')
const reviewId = ref('')
const active = computed(()=>{
  const task=props.project?.tasks.find(t=>t.id===selected.value)
  if (task?.status==='delivered' && !canViewDeliveries(state.value,props.chat)) return
  return task
})
watch([selected,active],([id,task])=>{ if (id && !task) selected.value='' })
const reviewTask = computed(()=>props.project?.tasks.find(t=>t.id===reviewId.value))
const owner = computed(()=>props.chat.ownerId===me && !props.chat.asAgentId)
const unsynced = computed(()=>props.project?.progressPending)
const closed = computed(()=>props.project?.status==='closed')
const paused = computed(()=>props.project?.status==='paused' || props.project?.control?.paused)
const running = computed(()=>props.project?.status==='active' && !paused.value)
const runnable = computed(()=>owner.value && running.value && (props.project?.control?.canRun ?? true))
const externalCreator = computed(()=>!state.value.standalone && owner.value && props.chat.kind==='project' && !closed.value &&
  !props.chat.viewerMembershipStale && props.chat.memberIds?.includes(me))
const taskActions = computed(()=>{
  const t=active.value
  if (!runnable.value || !t) return false
  if (t.reason==='原交付待核对') return true
  if (t.blockers?.some(reason=>reason==='目标待裁定' || reason==='专业分歧待复核' || reason==='计划待审批')) return false
  return !t.blockers?.length || !['submitted','accepted','awaitingReply'].includes(t.status)
})
const pendingGoals = computed(()=>props.project?.goals?.filter(g=>g.status!=='resolved').length || 0)
const planOnHold = computed(()=>props.project?.goals?.some(g=>!g.affected && ['pending','conflict'].includes(g.status)) ||
  (!!props.chat.parentId && state.value.projects.find(p=>p.conversationId===props.chat.parentId)?.goals
    ?.some(g=>['pending','conflict'].includes(g.status))))
const reviews = computed(()=>Object.groupBy(props.project?.disputes ?? [],d=>d.taskId))
const eventView = ref(false)
const actions = {stop:'停止',preserve:'保留',revoke:'撤销',reconcile:'核对回执'}
type Item = {id:string,groupId:string,kind:string,label:string,revision:string,action:keyof typeof actions}
const checklist = ref<Item[]>()
const error = ref('')
const busy = ref(false)
const op=operationId()
function taskHeading(task:TaskView) {
  if (!task.revisionDecision) return task.title
  const line=Array.from(task.revisionDecision.trim().split(/[\r\n]/,1)[0])
  return '按裁定修订 · '+line.slice(0,40).join('')+(line.length>40?'…':'')
}
const approvals = ref<InstanceType<typeof PlanApproval>>()
function select(id: string) {
  const plan = props.project?.pendingPlans?.find(p => p.steps.some(step => step.taskId===id))
  if (plan && approvals.value) approvals.value.show(plan.id)
  else selected.value = id
}
defineExpose({select})
async function loadClose() {
  sheet.value='close'
  busy.value=true
  error.value=''
  checklist.value=undefined
  try {
    const result=await command('project.checklist',{conversationId:props.chat.id})
    if (!Array.isArray(result)) throw new Error('结项清单不可用，请稍后再试')
    checklist.value=result as Item[]
  } catch (e) { error.value=errorText(e) }
  finally { busy.value=false }
}
async function close() {
  if(busy.value || !checklist.value) return
  busy.value=true
  error.value=''
  try {
    const input={conversationId:props.chat.id,checklist:checklist.value}
    await command('project.close',{...input,requestId:op.for(input)})
    sheet.value=undefined
    notify('项目已结项')
  } catch (e) { error.value=errorText(e); checklist.value=undefined }
  finally { busy.value=false }
}
</script>
<template>
  <div class="tasks m-scroll">
    <section v-if="unsynced" class="goal" role="status">
      <strong>调度端进度未同步</strong>
      <p>{{ project?.control?.canRun ? '请在建群设备核对初始目标。' : '请在调度设备核对当前目标和审批。' }}</p>
      <p v-if="project?.tasks.length">下方仅显示本机保留的任务记录。</p>
    </section>
    <section v-else-if="project?.goal" class="goal">
      <div class="m-row"><strong class="m-grow">{{ chat.kind==='task'?'小群目标':'项目目标' }}</strong>
        <span class="m-tag">{{ closed?'已结项':paused?'已暂停':running?'进行中':'待核对' }}</span></div>
      <p class="m-wrap">{{ project.goal }}</p>
      <button v-if="project.goalVersion && (runnable || project.goals?.length)" class="m-text changes" @click="sheet='goal'">
        <MessagesSquare :size="15"/>目标变更 · 第 {{ project.goalVersion }} 版
        <span v-if="pendingGoals" class="m-badge">{{ pendingGoals }}</span>
      </button>
      <p v-if="running && planOnHold" class="m-muted">目标待裁定，暂缓派工。候选稿可预览。</p>
      <PlanApproval v-if="owner && !closed && (chat.kind==='project' || project.pendingPlans?.length)"
        ref="approvals" :key="chat.id" :chat="chat" :project="project" :writable="runnable"/>
    </section>
    <div v-if="owner && project?.control && !closed" class="control">
      <p v-if="project.control.label" class="m-muted">{{ project.control.label }}</p>
      <button class="m-text" @click="sheet='control'"><Laptop :size="15"/>整个项目的调度</button>
      <ComponentSwitch v-if="project.components" :key="chat.id" :chat="chat" :project="project"/>
      <DirectoryGrant v-if="!unsynced" :key="'delivery-'+chat.id" :chat="chat" :project="project"/>
      <DuplicateCheck v-if="!unsynced && runnable && project.tasks.length" :key="'review-'+chat.id" :chat="chat" :project="project"/>
    </div>
    <ProjectReceipts v-if="owner && closed" :key="chat.id" :chat="chat" :pending="project?.control?.pendingReceipts"/>
    <div class="bar m-row">
      <button v-if="runnable" :disabled="planOnHold" class="m-primary" @click="sheet='plan'"><ListPlus :size="16"/>发布计划</button>
      <button v-if="externalCreator" class="m-btn" :disabled="!runnable || unsynced || planOnHold"
        @click="sheet='creator'"><Share2 :size="15"/>外部代建</button>
      <button v-if="!state.standalone && chat.kind==='task'" class="m-btn" @click="sheet='collab'"><Share2 :size="15"/>共享协作</button>
      <ScheduleEntry v-if="owner && project?.schedules && (!closed || project.schedules.length)" :key="chat.id"
        :chat="chat" :project="project" :writable="runnable" @info="emit('info')"/>
    </div>
    <div v-if="!unsynced" class="m-tabs">
      <button :class="{active:!eventView}" @click="eventView=false">任务 {{ project?.tasks.length || '' }}</button>
      <button :class="{active:eventView}" @click="eventView=true">工作动态</button>
    </div>
    <div v-if="!project" class="m-empty"><ClipboardCheck :size="27"/>本群的工作安排请查看群内计划和进度消息。</div>
    <template v-else-if="!eventView || unsynced">
      <div v-if="!unsynced && !project.tasks.length" class="m-empty"><FileText :size="25"/>暂无已派发任务</div>
      <div v-for="(t,i) in project.tasks" :key="t.id" class="entry">
        <button class="task m-col" @click="select(t.id)">
          <span class="m-row meta"><span class="m-muted m-grow">{{ i+1 }} · {{ nameFor(state,t.assigneeId) }}</span>
            <span :class="['m-tag',taskReview(t)?.state || t.status]">{{ taskStatusLabel(t,project) }}</span>
          </span>
          <strong class="m-wrap">{{ taskHeading(t) }}</strong>
          <small v-if="t.status==='awaitingReply'" class="m-muted m-clip question">{{ t.text }}</small>
          <TaskReconnect v-if="t.reconnecting || t.thinking" :chat="chat" :project="project" :task="t"/>
          <small v-if="t.modelSelectionRequired" class="risk">待本人重新选择任务模型</small>
          <small v-if="taskReview(t)?.reason && taskReview(t)?.reason!==t.text" class="m-muted m-clip question">{{ taskReview(t)?.reason }}</small>
          <small v-if="taskReason(t,project)" class="m-muted m-wrap">{{ taskReason(t,project) }}</small>
          <small v-if="t.dueAt" class="m-muted">交期 · {{ dateLabel(t.dueAt) }} {{ timeOfDay(t.dueAt) }}</small>
          <small v-if="t.riskReportedAt" class="risk">已提示延期风险</small>
          <span class="m-row meta foot">
            <template v-if="t.status==='awaitingReply'">
              <MessagesSquare :size="14"/><span class="m-clip m-grow">{{ canReplyToTask(state,chat,project,t) ? '查看问题并回复' : '查看问题' }}</span>
            </template>
            <template v-else-if="needsSupplement(t)">
              <MessagesSquare :size="14"/><span class="m-clip m-grow">{{ canReplyToTask(state,chat,project,t) ? '补充信息后继续' : '查看受阻原因' }}</span>
            </template>
            <template v-else-if="project.managerReview && t.reason==='原交付待核对'">
              <FileText :size="14"/><span class="m-clip m-grow">核对文件写入</span>
            </template>
            <template v-else-if="project.managerReview && t.status==='delivered'">
              <FileText :size="14"/><span class="m-clip m-grow">{{ t.path || '查看成果 '+(t.version || '') }}</span>
            </template>
            <template v-else>
              <FileText :size="14"/><span class="m-clip m-grow">{{ t.path || (t.version ? '查看候选稿 '+t.version : '查看详情') }}</span>
            </template>
            <ChevronRight :size="14"/>
          </span>
        </button>
        <button v-if="t.status!=='awaitingReply' && (reviews[t.id]?.length || (runnable && project.disputes && !['cancelled','delivered'].includes(t.status)
          && !['已关联修订任务','原交付待核对'].includes(t.reason ?? '')))"
          class="m-text review" @click="reviewId=t.id"><Flag :size="14"/>交期与复核
          <span class="m-tag waiting" v-if="reviews[t.id]?.some(d=>d.status!=='resolved')">待处理</span>
        </button>
      </div>
    </template>
    <template v-else>
      <div v-if="!project.events.length" class="m-empty"><History :size="27"/>暂无工作动态</div>
      <div v-for="(e,i) in [...project.events].reverse()" :key="i" class="event">
        <time>{{ dateLabel(e.at) }} {{ timeOfDay(e.at) }}</time>
        <p class="m-wrap">{{ e.text }}</p>
      </div>
    </template>
    <button class="m-text end" v-if="runnable && chat.kind==='project'" @click="loadClose"><FolderCheck :size="15"/>项目结项</button>
    <PlanSheet v-if="sheet==='plan' && runnable" :chat="chat" :on-hold="planOnHold" @close="sheet=undefined" @info="emit('info')"/>
    <GoalSheet v-if="sheet==='goal' && project && !unsynced" :key="chat.id" :chat="chat" :project="project" :history="history" :writable="runnable" @close="sheet=undefined"/>
    <ReviewSheet v-if="reviewTask && reviewTask.status!=='awaitingReply' && project && !unsynced" :key="reviewTask.id" :chat="chat" :project="project" :task="reviewTask"
      :history="history" :writable="runnable" @close="reviewId=''" @select="reviewId=$event"/>
    <ProjectControl v-if="sheet==='control' && project?.control && owner && !closed" :chat="chat" :control="project.control" @close="sheet=undefined"/>
    <Sheet v-if="sheet==='collab' && !state.standalone" title="共享协作" :width="520" @close="sheet=undefined"><Collaborations :chat="chat"/></Sheet>
    <TaskCreatorSheet v-if="sheet==='creator' && externalCreator" :key="chat.id" :chat="chat"
      :writable="runnable && !unsynced && !planOnHold" @close="sheet=undefined"/>
    <TaskDetail v-if="active && project" :key="active.id" :chat="chat" :project="project" :task="active"
      :heading="taskHeading(active)" :runnable="taskActions" @close="selected=''" @select="select"/>
    <Sheet v-if="sheet==='close' && runnable" title="确认项目结项" :busy="busy" @close="sheet=undefined">
      <div class="m-form">
        <p class="m-tip">大群和所有任务小群停止新工作，结束临时协作，保留已有成果。仍在途的外部操作需继续核对回执。</p>
        <p v-if="checklist?.length===0">没有其他需要收尾的事项。</p>
        <div class="m-row" v-for="item in checklist" :key="JSON.stringify([item.kind,item.groupId,item.id])">
          <span class="m-tag">{{ actions[item.action] }}</span>
          <span class="m-wrap">{{ item.kind==='periodic' ? scheduleLabel(state,item) : item.label }}</span>
        </div>
        <p v-if="error" class="m-error" role="alert">{{ error }}</p>
        <div class="m-end">
          <button class="m-btn" :disabled="busy" @click="sheet=undefined">取消</button>
          <button v-if="checklist" class="m-danger" :disabled="busy" @click="close">确认结项</button>
          <button v-else class="m-btn" :disabled="busy" @click="loadClose">{{ busy?'读取清单中':'重新读取' }}</button>
        </div>
      </div>
    </Sheet>
  </div>
</template>
<style scoped>
.tasks { padding:15px; }
.goal { padding:13px; background:#f0f6f5; border-radius:10px; }
.goal p { color:#506466; margin-top:7px; font-size:13px; }
.changes { margin:7px 0 -4px -4px; }
.control { margin-block:10px 0; }
.bar { margin-block:15px; flex-wrap:wrap; gap:6px; }
.bar > :deep(button) { flex-grow:1; min-width:max-content; gap:4px; padding-inline:6px; }
.entry { margin-top:11px; border-radius:11px; border:1px solid var(--line); }
.entry:hover { border-color:#b9d8d3; }
.task { padding:12px; width:100%; text-align:left; gap:9px; border-radius:11px; }
.task:hover { background:#f9fcfb; }
.review { width:100%; border-radius:0 0 10px 10px; border-top:1px solid var(--line); font-size:12px; min-height:32px; }
.risk { color:#916120; }
.task strong { display:-webkit-box; overflow:hidden; -webkit-line-clamp:3; -webkit-box-orient:vertical; }
.question { max-width:100%; }
.meta { width:100%; }
.meta .m-muted { font-size:12px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.foot { color:var(--accent-hover); font-size:12px; }
.m-tag.waiting,.m-tag.paused,.m-tag.submitted,.m-tag.revising { color:#916120; background:#fff1d9; }
.m-tag.failed,.m-tag.blocked { color:var(--danger); background:#ffe7e7; }
.m-tag.cancelled { color:var(--muted); background:var(--soft); }
.event { padding:13px 1px; font-size:13px; border-bottom:1px solid var(--line); }
.event time { color:var(--muted); font-size:12px; }
.end { width:100%; margin:19px 0 5px; }
</style>
