<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Bot, Check, CircleCheck, CloudUpload, FilePenLine, FolderCheck, Pause, Play, RotateCcw } from 'lucide-vue-next'
import type { Conversation, ProjectView, TaskView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { modelName } from '../model-label.ts'
import { nameFor, taskLabels } from '../view.ts'
import { errorText, operationId } from '../host.ts'
import Sheet from './Sheet.vue'
import TaskReconnect from './TaskReconnect.vue'
import AbandonCreate from '../abandon/AbandonCreate.vue'
import TaskWaits from '../waits/TaskWaits.vue'
import TaskModel from '../features/TaskModel.vue'
import TaskPrompts from '../features/TaskPrompts.vue'
import MemoryImpact from '../impact/MemoryImpact.vue'
import TemporaryCopies from '../temporary/TemporaryCopies.vue'
import ReassignTask from '../reassign/ReassignTask.vue'
import { currentGrant, deliveryWorkspace, displayDirectory, verifiedDelivery } from '../directory-grant/index.ts'

const props=defineProps<{chat:Conversation,project:ProjectView,task:TaskView,heading:string,runnable:boolean}>()
const emit=defineEmits<{close:[],select:[id:string]}>()
const { state,command,notify,me,settings }=useDesk()
const mode=ref<'preview'|'revise'|'deliver'|'backup'>('preview')
const busy=ref(false)
const error=ref('')
const text=ref('')
const corrected=ref(false)
const filename=ref('')
const backup=ref(false)
const version=ref<string>()
const pendingReceipt=computed(()=>props.task.reason==='原交付待核对')
const reassess=computed(()=>props.task.impact?.reaccept || props.task.reason==='项目记忆已变化，请核对并修订' ||
  props.task.reason==='前置成果已修订，请重新核对相关工作')
const stale=computed(()=>mode.value!=='preview' && (props.task.version!==version.value || pendingReceipt.value
  || mode.value==='deliver' && (reassess.value || props.task.status!=='accepted')))
const writable=computed(()=>props.runnable && !stale.value && !busy.value && props.task.reason!=='已关联修订任务')
const external=computed(()=>props.task.reason==='外部协作候选，请核实授权后验收')
const modelOpen=ref(false)
const changingModel=ref(false)
const ownAssignment=computed(()=>writable.value && mode.value==='preview' && !pendingReceipt.value && !external.value
  && props.chat.ownerId===me && !props.chat.asAgentId && props.chat.agentIds.includes(props.task.assigneeId)
  && state.value.agents.some(a=>a.id===props.task.assigneeId && a.ownerId===me && !a.manager))
const canEditModel=computed(()=>ownAssignment.value && ['paused','waiting','assigned','failed'].includes(props.task.status))
const canEditPrompts=computed(()=>{
  const {chat,project,task}=props
  const {online,activeId,session}=state.value
  const {control}=project
  return ownAssignment.value && online && session?.accountId===me && !session.locked && activeId===chat.id
    && ['project','task'].includes(chat.kind) && project.conversationId===chat.id && project.status==='active'
    && control?.canRun && !control.paused && (!control.holderId || control.holderId===session.deviceId)
    && !['accepted','delivered','cancelled'].includes(task.status)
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
const path=computed(()=>state.value.settings?.workspace)
const reviewGrant=computed(()=>{
  if (mode.value!=='preview' || !props.runnable || props.task.status!=='submitted' || !props.task.version ||
    reassess.value || pendingReceipt.value || props.task.reason==='已关联修订任务') return
  const workspace=deliveryWorkspace(state.value,me,props.chat,props.project)
  const grant=currentGrant(props.project)
  if (workspace && grant) return {...grant,target:displayDirectory(workspace,grant.directory)}
})
const autoDelivery=computed(()=>reviewGrant.value?.available ? reviewGrant.value : undefined)
const op=operationId()
const abandonedVersion=ref<string>()
const abandonment='原交付已放弃，写入结果未知。原请求不能再用，请先核对文件再发起新交付。'
function reportAbandoned(version:string) {
  op.clear()
  error.value=''
  abandonedVersion.value=version
  notify(abandonment)
}
function change(next: typeof mode.value) {
  mode.value=next
  version.value=props.task.version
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
async function run(kind:'accept'|'pause'|'resume'|'retry'|'revise'|'deliver'|'backup'|'reconcile') {
  if(!writable.value)return
  if(modelRequired.value && (kind==='resume' || kind==='retry'))return
  if(pendingReceipt.value !== (kind==='reconcile'))return
  const grant=kind==='accept' && autoDelivery.value
  const input={conversationId:props.chat.id,taskId:props.task.id,version:props.task.version,
    ...(grant && {deliveryGrantId:grant.id}),
    ...((kind==='resume' || kind==='retry') && {pauseId:props.task.pauseId}),
    ...(kind==='revise' && {text:text.value, ...(corrected.value && {corrected:true})}),
    ...(kind==='deliver' && {filename:filename.value.trim(),backup:backup.value})}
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
    if (grant) {
      if (state.value.activeId!==input.conversationId || state.value.session?.accountId!==me) return
      const latest=state.value.projects.find(p=>p.conversationId===input.conversationId)?.tasks.find(t=>t.id===input.taskId)
      if (verifiedDelivery(out,latest,input.version,grant)) notify('已验收并写入本机正式目录')
      else if (latest?.reason==='原交付待核对') notify('写入结果待核对，请核对原交付','error')
      else if (latest?.version===input.version && latest?.status==='accepted' && latest.reason==='自动交付未完成，请核对后手动交付') notify(latest.reason,'error')
      else notify('尚未核实自动交付结果，请查看任务状态','error')
      return
    }
    notify(({accept:'已验收，尚未写入正式目录',pause:'暂停请求已提交',resume:'已请求继续任务',retry:'已请求重试',revise:'已提交修订稿，请重新验收',
      deliver:'已写入本地正式目录',backup:'已提交备份请求，请核实备份状态',reconcile:'已核对原交付，请查看任务状态'})[kind])
  } catch(e) {error.value=errorText(e)}
  finally {busy.value=false}
}
const confirmExit=ref(false)
function leave() {
  if(mode.value==='revise' && text.value!==props.task.text) confirmExit.value=true
  else emit('close')
}
</script>
<template>
  <Sheet :title="mode==='revise'?'编辑修订稿':mode==='deliver'?'确认正式交付':mode==='backup'?'单独备份':'任务详情'" :width="660" :busy="busy" @close="leave">
    <div class="m-form">
      <div class="m-row">
        <span class="m-tag">{{ taskLabels[task.status] }}</span>
        <span class="m-muted">{{ nameFor(state,task.assigneeId) }}</span>
        <span v-if="task.version" class="m-tag">{{ task.version }}</span>
      </div>
      <h3 class="m-wrap">{{ heading }}</h3>
      <TaskReconnect v-if="task.reconnecting" :chat="chat" :project="project" :task="task"/>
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
        <span v-if="taskModel" class="m-muted m-grow m-wrap">任务模型 · {{ modelName(state.settings?.model.provider,taskModel.model) }} · 推理{{ levels[taskModel.effort] || taskModel.effort }}</span>
        <button v-if="!modelRequired && canChooseModel" class="m-text" @click="modelOpen=true"><Bot :size="15"/>更换本任务模型</button>
        <TaskPrompts v-if="canEditPrompts" :conversation-id="chat.id" :task="task" :heading="heading"/>
      </div>
      <p v-if="task.reason" class="m-tip">{{ task.reason }}</p>
      <AbandonCreate v-if="mode==='preview'" :conversation-id="chat.id" :task="task"
        :writable="writable && pendingReceipt && chat.ownerId===me && !chat.asAgentId" @abandoned="reportAbandoned"/>
      <p v-if="abandonedVersion && abandonedVersion===task.version && !pendingReceipt && task.status==='accepted'"
        role="status" class="m-tip">{{ abandonment }}</p>
      <MemoryImpact :task="task" :project="project" :navigable="mode==='preview' && !busy" @select="emit('select',$event)"/>
      <div v-if="task.dependsOn.length" class="dependencies">
        <span class="m-muted">前置任务</span>
        <span class="m-wrap" v-for="id in task.dependsOn" :key="id">{{ project.tasks.find(t=>t.id===id)?.title || '待核实的依赖' }}</span>
      </div>
      <TaskWaits v-if="mode==='preview'" :conversation-id="chat.id" :task="task" :writable="writable && !pendingReceipt && !lastWaitBlocked"
        @select="emit('select',$event)"/>
      <ReassignTask v-if="mode==='preview'" :chat="chat" :project="project" :task="task"
        :writable="writable && !pendingReceipt && !external"/>
      <template v-if="mode==='revise'">
        <label class="m-label">新版本正文<textarea v-model="text" class="m-input" rows="12" data-focus maxlength="4000000"></textarea></label>
        <label class="m-check"><input type="checkbox" v-model="corrected">原做法有误，漏做或做错了原要求</label>
        <p class="m-muted">新增或变更需求时无需勾选。仅勾选后为原做法记一次失败。</p>
        <p class="m-muted" v-if="reassess">请对照最新项目记忆和前置成果核对内容。若仍符合要求，可保留原文，提交新版本重新验收。</p>
        <p class="m-muted" v-else>保留原交付版本，修订后重新验收。</p>
      </template>
      <template v-else-if="task.text">
        <p class="preview m-wrap" tabindex="0" aria-label="候选稿正文">{{ task.text }}</p>
        <p v-if="external" class="m-muted">本次由外部智能体协作完成。需要返工时请由原派工方重新委托。</p>
        <p class="m-muted m-wrap" v-if="task.path">正式文件 · {{ task.path }}</p>
      </template>
      <div v-if="autoDelivery" class="m-tip" role="status">
        <p class="m-wrap">验收后自动新建 .{{ autoDelivery.type }} 文件 · {{ autoDelivery.target }}</p>
        <p>不覆盖、不外发、不备份。可在「本群交付」撤销授权。</p>
      </div>
      <p v-else-if="reviewGrant" class="m-tip" role="status">原授权目录不可用，本次仅验收。请在「本群交付」核对或撤销授权。</p>
      <template v-if="mode==='deliver'">
        <div class="m-muted m-wrap">写入目录 · {{ path }}</div>
        <label class="m-label">新文件名
          <input class="m-input" maxlength="180" autocomplete="off" v-model="filename" required data-focus>
        </label>
        <label class="m-check"><input type="checkbox" v-model="backup">同时单独备份本次正式成果</label>
        <p class="m-tip">仅支持 .md 或 .txt，新建文件保留旧版。请核对当前验收版本与目标目录。</p>
      </template>
      <p v-if="mode==='backup'" class="m-tip">将这次已交付的文件备份至协作服务。工作区中的其他文件保留在本机。</p>
      <details v-if="mode==='preview' && task.history?.length" class="history">
        <summary>历次交付（{{ task.history.length }}）</summary>
        <p v-for="h in task.history" :key="h.version+h.path" class="m-muted m-wrap">{{ h.version }} · {{ h.path }}</p>
      </details>
      <TemporaryCopies v-if="mode==='preview' && !busy && !external" :chat="chat" :project="project"
        :task="task" :writable="writable && !pendingReceipt"/>
      <p v-if="stale" class="m-error">候选版本已变化，请返回详情重新核对。</p>
      <p v-if="error" role="alert" class="m-error">{{ error }}</p>
    </div>
    <template #footer>
      <div class="m-end" v-if="confirmExit">
        <span>放弃尚未提交的修订？</span>
        <button class="m-btn" @click="confirmExit=false">继续编辑</button><button class="m-danger" @click="emit('close')">放弃修订</button>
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
        <button class="m-btn" @click="emit('close')" :disabled="busy">关闭</button>
        <button v-if="runnable && pendingReceipt" class="m-primary" :disabled="busy" @click="run('reconcile')"><FolderCheck :size="16"/>核对原交付</button>
        <template v-else-if="runnable && task.reason!=='已关联修订任务'">
          <button v-if="canRevise" class="m-btn" :disabled="busy" @click="change('revise')"><FilePenLine :size="16"/>修订</button>
          <button v-if="task.status==='submitted' && !reassess" :key="autoDelivery?.id" :disabled="busy" class="m-primary"
            @click="run('accept')"><CircleCheck :size="16"/>{{ autoDelivery?'验收并交付':'验收通过' }}</button>
          <button v-if="task.status==='accepted' && !reassess" :disabled="busy" class="m-primary" @click="change('deliver')"><FolderCheck :size="16"/>正式交付</button>
          <button v-if="task.status==='delivered' && task.reason!=='备份已核验'" class="m-btn" :disabled="busy" @click="change('backup')"><CloudUpload :size="16"/>单独备份</button>
          <button v-if="['waiting','running','assigned'].includes(task.status)" class="m-btn" :disabled="busy" @click="run('pause')"><Pause :size="16"/>暂停</button>
          <button v-if="task.status==='paused' && !task.waits?.length" class="m-primary" :disabled="busy || selectionRequired" @click="run('resume')"><Play :size="16"/>继续任务</button>
          <button v-if="task.status==='failed' && !task.waits?.length" class="m-primary" :disabled="busy || selectionRequired" @click="run('retry')"><RotateCcw :size="16"/>重试</button>
        </template>
      </div>
    </template>
  </Sheet>
  <Sheet v-if="modelOpen" title="当前任务的模型与推理强度" :busy="changingModel" @close="modelOpen=false">
    <TaskModel :state="state" :command="command" :task="task" :conversation-id="chat.id"
      @busy="changingModel=$event" @close="modelOpen=false"/>
  </Sheet>
</template>
<style scoped>
.preview { border:1px solid var(--line); background:#fafcfc; border-radius:11px; padding:17px; line-height:1.8; max-height:39vh; overflow:auto; }
.dependencies { display:grid; gap:4px; font-size:13px; }
.ruling { display:grid; gap:8px; padding-left:12px; border-left:3px solid var(--accent); font-size:14px; }
.history { font-size:13px; color:var(--accent); }
.history p { margin-top:5px; }
.choice { flex-wrap:wrap; }
summary { cursor:pointer; }
</style>
