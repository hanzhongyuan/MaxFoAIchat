<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Bot, Check, CircleCheck, CloudUpload, FilePenLine, FolderCheck, GitFork, Pause, Play, RotateCcw, Send, Workflow } from 'lucide-vue-next'
import type { Conversation, ProjectView, TaskView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { activeModel, modelName } from '../model-label.ts'
import { canReplyToTask, canViewDeliveries, nameFor, needsSupplement, taskReason, taskReview, taskStatusLabel } from '../view.ts'
import { errorText, operationId } from '../host.ts'
import Sheet from './Sheet.vue'
import TaskFlow from '../task-flow/TaskFlow.vue'
import TaskPlan from '../task-flow/TaskPlan.vue'
import TaskReconnect from './TaskReconnect.vue'
import McpRequests from './McpRequests.vue'
import { visibleMcpRequests } from '../mcp-requests.ts'
import ModelMessage from './ModelMessage.vue'
import CodexSearch from '../features/CodexSearch.vue'
import AbandonCreate from '../abandon/AbandonCreate.vue'
import TaskWaits from '../waits/TaskWaits.vue'
import TaskModel from '../features/TaskModel.vue'
import TaskPrompts from '../features/TaskPrompts.vue'
import MemoryImpact from '../impact/MemoryImpact.vue'
import TemporaryCopies from '../temporary/TemporaryCopies.vue'
import ReassignTask from '../reassign/ReassignTask.vue'
import { currentGrant, deliveryWorkspace, displayDirectory, verifiedDelivery, verifiedExport } from '../directory-grant/index.ts'

const props=defineProps<{chat:Conversation,project:ProjectView,task:TaskView,heading:string,runnable:boolean}>()
const emit=defineEmits<{close:[],select:[id:string]}>()
const { state,command,notify,me,settings }=useDesk()
const mcpRequests=computed(()=>visibleMcpRequests(state.value,props.chat,props.task.id))
const mode=ref<'preview'|'revise'|'deliver'|'backup'>('preview')
const busy=ref(false)
const error=ref('')
const text=ref('')
const corrected=ref(false)
const filename=ref('')
const backup=ref(false)
const version=ref<string>()
const fileTarget=ref('')
const managed=computed(()=>props.project.managerReview===true)
const review=computed(()=>taskReview(props.task))
const manager=computed(()=>state.value.agents.find(a=>a.id===review.value?.managerId && a.manager)?.name)
const reason=computed(()=>taskReason(props.task,props.project))
const delivered=computed(()=>managed.value && (props.task.status==='delivered' || review.value?.state==='delivered'))
const question=computed(()=>props.task.status==='awaitingReply')
const supplement=computed(()=>needsSupplement(props.task))
const needsInput=computed(()=>question.value || supplement.value)
const pendingReceipt=computed(()=>props.task.reason==='原交付待核对')
const reassess=computed(()=>props.task.impact?.reaccept || props.task.reason==='项目记忆已变化，请核对并修订' ||
  props.task.reason==='前置成果已修订，请重新核对相关工作')
const path=computed(()=>state.value.settings?.workspace)
const canExport=computed(()=>!reassess.value && !pendingReceipt.value && (managed.value
  ? delivered.value && !props.task.path?.trim() && !!props.task.version && !!path.value && props.project.control?.canCaptureWorkspace!==false
  : props.task.status==='accepted'))
const canBackup=computed(()=>props.task.status==='delivered' && !!props.task.path?.trim() && props.task.reason!=='备份已核验')
const fileScope=computed(()=>JSON.stringify([props.chat.id,props.task.id,props.task.version,managed.value,
  state.value.session?.deviceId,path.value,props.task.path]))
const stale=computed(()=>mode.value!=='preview' && (props.task.version!==version.value || pendingReceipt.value
  || mode.value==='deliver' && (!canExport.value || fileScope.value!==fileTarget.value)
  || mode.value==='backup' && (!canBackup.value || fileScope.value!==fileTarget.value)))
const writable=computed(()=>props.runnable && !stale.value && !busy.value && props.task.reason!=='已关联修订任务')
const external=computed(()=>props.task.reason==='外部协作候选，请核实授权后验收')
const canRetryReview=computed(()=>managed.value && review.value?.state==='blocked' && review.value.retryable &&
  props.task.status==='submitted' && !pendingReceipt.value && !reassess.value &&
  props.chat.ownerId===me && !props.chat.asAgentId && !props.chat.viewerMembershipStale &&
  state.value.session?.accountId===me && !state.value.session.locked && state.value.activeId===props.chat.id)
const flowOpen=ref(false)
const planOpen=ref(false)
const flowScope=computed(()=>mode.value==='preview' && props.project.conversationId===props.chat.id && canViewDeliveries(state.value,props.chat)
  ? JSON.stringify([props.chat.id,props.chat.viewKey,props.task.id,state.value.session?.deviceId]) : '')
watch(flowScope,()=>{flowOpen.value=false})
const modelOpen=ref(false)
const changingModel=ref(false)
const ownAssignment=computed(()=>writable.value && mode.value==='preview' && !pendingReceipt.value && !external.value
  && props.chat.ownerId===me && !props.chat.asAgentId && props.chat.agentIds.includes(props.task.assigneeId)
  && state.value.agents.some(a=>a.id===props.task.assigneeId && a.ownerId===me && !a.manager))
const canEditModel=computed(()=>ownAssignment.value && (['paused','waiting','assigned','failed'].includes(props.task.status)
  || question.value && !!props.task.modelSelectionRequired))
const canEditPrompts=computed(()=>{
  const {chat,project,task}=props
  const {online,activeId,session}=state.value
  const {control}=project
  return ownAssignment.value && online && session?.accountId===me && !session.locked && activeId===chat.id
    && ['project','task'].includes(chat.kind) && project.conversationId===chat.id && project.status==='active'
    && control?.canRun && !control.paused && (!control.holderId || control.holderId===session.deviceId)
    && !['accepted','delivered','cancelled'].includes(task.status) && (!question.value || task.promptSelectionRequired)
})
const modelRequired=computed(()=>!!props.task.modelSelectionRequired)
// Confirming the last outstanding condition can resume work immediately.
const selectionRequired=computed(()=>modelRequired.value || !!props.task.promptSelectionRequired)
const lastWaitBlocked=computed(()=>selectionRequired.value && props.task.waits?.filter(w=>!w.satisfied).length===1)
const canChooseModel=computed(()=>{
  const model=state.value.settings?.model
  return canEditModel.value && !!model && model.provider!=='demo' && (!modelRequired.value || model.roles.includes('chat'))
})
watch(canChooseModel, allowed=>{ if(!allowed) modelOpen.value=changingModel.value=false })
const taskModel=computed(()=>modelRequired.value ? undefined : props.task.modelOverride)
const levels:Record<string,string>={default:'默认',low:'低',medium:'中',high:'高'}
const canRevise=computed(()=>!external.value && ['accepted','submitted','delivered'].includes(props.task.status) && props.task.text)
const reviewGrant=computed(()=>{
  if (mode.value!=='preview' || !props.runnable || props.task.status!=='submitted' || !props.task.version ||
    reassess.value || pendingReceipt.value || props.task.reason==='已关联修订任务') return
  const workspace=deliveryWorkspace(state.value,me,props.chat,props.project)
  const grant=currentGrant(props.project)
  if (workspace && grant) return {...grant,target:displayDirectory(workspace,grant.directory)}
})
const autoDelivery=computed(()=>reviewGrant.value?.available ? reviewGrant.value : undefined)
const reply=ref('')
const replyEditor=ref<HTMLTextAreaElement>()
const research=ref<HTMLDetailsElement>()
const replying=ref(false)
const replyError=ref('')
const replyOp=operationId()
const repliedVersion=ref('')
const replyVersion=computed(()=>supplement.value ? props.task.pauseId : props.task.version)
const awaitingUpdate=computed(()=>!!repliedVersion.value && (needsInput.value || props.task.status==='submitted') &&
  replyVersion.value===repliedVersion.value)
const canReply=computed(()=>mode.value==='preview' && props.runnable && !awaitingUpdate.value &&
  state.value.activeId===props.chat.id && state.value.session?.accountId===me &&
  canReplyToTask(state.value,props.chat,props.project,props.task))
// A poll may replace the candidate while the owner is typing. Bind the draft to the version they saw.
const replyScope=computed(()=>JSON.stringify([props.chat.id,props.chat.revision,props.task.id,props.task.status,replyVersion.value,props.task.assigneeId]))
const replyBasis=ref('')
const changedReply=computed(()=>!!replyBasis.value && replyBasis.value!==replyScope.value)
const hasDraft=computed(()=>!!reply.value.trim())
const reviewingReply=computed(()=>busy.value || awaitingUpdate.value || (canReply.value && hasDraft.value))
const canSendReply=computed(()=>canReply.value && !busy.value && state.value.online && !changedReply.value && hasDraft.value && reply.value.length<=8000)
const canResearch=computed(()=>needsInput.value && canReply.value && !changedReply.value &&
  activeModel(state.value.settings?.model,'chat')?.provider==='codex')
function withResult(result:string) {
  return reply.value+(reply.value && !reply.value.endsWith('\n') ? '\n' : '')+result
}
async function fillResult(result:string) {
  if (!canResearch.value || busy.value || !result.trim() || withResult(result).length>8000) return
  reply.value=withResult(result)
  if (research.value) research.value.open=false
  await nextTick()
  replyEditor.value?.focus()
  replyEditor.value?.setSelectionRange(reply.value.length,reply.value.length)
}
watch(reply,value=>{
  if (!value.trim()) replyBasis.value=''
  else if (!replyBasis.value) replyBasis.value=replyScope.value
  replyError.value=''
}, {flush:'sync'})
async function sendReply() {
  if (!canSendReply.value) return
  const input={conversationId:props.chat.id,taskId:props.task.id,version:replyVersion.value!,
    expectedAssigneeId:props.task.assigneeId,text:reply.value}
  replyError.value=error.value=''
  replying.value=busy.value=true
  try {
    const out=await command('project.reply',{...input,requestId:replyOp.for(input)})
    if (!out || typeof out!=='object' || !('taskId' in out) || typeof out.taskId!=='string' || !out.taskId) {
      throw new Error('尚未收到任务回复回执，请先核对任务状态。')
    }
    if (state.value.activeId!==input.conversationId || state.value.session?.accountId!==me || props.task.id!==input.taskId) return
    replyOp.clear()
    reply.value=''
    repliedVersion.value=input.version
    if (out.taskId!==input.taskId) emit('select',out.taskId)
    notify('回复已发送，已交给原执行者继续处理')
  } catch (e) { replyError.value=errorText(e) }
  finally { replying.value=busy.value=false }
}
const op=operationId()
const abandonedVersion=ref<string>()
const abandonment=computed(()=>managed.value
  ? '已放弃本次文件写入，结果未知。请先核对工作区文件。任务成果仍可查看。'
  : '原交付已放弃，写入结果未知。原请求不能再用，请先核对文件再发起新交付。')
function reportAbandoned(version:string) {
  op.clear()
  error.value=''
  abandonedVersion.value=version
  notify(abandonment.value)
}
function change(next: typeof mode.value) {
  mode.value=next
  version.value=props.task.version
  fileTarget.value=fileScope.value
  error.value=''
  if(next==='revise') { text.value=props.task.text || ''; corrected.value=false }
  if(next==='deliver') {
    if (props.task.revisionDecision) {
      const code=props.task.id.replace(/[^A-Za-z0-9_-]/g,'').slice(-8) || 'task'
      const revision=version.value && /^v\d+$/.test(version.value) ? version.value : '版本'
      filename.value='修订稿-'+code+'-'+revision+'.md'
    } else {
      filename.value=Array.from(props.task.title.trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g,'-')).slice(0,40).join('')+'-'+(version.value || '版本')+'.md'
    }
    backup.value=false
  }
}
async function run(kind:'accept'|'pause'|'resume'|'retry'|'retryReview'|'revise'|'deliver'|'backup'|'reconcile') {
  if(!writable.value)return
  if(kind==='accept' && managed.value || kind==='retryReview' && (!canRetryReview.value || !state.value.online))return
  if(kind==='deliver' && (mode.value!=='deliver' || !canExport.value) ||
    kind==='backup' && (mode.value!=='backup' || !canBackup.value))return
  if(modelRequired.value && (kind==='resume' || kind==='retry'))return
  if(pendingReceipt.value !== (kind==='reconcile'))return
  const grant=kind==='accept' && autoDelivery.value
  const input={conversationId:props.chat.id,taskId:props.task.id,version:props.task.version,
    ...(grant && {deliveryGrantId:grant.id}),
    ...((kind==='resume' || kind==='retry') && {pauseId:props.task.pauseId}),
    ...(kind==='revise' && {text:text.value, ...(corrected.value && {corrected:true})}),
    ...(kind==='deliver' && {filename:filename.value.trim(),backup:!managed.value && backup.value})}
  error.value=''
  busy.value=true
  try {
    const out=await command('project.'+kind,{...input,requestId:op.for([kind,input])})
    op.clear()
    if (['revise','retry','resume'].includes(kind) && out && typeof out==='object' && 'taskId' in out &&
      typeof out.taskId==='string' && out.taskId!==props.task.id) emit('select',out.taskId)
    change('preview')
    if (kind==='reconcile' && out && typeof out==='object' && 'status' in out && out.status==='abandoned') {
      reportAbandoned(input.version || '')
      return
    }
    if (kind==='deliver' && managed.value) {
      if (state.value.activeId!==input.conversationId || state.value.session?.accountId!==me) return
      const latest=state.value.projects.find(p=>p.conversationId===input.conversationId)?.tasks.find(t=>t.id===input.taskId)
      if (verifiedExport(out,latest,input.version,input.filename)) notify('已另存到工作区')
      else notify('尚未核实文件写入结果，请刷新并查看任务详情','error')
      return
    }
    if (grant) {
      if (state.value.activeId!==input.conversationId || state.value.session?.accountId!==me) return
      const latest=state.value.projects.find(p=>p.conversationId===input.conversationId)?.tasks.find(t=>t.id===input.taskId)
      if (verifiedDelivery(out,latest,input.version,grant)) notify('已验收并写入本机正式目录')
      else if (latest?.reason==='原交付待核对') notify('写入结果待核对，请核对原交付','error')
      else if (latest?.version===input.version && latest?.status==='accepted' && latest.reason==='自动交付未完成，请核对后手动交付') notify(latest.reason,'error')
      else notify('尚未核实自动交付结果，请查看任务状态','error')
      return
    }
    notify(({accept:'已验收，尚未写入正式目录',pause:'暂停请求已提交',resume:'已请求继续任务',retry:'已请求重试',
      retryReview:'已请求 AI 管理员重新验收',revise:managed.value?'修订稿已交给 AI 管理员验收':'已提交修订稿，请重新验收',
      deliver:'已写入本地正式目录',backup:'已提交备份请求，请核实备份状态',
      reconcile:managed.value?'已核对本次写入，请查看任务状态':'已核对原交付，请查看任务状态'})[kind])
  } catch(e) {error.value=errorText(e)}
  finally {busy.value=false}
}
const confirmExit=ref(false)
function leave() {
  if(mode.value==='revise' && text.value!==props.task.text || hasDraft.value) confirmExit.value=true
  else emit('close')
}
</script>
<template>
  <Sheet :title="mode==='revise'?'编辑修订稿':mode==='deliver'?(managed?'另存到工作区':'确认正式交付'):mode==='backup'?'单独备份':'任务详情'" :width="660" :busy="busy" @close="leave">
    <div class="m-form">
      <div class="m-row choice task-state">
        <span class="m-tag">{{ taskStatusLabel(task,project) }}</span>
        <span class="m-muted m-wrap">{{ nameFor(state,task.assigneeId) }}</span>
        <span v-if="task.version && !needsInput" class="m-tag">{{ task.version }}</span>
        <button v-if="mode==='preview'" class="m-text flow-link" type="button" aria-label="任务规划图" @click="planOpen=true"><GitFork :size="16"/><span><span class="prefix">任务</span>规划图</span></button>
        <button v-if="flowScope" class="m-text" type="button" aria-label="执行流程" @click="flowOpen=true"><Workflow :size="16"/>执行流程</button>
      </div>
      <h3 class="m-wrap">{{ heading }}</h3>
      <section v-if="review" class="review" :class="{blocked:review.state==='blocked'}" role="status" aria-label="AI 管理员验收记录">
        <strong class="m-wrap">AI 管理员<template v-if="manager && manager!=='AI 管理员'"> · {{ manager }}</template><template v-if="review.attempt>0"> · 第 {{ review.attempt }} 次验收</template></strong>
        <p v-if="review.reason && (!question || review.reason!==task.text)" class="m-wrap">{{ review.reason }}</p>
        <p v-if="review.state==='revising'">已将 {{ review.version }} 退回原执行者补做。</p>
        <p v-else-if="review.state==='pending' || review.state==='reviewing'">由本群管理员核对任务要求和成果，通过后自动交付。</p>
        <p v-else-if="canRetryReview">重新验收只请求管理员再次判断当前版本。</p>
      </section>
      <TaskReconnect v-if="task.reconnecting || task.thinking" :chat="chat" :project="project" :task="task"/>
      <details v-if="mode==='preview' && delivered && mcpRequests.length" class="install-history">
        <summary>工具与技能安装记录 · {{ mcpRequests.length }} 项</summary>
        <McpRequests :requests="mcpRequests" :manage="false"/>
      </details>
      <McpRequests v-else-if="mode==='preview' && mcpRequests.length" :requests="mcpRequests" :manage="!reviewingReply && !hasDraft"/>
      <section v-if="needsInput" class="question">
        <strong v-if="review?.state==='awaitingReply'">AI 管理员需要你补充信息</strong>
        <strong v-else>{{ nameFor(state,task.assigneeId) }} {{ question?'想确认':'需要补充信息' }}</strong>
        <p v-if="question" class="m-wrap" aria-label="待补充问题">{{ task.text }}</p>
        <p v-else class="m-wrap" aria-label="受阻原因">{{ task.reason }}</p>
        <p v-if="!canReply && !replying && !awaitingUpdate && !selectionRequired" class="m-muted">请由群主在有调度权限的设备上核对并回复。</p>
      </section>
      <details v-if="canResearch && !busy" :key="replyScope" ref="research" class="research">
        <summary>联网查资料</summary>
        <CodexSearch :state="state" :command="command">
          <template #result="{text:result}">
            <p v-if="withResult(result).length>8000" class="m-tip">加上查询结果会超过 8000 字，请复制需要的部分。</p>
            <div v-else class="m-row fill">
              <button type="button" class="m-btn accent" :disabled="!result.trim()" @click="fillResult(result)">填入任务回复</button>
              <span class="m-muted">保留已有文字，核对后再发送。</span>
            </div>
          </template>
        </CodexSearch>
      </details>
      <section v-if="task.revisionDecision" class="ruling">
        <h4>本轮裁定</h4>
        <p class="m-wrap">{{ task.revisionDecision }}</p>
        <details class="history">
          <summary>原始派工</summary>
          <p class="m-muted m-wrap">{{ task.title }}</p>
        </details>
      </section>
      <div v-if="modelRequired" class="m-tip" role="status">
        <p>本机无法核实原模型或服务。请由本人重新选择模型并确认绑定，任务不会自动使用岗位默认模型。</p>
        <button v-if="canChooseModel" class="m-text" @click="modelOpen=true"><Bot :size="15"/>重新选择任务模型</button>
        <template v-else-if="canEditModel">
          <p>请先连接 API 或本机 Codex，并启用日常对话岗位，再回到任务详情确认绑定。</p>
          <button class="m-text" @click="settings('roles')">前往岗位设置</button>
        </template>
      </div>
      <p v-if="task.promptSelectionRequired && canEditPrompts" class="m-tip" role="status">本机无法匹配原提示词。请在「本任务提示词」中选择本机版本后再生成。</p>
      <div v-if="taskModel || (!modelRequired && canChooseModel) || canEditPrompts" class="m-row choice">
        <span v-if="taskModel" class="m-muted m-grow m-wrap">任务模型 · {{ modelName(taskModel.provider ?? state.settings?.model.provider,taskModel.model) }} · 推理{{ levels[taskModel.effort] || taskModel.effort }}</span>
        <button v-if="!modelRequired && canChooseModel" class="m-text" @click="modelOpen=true"><Bot :size="15"/>更换本任务模型</button>
        <TaskPrompts v-if="canEditPrompts" :conversation-id="chat.id" :task="task" :heading="heading"/>
      </div>
      <p v-if="reason && !supplement" class="m-tip">{{ reason }}</p>
      <AbandonCreate v-if="mode==='preview'" :conversation-id="chat.id" :task="task"
        :managed="managed" :writable="writable && pendingReceipt && chat.ownerId===me && !chat.asAgentId" @abandoned="reportAbandoned"/>
      <p v-if="abandonedVersion && abandonedVersion===task.version && !pendingReceipt && (task.status==='accepted' || delivered)"
        role="status" class="m-tip">{{ abandonment }}</p>
      <MemoryImpact v-if="!question" :task="task" :project="project" :navigable="mode==='preview' && !busy" @select="emit('select',$event)"/>
      <div v-if="task.dependsOn.length" class="dependencies">
        <span class="m-muted">前置任务</span>
        <span class="m-wrap" v-for="id in task.dependsOn" :key="id">{{ project.tasks.find(t=>t.id===id)?.title || '待核实的依赖' }}</span>
      </div>
      <TaskWaits v-if="mode==='preview' && !question" :conversation-id="chat.id" :task="task" :writable="writable && !pendingReceipt && !lastWaitBlocked"
        @select="emit('select',$event)"/>
      <ReassignTask v-if="mode==='preview' && !question" :chat="chat" :project="project" :task="task"
        :writable="writable && !pendingReceipt && !external"/>
      <template v-if="mode==='revise'">
        <label class="m-label">新版本正文<textarea v-model="text" class="m-input" rows="12" data-focus maxlength="4000000"></textarea></label>
        <label class="m-check"><input type="checkbox" v-model="corrected">原做法有误，漏做或做错了原要求</label>
        <p class="m-muted">新增或变更需求时无需勾选。仅勾选后为原做法记一次失败。</p>
        <p class="m-muted" v-if="managed">保留原版本，修订稿由本群 AI 管理员重新验收。</p>
        <p class="m-muted" v-else-if="reassess">请对照最新项目记忆和前置成果核对内容。若仍符合要求，可保留原文，提交新版本重新验收。</p>
        <p class="m-muted" v-else>保留原交付版本，修订后重新验收。</p>
      </template>
      <template v-else-if="task.text && !needsInput">
        <ModelMessage class="preview" tabindex="0" :aria-label="delivered?'任务成果正文':'候选稿正文'" :text="task.text"/>
        <p v-if="external" class="m-muted">本次由外部智能体协作完成。需要返工时请由原派工方重新委托。</p>
      </template>
      <p v-if="task.path?.trim()" class="m-muted m-wrap">{{ managed?'工作区文件':'正式文件' }} · {{ task.path }}</p>
      <p v-else-if="delivered && !pendingReceipt && mode==='preview'" class="m-muted">成果可在任务中查看，尚无工作区文件记录。</p>
      <div v-if="autoDelivery" class="m-tip" role="status">
        <p class="m-wrap">验收后自动新建 .{{ autoDelivery.type }} 文件 · {{ autoDelivery.target }}</p>
        <p>不覆盖、不外发、不备份。可在「本群交付」撤销授权。</p>
      </div>
      <p v-else-if="reviewGrant" class="m-tip" role="status">原授权目录不可用，{{ managed?'已暂停自动保存':'本次仅验收' }}。请在「本群交付」核对或撤销授权。</p>
      <template v-if="mode==='deliver'">
        <div class="m-muted m-wrap">写入目录 · {{ path }}</div>
        <label class="m-label">新文件名
          <input class="m-input" maxlength="180" autocomplete="off" v-model="filename" required data-focus :disabled="busy">
        </label>
        <label v-if="!managed" class="m-check"><input type="checkbox" v-model="backup" :disabled="busy">同时单独备份本次正式成果</label>
        <p v-if="managed" class="m-muted">仅在本机新建 .md 或 .txt 文件，保留已有文件。保存后可单独备份。</p>
        <p v-else class="m-tip">仅支持 .md 或 .txt，新建文件保留旧版。请核对当前验收版本与目标目录。</p>
      </template>
      <p v-if="mode==='backup'" class="m-tip">{{state.standalone?'在本机的单机版数据目录中另存一份。该副本和原件可能在同一台设备上。':'将这次已交付的文件备份至协作服务。工作区中的其他文件保留在本机。'}}</p>
      <details v-if="mode==='preview' && task.history?.length" class="history">
        <summary>历次交付（{{ task.history.length }}）</summary>
        <p v-for="h in task.history" :key="h.version+h.path" class="m-muted m-wrap">{{ h.version }} · {{ h.path }}</p>
      </details>
      <TemporaryCopies v-if="mode==='preview' && !busy && !external && !question" :chat="chat" :project="project"
        :task="task" :writable="writable && !pendingReceipt"/>
      <p v-if="stale" class="m-error">{{ managed?'任务版本或文件位置已变化':'候选版本已变化' }}，请返回详情重新核对。</p>
      <p v-if="error" role="alert" class="m-error">{{ error }}</p>
    </div>
    <template #footer>
      <form v-if="!confirmExit && (canReply || replying)" class="task-reply" @submit.prevent="sendReply">
        <div class="m-row">
          <strong>任务回复</strong>
          <span v-if="needsInput" class="m-muted m-wrap">仅交给 {{ nameFor(state,task.assigneeId) }} 继续处理，结果在任务里查看。</span>
          <span v-else class="m-muted m-wrap">保留原稿，交给 {{ nameFor(state,task.assigneeId) }} 继续处理。</span>
        </div>
        <div class="m-row">
          <textarea ref="replyEditor" v-model="reply" class="m-input m-grow" aria-label="任务回复" rows="2" maxlength="8000"
            :data-focus="needsInput ? '' : undefined" :placeholder="needsInput?'输入回答或补充信息':'回答问题或补充修改要求'" :disabled="busy"></textarea>
          <button type="submit" class="m-primary" :disabled="!canSendReply">
            <Send :size="15"/>{{ replying?'发送中…':'发送回复' }}
          </button>
        </div>
        <p v-if="!busy && changedReply" class="m-tip" role="alert">任务版本、执行者或群成员已变化，请重新核对。
          <button type="button" class="m-link" @click="replyBasis=replyScope">确认用于当前版本</button>
        </p>
        <p v-else-if="replyError" class="m-error" role="alert">{{ replyError }}</p>
        <p v-else-if="!state.online" class="m-muted">联网后才能发送回复。</p>
      </form>
      <p v-if="repliedVersion && mode==='preview' && (awaitingUpdate || ['assigned','running','waiting'].includes(task.status))"
        class="reply-result" role="status">回复已发送，已交给原执行者继续处理。</p>
      <div class="m-end" v-if="confirmExit">
        <span>{{ hasDraft?'放弃尚未发送的回复？':'放弃尚未提交的修订？' }}</span>
        <button class="m-btn" @click="confirmExit=false">继续编辑</button>
        <button class="m-danger" @click="emit('close')">{{ hasDraft?'放弃回复':'放弃修订' }}</button>
      </div>
      <div class="m-end" v-else-if="mode!=='preview'">
        <button class="m-btn" :disabled="busy" @click="change('preview')">取消</button>
        <button v-if="mode==='revise'" class="m-primary" :disabled="!writable || !text.trim() || (!reassess && text===task.text)" @click="run('revise')">
          <Check :size="16"/>{{ reassess && text===task.text?'已核对，保留原文提交':'保存修订稿' }}
        </button>
        <button v-if="mode==='deliver'" class="m-primary" :disabled="!writable || !/\.(md|txt)$/i.test(filename.trim()) || /[\\/:*?&quot;&lt;&gt;|]/.test(filename)"
          @click="run('deliver')"><FolderCheck :size="16"/>确认写入</button>
        <button v-if="mode==='backup'" class="m-primary" :disabled="!writable" @click="run('backup')"><CloudUpload :size="16"/>确认备份</button>
      </div>
      <div class="m-end" v-else>
        <button class="m-btn" @click="leave" :disabled="busy">关闭</button>
        <button v-if="runnable && !question && pendingReceipt" class="m-primary" :disabled="busy" @click="run('reconcile')"><FolderCheck :size="16"/>{{ managed?'核对文件写入':'核对原交付' }}</button>
        <template v-else-if="runnable && !question && task.reason!=='已关联修订任务'">
          <button v-if="canRevise" class="m-btn" :disabled="reviewingReply" @click="change('revise')"><FilePenLine :size="16"/>修订</button>
          <button v-if="!managed && task.status==='submitted' && !reassess" :key="autoDelivery?.id" :disabled="reviewingReply" class="m-primary"
            @click="run('accept')"><CircleCheck :size="16"/>{{ autoDelivery?'验收并交付':'验收通过' }}</button>
          <button v-if="canRetryReview" class="m-primary" :disabled="busy || !state.online" @click="run('retryReview')"><RotateCcw :size="16"/>重新验收</button>
          <button v-if="canExport" :disabled="busy" :class="managed?'m-btn':'m-primary'" @click="change('deliver')"><FolderCheck :size="16"/>{{ managed?'另存到工作区':'正式交付' }}</button>
          <button v-if="canBackup" class="m-btn" :disabled="busy" @click="change('backup')"><CloudUpload :size="16"/>单独备份</button>
          <button v-if="['waiting','running','assigned'].includes(task.status)" class="m-btn" :disabled="busy" @click="run('pause')"><Pause :size="16"/>暂停</button>
          <button v-if="task.status==='paused' && !task.waits?.length" class="m-primary" :disabled="busy || selectionRequired" @click="run('resume')"><Play :size="16"/>继续任务</button>
          <button v-if="task.status==='failed' && !task.waits?.length" :class="supplement?'m-btn':'m-primary'" :disabled="reviewingReply || selectionRequired || hasDraft" @click="run('retry')"><RotateCcw :size="16"/>重试</button>
        </template>
      </div>
    </template>
  </Sheet>
  <TaskPlan v-if="planOpen" :task="task" :project="project" @close="planOpen=false"/>
  <TaskFlow v-if="flowOpen && flowScope" :key="flowScope" :chat="chat" :task="task" :project="project" :heading="heading" @close="flowOpen=false"/>
  <Sheet v-if="modelOpen" title="当前任务的模型与推理强度" :busy="changingModel" @close="modelOpen=false">
    <TaskModel :state="state" :command="command" :task="task" :conversation-id="chat.id"
      @busy="changingModel=$event" @close="modelOpen=false"/>
  </Sheet>
