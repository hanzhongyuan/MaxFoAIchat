<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { AlertCircle, ArrowRight, Bot, ChevronRight, Clock3, Globe2, LoaderCircle, RefreshCw, Timer, Wrench, Workflow } from 'lucide-vue-next'
import type { Conversation, ProjectView, TaskView } from '../../src/shared/api.ts'
import type { TaskFlowView, TaskFlowNode } from '../../src/shared/task-flow.ts'
import { useDesk } from '../desk.ts'
import { indexMembers, taskStatusLabel } from '../view.ts'
import { actorName } from './actors.ts'
import { coreAgents } from '../../src/shared/system-agents.ts'
import Sheet from '../components/Sheet.vue'
import FlowInspector from './FlowInspector.vue'
import AgentCalls from './AgentCalls.vue'
import { attribution, branches, duration, elapsed, kindLabel, statusLabel, timeline, visibleBranches, type Branch } from './timeline.ts'

const props=defineProps<{chat:Conversation,project:ProjectView,task:TaskView,heading:string,initialActorId?:string,initialSteps?:boolean}>()
const emit=defineEmits<{close:[]}>()
const {command,state}=useDesk()
const view=shallowRef<TaskFlowView>()
const selected=ref('')
const showCalls=ref(!!props.initialActorId && !props.initialSteps)
const actorId=ref(props.initialActorId??'')
const callId=ref('')
function inspectCalls(id=''){
  if(id){
    const call=view.value?.calls?.find(c=>c.id===id)
    if(!call)return
    actorId.value=call.actorId
    callId.value=id
  }
  showCalls.value=true
}
const closed=ref(new Set<string>())
const now=ref(Date.now())
const error=ref(false)
const loading=ref(false)
const list=ref<HTMLElement>()
const side=ref<HTMLElement>()
const screen=window.matchMedia('(max-width: 740px)')
const narrow=ref(screen.matches)
const resize=()=>{narrow.value=screen.matches}
const members=computed(()=>indexMembers(state.value))
const actors=computed(()=>{
  const labels=new Map<string,string>()
  const add=(id:string, fallback?:string)=>{
    if(!labels.has(id))labels.set(id,actorName(state.value,members.value,id,fallback))
  }
  for(const node of view.value?.nodes??[])if(node.actorId)add(node.actorId,node.actor)
  for(const call of view.value?.calls??[])add(call.actorId,call.role&&coreAgents[call.role]?.name)
  if(actorId.value)add(actorId.value)
  return labels
})
// Older events have labels only. Never infer the identity of two same-named agents.
const canFilter=computed(()=>view.value?.nodes.some(n=>n.actorId))
const steps=computed(()=>{
  const nodes=view.value?.nodes??[]
  return canFilter.value&&actorId.value?nodes.filter(n=>n.actorId===actorId.value):nodes
})
const tree=computed(()=>branches(steps.value))
const rows=computed(()=>visibleBranches(tree.value.all,closed.value))
const current=computed(()=>tree.value.map.get(selected.value))
const stats=computed(()=>timeline(steps.value,now.value))
const active=computed(()=>view.value?.nodes.some(n=>n.status==='running')||view.value?.calls?.some(c=>c.status==='running'))
const taskActive=computed(()=>['assigned','running','submitted'].includes(props.task.status))
const focusStep=computed(()=>steps.value.findLast(n=>n.status==='running')??stats.value.longest)
const trouble=computed(()=>steps.value.filter(n=>['revising','blocked','failed','interrupted'].includes(n.status)))
let live=true
let timer:ReturnType<typeof setTimeout>|undefined
let tick:ReturnType<typeof setInterval>|undefined
let foldAll=false
let expandAll=false
let refreshPending=false

