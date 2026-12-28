<script lang="ts">
export interface ProposedStep {
  title:string
  assigneeId?:string
  requiredRole:string
  dependsOn:number[]
}
</script>
<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import type { Agent, Conversation, ProjectView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { efforts } from '../features/model-options.ts'
import { errorText } from '../host.ts'
import { activeModel, planningModelLabel } from '../model-label.ts'

const props=defineProps<{
  chat:Conversation,project:ProjectView,members:Agent[],version:number,onHold?:boolean,keep:number
}>()
const emit=defineEmits<{dismiss:[],adopt:[steps:ProposedStep[],version:number]}>()
const {state,command,me}=useDesk()
const version=props.version
const busy=ref(false)
const error=ref('')
const draft=ref<{steps:ProposedStep[],notes:string[]}>()
const model=computed(()=>planningModelLabel(state.value.settings?.model))
const effort=computed(()=>activeModel(state.value.settings?.model,'planning')?.effort)
const blocked=computed(()=>{
  const {chat,project}=props
  const {online,session,activeId}=state.value
  const control=project.control
  if(version!==props.version || props.onHold)return '项目目标、成员或模型已变化。请收起并重新核对。'
  if(!model.value)return '请在「设置 → 岗位」为任务规划启用真实模型。收起后可手动填写并发布。'
  if(!chat.managerId||!chat.agentIds.includes(chat.managerId)||
    !state.value.agents.some(a=>a.manager&&a.ownerId===me&&a.id===chat.managerId))
    return '本群的 AI 管理员暂不可用。收起后可手动填写并发布。'
  if(!online||!session||session.locked||me!==session.accountId||chat.ownerId!==me||chat.asAgentId||
    activeId!==chat.id||chat.viewerMembershipStale||project.status!=='active'||project.progressPending||
    !control?.canRun||control.paused||control.pending||control.transfer||
    (control.holderId && control.holderId!==session.deviceId))return '请先确认本机已联网并取得本群调度资格。'
  if(!project.goal?.trim())return '请先确认项目目标，或直接填写下方分工。'
})
const tooMany=computed(()=>props.keep+(draft.value?.steps.length??0)>200)
function executor(step:ProposedStep){
  return props.members.find(a=>a.id===step.assigneeId)?.name
}
async function generate(){
  if(blocked.value||busy.value||draft.value)return
  busy.value=true
  error.value=''
  try{
    const result=await command('project.suggestPlan',{
      conversationId:props.chat.id,requestId:crypto.randomUUID(),revision:props.chat.revision,
      goal:props.project.goal,goalVersion:props.project.goalVersion??0,
      catalogRevision:state.value.modelCatalog?.revision,confirmed:true
    }) as {steps:ProposedStep[],notes:string[]}
    await nextTick()
    if(blocked.value)return
    if(!Array.isArray(result?.steps)||!Array.isArray(result?.notes)||result.notes.some(n=>typeof n!=='string')||
      result.steps.some((step,i)=>
      !step||typeof step.title!=='string'||!step.title.trim()||step.title.length>16000||
      typeof step.requiredRole!=='string'||!Array.isArray(step.dependsOn)||
      step.dependsOn.some(n=>!Number.isInteger(n)||n<0||n>=i)))throw new Error('未取得完整的分工建议，请重试或手动填写。')
    draft.value=result
  }catch(e){error.value=errorText(e)}
  finally{busy.value=false}
}
function adopt(){
  if(draft.value?.steps.length&&!blocked.value&&!tooMany.value)emit('adopt',draft.value.steps,version)
}
</script>
<template>
  <section class="proposal" aria-label="AI 分工建议">
    <div class="m-row">
      <strong class="m-grow" aria-live="polite">{{ draft ? '分工建议' : '请 AI 起草' }}</strong>
      <button type="button" class="m-text" @click="emit('dismiss')">{{ draft ? '放弃建议' : '收起' }}</button>
    </div>
    <p v-if="blocked" class="m-tip" role="status">{{ blocked }}</p>
    <template v-else>
      <p class="m-muted m-wrap">任务规划 · {{ model }}<span v-if="effort"> · 强度{{ efforts[effort] }}</span></p>
      <template v-if="!draft">
        <p class="m-wrap">{{ project.goal }}</p>
        <p class="m-muted">AI 管理员将请任务规划岗起草建议。只发送上述目标和本群中你可派工的智能体岗位。确认发布后才会派工。</p>
        <p v-if="error" class="m-error" role="alert">{{ error }}</p>
        <p v-if="busy" role="status">正在起草，可继续手填。收起后将丢弃本次建议。</p>
        <div v-else class="m-end"><button type="button" class="m-btn accent" @click="generate">确认生成</button></div>
      </template>
      <template v-else>
        <p v-for="(note,i) in draft.notes" :key="i" class="m-tip m-wrap">{{ note }}</p>
        <div v-for="(step,i) in draft.steps" :key="i" class="step">
          <strong class="m-wrap">任务 {{ i+1+keep }} · {{ executor(step) || '待选执行者' }}</strong>
          <p class="m-wrap">{{ step.title }}</p>
          <p class="m-muted m-wrap">{{ step.requiredRole }}<span v-if="step.dependsOn.length"> · 等待任务 {{ step.dependsOn.map(n=>n+1+keep).join('、') }}</span></p>
        </div>
        <p v-if="!draft.steps.length" class="m-muted">本次没有可填入的任务。请核对目标或手动填写。</p>
        <p v-else-if="tooMany" class="m-tip">合计超过 200 项，请先减少任务数量。</p>
        <template v-else>
          <p class="m-muted">{{ keep ? '保留已填的 '+keep+' 项，建议将追加到末尾。' : '采用后可继续编辑，尚未派工。' }}</p>
          <div class="m-end">
            <button type="button" class="m-btn accent" @click="adopt">{{keep ? '追加到现有计划' : '采用并填入'}}</button>
          </div>
        </template>
      </template>
    </template>
  </section>
</template>
<style scoped>
.proposal { display:grid; min-width:0; gap:10px; background:var(--soft); border:1px solid var(--line); padding:13px; border-radius:10px; }
.proposal > *, .step { min-width:0; }
.step { display:grid; gap:4px; padding:10px; border:1px solid var(--line); background:white; border-radius:8px; }
</style>
