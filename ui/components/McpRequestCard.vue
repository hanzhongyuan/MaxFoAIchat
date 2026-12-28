<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { Check, ChevronDown, ChevronUp, LoaderCircle, Wrench } from 'lucide-vue-next'
import type { Command, Conversation } from '../../src/shared/api.ts'
import type { McpRequest, McpRequestState } from '../../src/shared/mcp-market.ts'
import { errorText } from '../host.ts'
import { skillRequest } from '../mcp-requests.ts'
import { isProject } from '../view.ts'

const props = defineProps<{
  request:McpRequest, command:Command, weatherAccess?:boolean, room?:Conversation, scopeTitle?:string
}>()
const emit = defineEmits<{ updated:[receipt:McpRequest] }>()
const statusLabels:Record<McpRequestState,string> = {
  searching:'正在搜索并比较', pending:'等你确认安装', installing:'正在安装并验证',
  installed:'已安装并验证', rejected:'已拒绝', failed:'安装未完成', cancelled:'已取消', unavailable:'暂无可安装的候选',
}
const scopeNote=useId()
const projectScope=computed(()=>props.room ? isProject(props.room) : !!props.request.taskId)
const directInstall=computed(()=>props.room?.directInstall)
const expanded = ref(props.request.status==='pending' && !props.request.recommended)
const choice = ref('')
const busy = ref(false)
const error = ref('')
const pending = computed(() => props.request.status==='pending')
const working = computed(() => ['searching','installing'].includes(props.request.status))
const recommended = computed(() => props.request.offers.find(o=>o.id===props.request.recommended))
const selected = computed(() => props.request.offers.find(o=>o.id===(pending.value ? choice.value : props.request.selected)) ?? recommended.value)
const skill = computed(() => selected.value ? selected.value.kind==='skill' : skillRequest(props.request))
const region = computed(() => skill.value ? '技能安装申请' : props.request.offers.length ? 'MCP 安装申请' : '工具与技能安装申请')
const grantWeather = ref(false)
const needsWeather = computed(() => !props.weatherAccess && selected.value?.kind==='bundled' && selected.value.id.startsWith('open-meteo'))
watch([()=>selected.value?.id,()=>props.weatherAccess],()=>{grantWeather.value=false})
const label = computed(() => {
  const {status,decision}=props.request
  if (status==='installed' && decision==='timeout') return '已自动安装并验证'
  if (status==='installed' && decision==='scope') return projectScope.value?'已按项目授权安装并验证':'已按对话授权安装并验证'
  return statusLabels[status]
})
const when = computed(() => new Date(props.request.createdAt).toLocaleString('zh-CN',
  {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}))
const remaining = ref(0)
const deadline = computed(() => pending.value ? props.request.deadline : undefined)
const automatic = computed(() => props.request.autoInstall && recommended.value?.automatic && recommended.value.installable)
watch(deadline,(end,_,cleanup)=>{
  if (end===undefined) return
  // Display only. The host independently rechecks eligibility and owns installation.
  const tick = () => { remaining.value=Math.max(0,Math.ceil((end-Date.now())/1000)) }
  tick()
  const timer=window.setInterval(tick,1000)
  cleanup(()=>window.clearInterval(timer))
},{immediate:true})
const countdown = computed(() => [Math.floor(remaining.value/60),remaining.value%60]
  .map(n=>String(n).padStart(2,'0')).join(':'))