function fold(row:Branch){
  if(closed.value.delete(row.node.id))return
  closed.value.add(row.node.id)
  let ancestor=current.value?.parent
  while(ancestor){
    if(ancestor===row){selected.value=row.node.id;break}
    ancestor=ancestor.parent
  }
}
function collapse(close:boolean){
  foldAll=close
  expandAll=!close
  closed.value=new Set(close?tree.value.all.filter(r=>r.children.length).map(r=>r.node.id):[])
  if(close&&current.value?.depth)selected.value=''
}
function select(id:string){
  selected.value=selected.value===id?'':id
  if(side.value)side.value.scrollTop=0
}
async function locate(node:TaskFlowNode){
  showCalls.value=false
  if(!tree.value.map.has(node.id))actorId.value=''
  let ancestor=tree.value.map.get(node.id)?.parent
  while(ancestor){closed.value.delete(ancestor.node.id);ancestor=ancestor.parent}
  selected.value=node.id
  await nextTick()
  const target=list.value?.querySelector<HTMLElement>('[data-flow-id][aria-pressed=true]')
  target?.focus({preventScroll:true})
  target?.scrollIntoView({block:'nearest'})
}
function label(row:Branch){
  const actor=row.node.role==='chat'&&row.parent?.node.actor||attribution(row.node)
  return actor===kindLabel[row.node.kind]||row.node.title.startsWith(actor)?kindLabel[row.node.kind]:actor
}
const position=(n:TaskFlowNode)=>({
  left:100*(n.startedAt-stats.value.first)/Math.max(1,stats.value.total)+'%',
  width:100*(duration(n,now.value)??0)/Math.max(1,stats.value.total)+'%',
})
function schedule(delay:number){
  clearTimeout(timer)
  if(live&&!document.hidden)timer=setTimeout(load,delay)
}
async function load(){
  clearTimeout(timer)
  if(!live||document.hidden)return
  if(loading.value){refreshPending=true;return}
  loading.value=true
  const conversationId=props.chat.id,taskId=props.task.id
  try{
    const value=await command('task.flow',{conversationId,taskId}) as TaskFlowView
    if(!live)return
    if(!value||value.conversationId!==conversationId||value.taskId!==taskId||!Array.isArray(value.nodes))throw new Error()
    if(view.value?.revision!==value.revision || !view.value){
      const previous=tree.value.map
      view.value=value
      if(!expandAll)for(const row of tree.value.all){
        if(!row.children.length||previous.get(row.node.id)?.children.length)continue
        if(foldAll || row.node.kind==='model'||row.depth>=3)closed.value.add(row.node.id)
      }
      if(!current.value)selected.value=''
    }
    now.value=value.now
    error.value=false
  }catch{
    if(live){error.value=true;view.value=undefined;selected.value=''}
  }finally{
    loading.value=false
    if(live){
      if(refreshPending){refreshPending=false;schedule(0)}
      else if(!error.value && (taskActive.value || active.value))schedule(1500)
    }
  }
}
function visibility(){
  clearInterval(tick)
  clearTimeout(timer)
  if(document.hidden)return
  void load()
  tick=setInterval(()=>{if(active.value)now.value=Date.now()},500)
}
watch([()=>props.task.status,()=>props.task.version,()=>props.task.managerReview?.state],()=>schedule(350))
onMounted(()=>{
  screen.addEventListener('change',resize)
  document.addEventListener('visibilitychange',visibility)
  visibility()
})
onBeforeUnmount(()=>{
  live=false
  clearInterval(tick)
  clearTimeout(timer)
  document.removeEventListener('visibilitychange',visibility)
  screen.removeEventListener('change',resize)
})
</script>
<template>
  <Sheet title="执行流程" :width="1060" @close="emit('close')">
    <div class="title m-row">
      <span class="m-tag">{{taskStatusLabel(task,project)}}</span>
      <h3 :title="heading" class="m-clip m-grow">{{ heading }}</h3>
      <button type="button" class="m-icon" title="刷新本机记录" aria-label="刷新本机记录" :disabled="loading" @click="load">
        <RefreshCw :size="16" :class="{'m-spinner':loading}"/>
      </button>
    </div>
    <div class="m-row modes" role="group" aria-label="执行记录视图">
      <button type="button" :aria-pressed="!showCalls" @click="showCalls=false">执行步骤</button>
      <button type="button" :aria-pressed="showCalls" @click="inspectCalls()">智能体与上下文</button>
    </div>
    <div v-if="error" class="empty" role="alert"><AlertCircle/>暂时无法读取本机执行记录
      <button type="button" class="m-btn" @click="load">重试</button>
    </div>
    <div v-else-if="!view" class="empty" role="status"><LoaderCircle class="m-spinner"/>正在读取本机记录</div>
    <AgentCalls v-else-if="showCalls" :view="view" :actors="actors" v-model:actor-id="actorId" v-model:call-id="callId" @locate="locate"/>
    <div v-else-if="!view.nodes.length" class="empty" role="status"><Workflow/>本机暂无这项任务的执行记录
      <small>旧任务的耗时无法补录。{{ taskActive?'新步骤会自动显示。':'' }}</small>
    </div>
    <template v-else>
      <div class="summary">
        <div><Clock3 :size="15"/>记录跨度<strong>{{ elapsed(stats.total) }}</strong></div>
        <div><Bot :size="15"/>模型 {{stats.models.length}} 次<strong>{{ elapsed(stats.modelMs) }}</strong></div>
        <div><Wrench :size="15"/>工具<strong>{{stats.tools.length}} 次</strong></div>
        <div><Globe2 :size="15"/>工具联网 {{stats.requests.length}} 次<strong>{{ elapsed(stats.networkMs) }}</strong></div>
      </div>
      <div class="bar m-row">
        <select v-if="canFilter" v-model="actorId" class="m-input actor-filter" aria-label="筛选执行步骤的智能体"
                @change="selected='';callId=''">
          <option value="">全部步骤</option>
          <option v-for="[id,name] in actors" :key="id" :value="id">{{name}}</option>
        </select>
        <strong>步骤 · {{steps.length}}</strong>
        <span v-if="active" class="live">实时更新</span>
        <div class="m-grow"/>
        <button type="button" class="m-text" @click="collapse(false)">全部展开</button>
        <button type="button" class="m-text" @click="collapse(true)">全部收起</button>
      </div>
      <p v-if="view.truncated" class="m-tip">仅展示本机保留的最近步骤，统计只计入下方记录。</p>
      <p v-if="!steps.length" class="m-tip">没有单独标明这位智能体的步骤，可切回全部步骤查看。</p>
      <div class="layout">
        <div class="tree m-scroll" ref="list" aria-label="执行步骤">
          <div class="scale" aria-hidden="true"><span>步骤与状态</span><span>0<span>{{ elapsed(stats.total) }}</span></span><span>耗时</span></div>
          <template v-for="row of rows" :key="row.node.id">
            <div class="step" :class="[row.node.kind,row.node.status,{picked:selected===row.node.id}]"
                :style="{'--indent':Math.min(row.depth,narrow?3:7)}">
              <button v-if="row.children.length" type="button" class="fold" :aria-expanded="!closed.has(row.node.id)"
                 :aria-label="(closed.has(row.node.id)?'展开 ':'收起 ')+row.node.title" @click="fold(row)">
                <ChevronRight :size="15"/>
              </button>
              <span v-else class="fold dot" aria-hidden="true"/>
              <button type="button" class="line" :data-flow-id="row.node.id" :aria-pressed="selected===row.node.id"
                  :title="row.node.title" @click="select(row.node.id)">
                <span class="name">
                  <span class="m-clip">{{row.node.title}}</span>
                  <small><span class="m-clip">{{label(row)}}</span><span>{{statusLabel[row.node.status]}}</span>
                    <span v-if="row.children.length&&closed.has(row.node.id)">+{{row.children.length}}</span>
                  </small>
                </span>
                <span class="track" aria-hidden="true"><i :class="{mark:row.node.instant}" :style="position(row.node)"/></span>
                <span class="duration">{{row.node.instant?'—':elapsed(duration(row.node,now))}}</span>
              </button>
            </div>
            <FlowInspector v-if="narrow&&current===row" class="inline" :row="row" :now="now"
              :conversation-id="chat.id" :task-id="task.id" :command="command" :calls="view.calls" @inspect="inspectCalls"/>
          </template>
        </div>
        <aside v-if="!narrow" ref="side" class="m-scroll">
          <FlowInspector v-if="current" :row="current" :now="now" :conversation-id="chat.id" :task-id="task.id" :command="command"
            :calls="view.calls" @inspect="inspectCalls"/>
          <div v-else class="guide">
            <h3>执行概览</h3>
            <button v-if="focusStep" type="button" class="jump" @click="locate(focusStep)">
              <span class="m-row"><Timer :size="15"/>{{focusStep.status==='running'?'当前步骤':'耗时最长的模型调用'}}<ArrowRight :size="15"/></span>
              <strong>{{focusStep.title}}</strong>
              <b>{{elapsed(duration(focusStep,now))}}</b>
            </button>
            <div class="detail" v-if="stats.breakdown.length">
              <h4>模型用时中包含</h4>
              <button type="button" v-for="part of stats.breakdown" :key="part.kind" @click="locate(part.target)"
                 :title="'定位耗时最长的一段 · '+part.label">
                <span>{{part.label}}</span><strong>{{elapsed(part.ms)}}</strong><ChevronRight :size="14"/>
              </button>
            </div>
            <template v-if="trouble.length">
              <h4>需留意的步骤 · {{trouble.length}}</h4>
              <button v-for="node of trouble" :key="node.id" type="button" class="issue" @click="locate(node)">
                <span>{{statusLabel[node.status]}}</span> {{node.title}}
              </button>
            </template>
            <p>点箭头展开子步骤，点步骤查看时间和结果。有调用记录的模型步骤还能查看收到的需求和返回内容。</p>
          </div>
        </aside>
      </div>
      <p class="foot">按本机时间排列。父步骤包含子步骤，同类重叠时段只计一次。工具联网只统计工具发出的数据请求。</p>
    </template>
  </Sheet>
