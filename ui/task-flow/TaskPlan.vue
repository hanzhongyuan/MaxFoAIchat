<script setup lang="ts">
import { computed, ref } from 'vue'
import { Check, ChevronRight, CornerUpLeft, GitBranch, History } from 'lucide-vue-next'
import type { ProjectView, TaskView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { dateLabel, nameFor, taskReason, taskReview, taskStatusLabel, timeOfDay } from '../view.ts'
import Sheet from '../components/Sheet.vue'
import { progress } from './plan.ts'

const props=defineProps<{project:ProjectView,task:TaskView}>()
defineEmits<{close:[]}>()
const {state}=useDesk()
const selected=ref(props.task.id)
const tasks=computed(()=>new Map(props.project.tasks.map(row=>[row.id,row])))
const current=computed(()=>tasks.value.get(selected.value)??props.task)
const plan=computed(()=>props.project.progressPending?undefined:current.value.plan)
const phases=computed(()=>progress(current.value,props.project))
const reason=computed(()=>taskReason(current.value,props.project)||taskReview(current.value)?.reason||
  current.value.blockers?.join('、'))
const sides=computed(()=>[
  {key:'before',name:'前置任务',ids:current.value.dependsOn},
  {key:'after',name:'后续任务',ids:props.project.tasks.filter(t=>t.dependsOn.includes(current.value.id)).map(t=>t.id)},
].map(side=>({...side,rows:side.ids.map(id=>({id,task:tasks.value.get(id)}))})))
const peers=computed(()=>plan.value?props.project.tasks.filter(t=>t.plan?.id===plan.value?.id)
  .sort((a,b)=>a.plan!.position-b.plan!.position):[])
const changeNames={reassign:'改派',revision:'修订',rework:'返工',goal:'目标调整',cancel:'撤销',plan:'计划审批'}
const planNames={review:'待审批',published:'已发布',retired:'已撤销'}
const agent=(id:string)=>id?nameFor(state.value,id):'待分配'
const stamp=(at:number)=>dateLabel(at)+' '+timeOfDay(at)
</script>

<template>
  <Sheet title="任务规划图" :width="820" @close="$emit('close')">
    <div class="plan">
      <div class="header">
        <span v-if="plan" class="m-muted m-wrap">{{ plan.title }} · {{ planNames[plan.status] }} · 发布时目标 v{{ plan.goalVersion }}</span>
        <span v-else class="m-muted">{{ project.progressPending?'调度端进度未同步，仅显示本机记录':'未记录原计划，仅显示已有的任务信息' }}</span>
        <button v-if="current.id!==task.id" class="m-text" type="button" @click="selected=task.id"><CornerUpLeft :size="14"/>返回原任务</button>
      </div>
      <div class="heading">
        <h3 class="m-wrap">{{ current.title }}</h3>
        <select v-if="peers.length>1" class="m-input" aria-label="切换计划内任务" :value="current.id"
          @change="selected=($event.target as HTMLSelectElement).value">
          <option v-for="peer in peers" :key="peer.id" :value="peer.id">计划第 {{ peer.plan?.position }} 项 · {{ peer.title }}</option>
        </select>
      </div>
      <section class="progress" aria-label="任务进度" aria-live="polite">
        <div class="m-row"><strong class="m-grow m-wrap">{{ phases.title }}</strong>
          <span class="m-muted m-wrap">{{ agent(current.assigneeId) }}</span></div>
        <ol :class="{cancelled:phases.cancelled}">
          <li v-for="(step,i) in phases.steps" :key="i" :class="step.state"
            :aria-current="['active','wait','error'].includes(step.state)?'step':undefined">
            <span><Check v-if="step.state==='done'" aria-label="完成" :size="15"/><template v-else>{{ i+1 }}</template></span>
            {{ step.name }}
          </li>
        </ol>
        <p v-if="reason" class="m-muted m-wrap">{{ reason }}</p>
      </section>
      <section v-if="sides.some(side=>side.rows.length)" class="dependencies" aria-label="任务依赖">
        <h4><GitBranch :size="16"/>任务依赖 <small>点选任务查看其上下游</small></h4>
        <div class="graph">
          <div v-for="side in sides" :key="side.key" :class="['side',side.key]">
            <div v-for="{id,task:linked} in side.rows" :key="id" class="branch">
              <button class="node" type="button" :disabled="!linked" :data-plan-id="id" @click="selected=id">
                <span class="caption">{{ side.name }} · {{ linked?taskStatusLabel(linked,project):'待核实' }}</span>
                <strong class="m-wrap">{{ linked?.title||'缺少任务记录' }}</strong>
              </button>
            </div>
          </div>
          <div class="node focus" :class="{left:sides[0].rows.length,right:sides[1].rows.length}">
            <span class="caption">当前任务 · {{ phases.title }}</span>
            <strong class="m-wrap">{{ current.title }}</strong>
          </div>
        </div>
      </section>
      <section aria-label="规划变更" class="changes">
        <h4><History :size="16"/>规划变更 <small v-if="plan">{{ plan.changes.length }} 条</small></h4>
        <p v-if="!plan" class="m-muted">缺少计划记录，无法还原变更。</p>
        <template v-else>
          <p class="m-muted m-wrap">{{ stamp(plan.publishedAt) }} 建立计划 · 本任务为第 {{ plan.position }} 项，共 {{ plan.size }} 项</p>
          <p v-if="!plan.changes.length" class="m-muted">暂无规划变更</p>
          <article v-for="(change,i) in plan.changes" :key="i">
            <div class="m-row"><strong>{{ changeNames[change.kind] }}</strong>
              <time v-if="change.at!=null" class="m-muted">{{ stamp(change.at) }}</time></div>
            <p v-if="change.from && change.to" class="m-wrap">{{ agent(change.from) }} → {{ agent(change.to) }}</p>
            <p class="m-wrap">{{ change.text }}</p>
          </article>
          <p v-if="current.revisionDecision" class="m-wrap">本轮裁定 · {{ current.revisionDecision }}</p>
          <button v-if="plan.previousTaskId && tasks.has(plan.previousTaskId)" type="button" class="m-text"
            @click="selected=plan.previousTaskId">查看修订前任务<ChevronRight :size="14"/></button>
          <button v-if="plan.successorTaskId && tasks.has(plan.successorTaskId)" type="button" class="m-text"
            @click="selected=plan.successorTaskId">查看修订任务<ChevronRight :size="14"/></button>
        </template>
      </section>
    </div>
  </Sheet>
</template>

<style scoped>
.plan { display:grid; grid-template-columns:minmax(0,1fr); gap:16px; --edge:#88aca8; }
.header,.heading { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
.heading { margin-top:-10px; }
.heading h3 { flex:1 1 260px; font-size:18px; }
select { width:min(100%,218px); font-size:13px; padding:6px 9px; }
h4 { display:flex; align-items:center; gap:8px; margin-bottom:10px; }
h4 svg,.progress strong { color:var(--accent-hover); }
small { color:var(--muted); font-weight:400; font-size:12px; }
.progress { background:var(--soft); border-radius:12px; padding:14px 16px; }
ol { list-style:none; padding:0; display:flex; margin:12px 0 2px; }
li { flex:1; min-width:0; font-size:13px; text-align:center; position:relative; color:#5f7278; }
li span { display:grid; place-items:center; width:25px; height:25px; border:1px solid #bbcacc; background:white; border-radius:50%; margin:0 auto 5px; position:relative; }
li:not(:last-child)::before { content:""; position:absolute; width:calc(100% - 25px); left:calc(50% + 12.5px); top:12px; border-top:1px dashed #aabbbe; }
li.done::before { border-top:2px solid var(--accent); }
li.done,li.active { color:var(--accent-hover); }
li.done span { background:var(--tint); border-color:var(--accent); }
li.wait { color:#885600; }
li.error { color:var(--danger); }
li[aria-current] { font-weight:600; }
li[aria-current] span { background:var(--accent); color:white; border:none; box-shadow:0 0 0 4px #167e731c; }
li.wait span { background:#99630a; box-shadow:0 0 0 4px #99630a1c; }
li.error span { background:var(--danger); box-shadow:0 0 0 4px #bf39411c; }
.cancelled { text-decoration:line-through; }
.progress p { margin-top:10px; }
.graph { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); align-items:center; gap:40px; padding:10px 12px;
  background:radial-gradient(#dfe9e7 1px,transparent 1px) 0 0 / 12px 12px; border:1px solid var(--line); border-radius:12px; }
.before { grid-area:1/1; }
.after { grid-area:1/3; }
.node { padding:10px 12px; display:grid; grid-template-columns:minmax(0,1fr); gap:3px; border-radius:10px; background:white; border:1px solid #cfdfde; text-align:left; width:100%; font-size:13px; }
.node strong { display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
.caption { color:#627578; font-size:12px; }
button.node:hover { border-color:var(--accent); background:var(--soft); }
.focus { position:relative; grid-area:1/2; background:var(--tint); border-color:var(--accent); }
.focus .caption { color:var(--accent-hover); }
.branch { position:relative; padding:6px 0; }
.branch::before,.branch::after,.focus::before,.focus::after { position:absolute; top:50%; pointer-events:none; }
.branch::before { content:""; width:20px; height:50%; border:solid var(--edge); border-width:0 1.5px 0 0; left:100%; }
.branch:not(:first-child):not(:last-child)::before { top:0; height:100%; }
.branch:last-child::before { top:0; }
.branch:only-child::before { display:none; }
.branch::after,.focus.left::before,.focus.right::after { content:""; width:21px; left:100%; border-top:1.5px solid var(--edge); }
.after .branch::before,.after .branch::after,.focus.left::before { left:auto; right:100%; }
.after .branch::before { border-width:0 0 0 1.5px; }
.focus.left .caption::before,.after .node::before { content:""; position:absolute; top:calc(50% - 4px); left:-9px; border:5px solid transparent; border-left:7px solid var(--edge); z-index:1; }
.changes article { margin:10px 0 0 5px; border-left:2px solid #c5dfda; padding:2px 0 2px 14px; font-size:13px; }
.changes p { margin-top:5px; }
@media (max-width:660px) {
  .graph { display:flex; flex-direction:column; gap:0; padding:10px 10px 10px 30px; }
  .side { width:100%; }
  .branch { padding:5px 0; }
  .branch::before,.after .branch::before { width:16px; left:auto; right:100%; border-width:0 0 0 1.5px; display:block; }
  .before .branch::before { top:0; height:100%; }
  .before .branch:first-child::before { top:50%; height:50%; }
  .after .branch::before { top:0; height:100%; }
  .after .branch:last-child::before { height:50%; }
  .branch::after,.after .branch::after { left:auto; right:100%; width:16px; }
  .focus.left::before,.focus.right::after { width:16px; right:100%; left:auto; height:calc(50% + 1px); border-left:1.5px solid var(--edge); }
  .focus.left::before { top:-1px; border-width:0 0 1.5px 1.5px; border-bottom:1.5px solid var(--edge); }
  .progress { padding:12px; }
  li { font-size:12px; }
}
</style>