watch([()=>props.request.id,()=>props.request.status],()=>{
  expanded.value=pending.value && !recommended.value
  choice.value=''
  grantWeather.value=false
  error.value=''
  busy.value=false
})
async function respond(accept:boolean,always=false) {
  if (!pending.value || busy.value || (accept && !selected.value?.installable)) return
  const id=props.request.id
  const offerId=selected.value?.id
  busy.value=true
  error.value=''
  try {
    const weatherAccess=accept && needsWeather.value && grantWeather.value
    const result=await props.command('mcp.market.respond',{id,accept,...(accept && {offerId}),...(accept && always && {always:true}),
      ...(weatherAccess && {weatherAccess:true})}) as McpRequest
    if (id!==props.request.id) return
    if (!result || result.id!==id) throw new Error('尚未收到处理回执，请先核对安装状态。')
    emit('updated',result)
  } catch (e) {
    if (id===props.request.id && pending.value) error.value=errorText(e)
  } finally {
    if (id===props.request.id) busy.value=false
  }
}
</script>
<template>
  <section class="mcp-card" :class="{pending}" :aria-label="region">
    <div class="top m-row">
      <strong class="m-row"><Wrench :size="14"/>工具管理员</strong>
      <span class="state m-row" role="status">
        <LoaderCircle v-if="working || busy" class="m-spinner" :size="13"/>{{ busy?'正在提交':label }}
      </span>
      <time v-if="!pending || expanded">{{ when }}</time>
    </div>
    <p v-if="scopeTitle" class="meta">{{ scopeTitle }}</p>
    <p class="need"><b>{{ request.actorName }}</b> 需要「{{ request.query }}」</p>
    <p v-if="request.message" :class="{issue:request.status==='failed'}">{{ request.message }}</p>
    <div v-if="selected" class="main">
      <span v-if="pending">{{ selected.id===request.recommended?'推荐':'已选' }} · </span>
      <span v-if="skill" class="m-tag">文本技能</span>
      <b>{{ selected.name }}</b> <span class="meta">{{ selected.version }}</span>
      <p v-if="pending">{{ selected.permission }}</p>
    </div>
    <p v-if="request.reason && (pending || expanded || request.status==='unavailable')">{{ request.reason }}</p>
    <p v-if="request.notice && (pending || expanded || request.status==='unavailable')" class="meta">{{ request.notice }}</p>
    <p v-if="pending && !selected" class="choose">请先选择候选，再确认安装。</p>
    <button v-if="request.offers.length" type="button" class="m-text compare" :aria-expanded="expanded" @click="expanded=!expanded">
      <component :is="expanded ? ChevronUp : ChevronDown" :size="14"/>
      {{ expanded ? '收起详情' : request.offers.length===1 ? (skill?'查看技能详情':'查看工具详情') : '比较 '+request.offers.length+' 个候选' }}
    </button>
    <div v-if="expanded" class="choices m-scroll" :aria-label="skill?'候选技能':'候选工具'">
      <p v-if="request.keyword" class="meta">在线目录关键词 · {{ request.keyword }}</p>
      <div v-for="offer in request.offers" :key="offer.id" class="offer" :class="{selected:offer.id===selected?.id}">
        <div><b>{{ offer.name }}</b> <span class="meta">{{ offer.version }}</span>
          <span v-if="offer.id===request.recommended" class="m-tag">推荐</span></div>
        <p>{{ offer.description }}</p>
        <p>{{ offer.permission }}</p>
        <p class="meta">{{ offer.kind==='skill'?'精选文本技能':offer.kind==='bundled'?'随应用提供':'在线目录' }}<template v-if="offer.source"> · {{ offer.source }}</template></p>
        <p v-if="offer.tools.length" class="meta">工具 · {{ offer.tools.join('、') }}</p>
        <p v-if="offer.note" class="meta">{{ offer.note }}</p>
        <span v-if="!offer.installable" class="manual">需手动接入</span>
        <button v-else-if="pending" type="button" class="m-btn accent m-sm" :disabled="busy || selected?.id===offer.id"
          :aria-label="'选择 '+offer.name" @click="choice=offer.id">
          <Check v-if="selected?.id===offer.id" :size="14"/>{{ selected?.id===offer.id?'已选':'选择此项' }}
        </button>
      </div>
    </div>
    <label v-if="pending && needsWeather" class="m-check">
      <input v-model="grantWeather" type="checkbox" :disabled="busy">
      允许天气工具向 Open-Meteo 发送待查城市或坐标，免费接口仅限非商业用途
    </label>
    <p v-if="pending && needsWeather" class="meta">
      {{ grantWeather ? '同意后本机天气工具均可联网查询。' : '未勾选只安装，可在 MCP 管理授权。' }}
    </p>
    <p v-if="request.status==='installed' && needsWeather" class="meta">
      仅安装不会开启联网查询。可在「设置 → MCP 管理」授权。
    </p>
    <template v-if="pending">
      <div v-if="deadline!==undefined" class="automatic">
        <template v-if="remaining>0">
          剩余 <span role="timer" aria-live="off">{{ countdown }}</span> ·
          <template v-if="automatic">超时将自动安装{{ selected?.id===request.recommended?'推荐项':'「'+recommended?.name+'」' }}</template>
          <template v-else>超时取消，不会自动安装</template>
        </template>
        <template v-else>已到时，正在核对安装状态…</template>
      </div>
      <p v-else class="meta">需你确认才会安装。</p>
      <p v-if="directInstall===false" :id="scopeNote" class="meta">一直允许后，本机将在{{ projectScope?'本项目及其小群':'本次对话' }}立即安装符合条件的工具和技能，含待确认项。</p>
      <div class="decide m-row">
        <button v-if="directInstall===false" type="button" class="m-text always" :disabled="busy || !selected?.installable" :aria-describedby="scopeNote"
          @click="respond(true,true)">{{ projectScope?'本项目一直允许':'本次对话一直允许' }}</button>
        <button type="button" class="m-btn" :disabled="busy" @click="respond(false)">拒绝</button>
        <button type="button" class="m-primary" :disabled="busy || !selected?.installable" @click="respond(true)">
          同意安装<template v-if="choice && selected?.id!==request.recommended">「{{ selected?.name }}」</template>
        </button>
      </div>
    </template>
    <p v-if="directInstall && (pending || request.status==='installed')" class="meta">
      本机已允许{{ projectScope?'本项目及其小群':'本次对话' }}直接安装符合条件的工具和技能。可在{{ projectScope?'群信息':'会话设置' }}中关闭。
    </p>
    <p v-if="error" class="m-error" role="alert">{{ error }}</p>
  </section>