</template>
<style scoped>
.title { margin:-4px 0 12px; }
.title h3 { font-size:15px; }
.modes { gap:18px; margin-bottom:12px; border-bottom:1px solid var(--line); }
.modes button { font-size:14px; padding:7px 0; color:var(--muted); border-bottom:2px solid transparent; }
.modes button[aria-pressed=true] { color:var(--accent-hover); border-bottom-color:var(--accent); font-weight:600; }
.empty { min-height:235px; display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; gap:14px; color:var(--muted); }
.empty svg { color:var(--accent); }
.summary { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); padding:12px 0; border-radius:10px; background:#f1f7f6; }
.summary div { display:grid; align-items:center; grid-template-columns:auto 1fr; padding:0 18px; gap:2px 6px; font-size:12px; color:#516963; }
.summary div+div { border-left:1px solid #d6e4e0; }
.summary strong { grid-column:1/-1; font-size:18px; color:var(--ink); font-variant-numeric:tabular-nums; }
.summary svg { color:var(--accent); }
.bar { padding:14px 0 10px; flex-wrap:wrap; }
.actor-filter { width:auto; min-width:0; max-width:min(230px,100%); font-size:13px; }
.bar button { font-size:13px; padding:4px; }
.live { color:var(--accent); font-size:12px; }
.live::before { content:""; display:inline-block; width:6px; height:6px; border-radius:50%; margin:0 5px 2px; background:currentColor; }
.layout { display:grid; grid-template-columns:minmax(0,1.9fr) minmax(260px,1fr); --height:clamp(225px,calc(100dvh - 385px),610px); border-block:1px solid var(--line); }
.tree,aside { min-width:0; height:var(--height); }
.tree { --track:clamp(103px,17vw,195px); --duration:84px; padding-right:7px; scrollbar-gutter:stable; }
aside { border-left:1px solid var(--line); padding:18px 5px 15px 20px; }
.guide { display:grid; gap:14px; font-size:13px; }
.guide p,.foot { color:#63747d; line-height:1.7; }
.guide h3 { font-size:16px; }
.jump { display:grid; gap:6px; width:100%; border-radius:10px; padding:14px; text-align:left; overflow-wrap:anywhere; background:#edf7f3; color:var(--accent-hover); }
.jump .m-row { font-size:12px; }
.jump .m-row svg:last-child { margin-left:auto; }
.jump strong { font-size:15px; color:var(--ink); }
.jump b { font-size:19px; font-weight:600; }
.jump:hover { background:#e1f3ed; }
.detail button { display:flex; align-items:center; gap:4px; width:100%; text-align:left; padding:9px 0; border-bottom:1px solid var(--line); }
.detail strong { margin-left:auto; font-variant-numeric:tabular-nums; white-space:nowrap; }
.detail button:hover { color:var(--accent-hover); }
.issue { text-align:left; border-bottom:1px solid var(--line); padding:0 0 10px; overflow-wrap:anywhere; }
.issue span { color:#934713; padding-right:5px; }
.issue:hover { color:var(--accent-hover); }
.scale,.line { display:grid; grid-template-columns:minmax(0,1fr) var(--track) var(--duration); align-items:center; }
.scale { color:#61727b; font-size:12px; top:0; position:sticky; z-index:1; height:32px; background:white; border-bottom:1px solid var(--line); }
.scale span:first-child { padding-left:10px; }
.scale>span:nth-child(2) { display:flex; justify-content:space-between; gap:3px; }
.scale>span:last-child,.duration { text-align:right; padding-right:7px; }
.step { --color:#688389; --pitch:16px; display:flex; align-items:center; min-width:0; position:relative; padding-left:calc(var(--indent)*var(--pitch)); border-block-end:1px solid #eff3f3; }
.step:hover { background:var(--soft); }
.step.picked { background:var(--tint); border-radius:6px; }
.step.model { --color:#4664b2; }
.step.tool,.step.network { --color:#8961b6; }
.step.review,.step.assignment,.step.delivery,.step.run,.step.result { --color:#168477; }
.step.revising,.step.waiting,.step.retry { --color:#a55e20; }
.step.failed,.step.blocked,.step.interrupted { --color:var(--danger); }
.step.running { --color:#137cb3; }
.line { text-align:left; font-size:13px; min-width:0; flex:1; padding-block:6px; min-height:48px; }
.line:focus-visible,.fold:focus-visible { outline-offset:-2px; border-radius:5px; }
.name { display:grid; gap:1px; padding-right:8px; min-width:0; }
.name small { display:flex; align-items:center; gap:7px; color:#63727b; font-size:11px; }
.name small>span+span { flex:none; }
.running small span+span,.failed small span+span,.blocked small span+span,.revising small span+span { color:var(--color); font-weight:600; }
.track { display:flex; position:relative; height:100%; background:repeating-linear-gradient(to right,#deeaec 0 1px,transparent 1px 25%); border-right:1px solid #deeaec; }
.track i { position:absolute; background:var(--color); height:10px; min-width:3px; border-radius:3px; top:calc(50% - 5px); transform:translateX(-1px); }
.track i.mark { height:7px; min-width:7px; border-radius:1px; transform:translate(-3px,1px) rotate(45deg); }
.running .track i { background:repeating-linear-gradient(110deg,var(--color) 0 5px,#489bd0 5px 8px); }
.duration { font-size:12px; font-variant-numeric:tabular-nums; color:#495f68; }
.fold { flex:none; width:29px; height:30px; display:grid; place-items:center; color:var(--color); position:relative; z-index:0; }
button.fold:hover { background:#e1e9ed; border-radius:7px; }
.fold[aria-expanded=true] svg { transform:rotate(90deg); }
.fold::before { position:absolute; content:""; width:calc(min(1,var(--indent))*var(--pitch)*.6); height:calc(min(1,var(--indent))*31px); border-left:1px solid #ccdadc; border-bottom:1px solid #ccdadc; left:calc(14px - var(--pitch)); bottom:50%; border-bottom-left-radius:5px; }
.dot:after { content:""; height:7px; width:7px; border-radius:50%; background:var(--color); }
.foot { margin-top:11px; font-size:12px; }
.inline { background:var(--soft); padding:14px 10px; }
@media(max-width:740px){
  .layout { display:block; }
  .summary div { padding-inline:10px; }
  .summary strong { font-size:15px; }
  .tree { --track:24%; --duration:76px; padding-right:0; }
  .step { --pitch:12px; }
}
@media(max-width:520px){
  .summary { grid-template-columns:1fr 1fr; row-gap:8px; padding-block:9px; }
  .summary div:nth-child(3) { border:0; }
  .summary strong { font-size:14px; }
  .summary div { font-size:11px; }
  .bar { gap:6px; padding-block:8px; }
  .bar button { padding-inline:2px; }
  .tree { --duration:67px; --track:20%; height:max(215px,calc(100dvh - 402px)); scrollbar-gutter:auto; }
  .scale>span:nth-child(2) { justify-content:end; font-size:0; }
  .scale>span:nth-child(2)>span { white-space:nowrap; font-size:11px; }
  .duration { font-size:11px; padding-right:1px; }
  .live { display:none; }
  .name { padding-right:4px; }
  .step { --pitch:9px; }
  .fold { width:23px; }
  .fold::before { left:calc(10px - var(--pitch)); width:calc(min(1,var(--indent))*4px); }
  .title { margin-bottom:6px; }
}
@media(prefers-reduced-motion:reduce){.m-spinner { animation:none; }}
</style>