</template>
<style scoped>
.preview { border:1px solid var(--line); background:#fafcfc; border-radius:11px; padding:17px; line-height:1.8; max-height:39vh; overflow:auto; }
.review { display:grid; gap:5px; background:var(--soft); padding:12px 14px; border-radius:11px; font-size:13px; }
.review strong { color:var(--accent-hover); }
.review.blocked { background:#fff7df; }
.review.blocked strong { color:#916120; }
.question { display:grid; gap:7px; padding:14px; background:var(--tint); border-radius:11px; }
.question strong { color:var(--accent-hover); font-size:13px; overflow-wrap:anywhere; }
.research { min-width:0; }
.research summary { font-weight:500; color:var(--accent-hover); }
.research :deep(.mf-form) { margin-top:10px; gap:9px; }
.research :deep(.mf-field) { display:grid; gap:6px; }
.research :deep(textarea) { width:100%; min-width:0; border:1px solid var(--line); border-radius:8px; padding:7px 10px; resize:vertical; }
.research :deep(.mf-row),.research :deep(.mf-block) { padding:8px; }
.research :deep(.result) { max-height:22vh; overflow:auto; }
.fill { flex-wrap:wrap; }
.task-reply { display:grid; gap:7px; margin-bottom:12px; }
.task-reply strong { flex:none; }
.task-reply .m-input { padding-block:6px; max-height:20vh; }
.reply-result { color:var(--accent-hover); margin-bottom:10px; }
.dependencies { display:grid; gap:4px; font-size:13px; }
.ruling { display:grid; gap:8px; padding-left:12px; border-left:3px solid var(--accent); font-size:14px; }
.install-history summary { font-size:13px; color:var(--accent-hover); }
.install-history[open] summary { margin-bottom:10px; }
.history { font-size:13px; color:var(--accent); }
.history p { margin-top:5px; }
.choice { flex-wrap:wrap; }
.flow-link { margin-left:auto; }
@media (max-width: 420px) {
  .task-state { gap:6px; font-size:13px; }
  .task-state button { font-size:13px; padding-inline:1px; }
  .task-state button svg,.task-state .prefix { display:none; }
}
summary { cursor:pointer; }
</style>