</template>
<style scoped>
.mcp-card { display:grid; grid-template-columns:minmax(0,1fr); min-width:0; gap:5px; padding:12px 14px;
  border:1px solid var(--line); border-radius:12px; background:white; font-size:13px; overflow-wrap:anywhere; }
.mcp-card.pending { border-color:#b9ded6; }
.top { gap:3px 9px; flex-wrap:wrap; color:var(--accent-hover); }
.top strong,.state { gap:5px; }
.state,.meta,time,.manual { font-size:12px; color:#5e7079; }
time { margin-left:auto; }
.need { margin-top:1px; }
.main { background:var(--soft); padding:7px 10px; border-radius:8px; }
.main p { margin-top:3px; }
.pending .main { background:#edf8f5; }
.issue { color:var(--danger); }
.compare { justify-self:start; padding-left:0; }
.choices { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; max-height:min(340px,42vh); }
.offer { padding:9px; border:1px solid var(--line); border-radius:8px; }
.offer.selected { border-color:var(--accent); }
.offer p { margin-top:3px; }
.offer .m-tag { margin-left:5px; }
.offer .m-btn,.manual { margin-top:6px; }
.manual { display:block; }
.automatic,.manual,.choose { color:#81530f; font-size:12px; }
.automatic span { font-size:13px; font-weight:600; font-variant-numeric:tabular-nums; }
.decide { justify-content:flex-end; flex-wrap:wrap; gap:6px; margin-top:3px; }
.decide button { padding-inline:9px; max-width:100%; }
.decide .always { margin-right:auto; padding-inline:1px; min-height:34px; }
@media (max-width:420px) {
  .mcp-card { gap:4px; padding:9px 10px; line-height:1.45; }
  .decide { gap:4px; }
}
</style>
