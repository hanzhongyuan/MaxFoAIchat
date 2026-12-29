<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { ArrowUpRight, ChevronDown, History, LoaderCircle, PencilLine, RefreshCw, RotateCcw, Search } from 'lucide-vue-next'
import type { Command } from '../../src/shared/api.ts'
import { customizationOf } from '../../src/shared/customization.ts'
import { coreAgents, projectTurnRules } from '../../src/shared/system-agents.ts'
import type { SystemRoleHistory, SystemRoleId, SystemRoleInvocation, SystemRoleProfile } from '../../src/shared/system-roles.ts'
import { errorText, operationId, type Notice } from '../host.ts'
import { key } from '../desk.ts'
import { activeModel } from '../model-label.ts'
import Sheet from './Sheet.vue'
import SystemFeedback from './SystemFeedback.vue'
import SystemInvocation from './SystemInvocation.vue'

const props = defineProps<{role:SystemRoleId, command:Command, notify:Notice}>()
const emit = defineEmits<{profile:[value:SystemRoleProfile]}>()
const openMcp = inject<(()=>void)|null>('openMcp',null)
const desk = inject(key,null)
const standalone = computed(()=>desk?.state.value.standalone===true)
const session = computed(()=>{
  const s=desk?.state.value.session
  return s && !s.locked ? JSON.stringify([s.accountId,s.deviceId]) : undefined
})
const agent = computed(()=>coreAgents[props.role])
const trigger = computed(()=>{
  const hints:Record<SystemRoleId,string> = {
    manager:'在项目群或任务小群里 @AI 管理员提问。群内智能体提交普通任务成果后，也由它审核。',
    chat:'与自己的智能体私聊，或让它执行群任务。其他岗位沿用对话模型时，记录仍归各自岗位。',
    planning:'在群内「任务 → 发布计划」选择「请 AI 起草」，再点「确认生成」。手填计划不会调用规划模型。',
    memory:'在智能体私聊或自己管理的项目群里，对真人文字消息选择「提炼候选记忆」，再点「确认提炼」。',
    knowledge:'在「设置 → 知识库」添加资料或继续精读。检索已有资料不会触发精读。',
    compression:'与自己的智能体私聊时，历史内容达到压缩条件后才会按需整理。短对话通常无需压缩。',
    review:'同轮同组相似任务超过 '+customizationOf(desk?.state.value.settings).duplicateThreshold+' 项时核查重复派工，也可协助回看群内问答。普通任务成果由 AI 管理员审核。',
    experience:'有可核实的任务执行反馈时，会在本机整理经验。需要模型的技能试跑也会记在这里。',
    tools:'在「MCP 管理」里输入需求并点「查找并比较」，或由智能体按需申请工具。',
  }
  return hints[props.role]
})
const needsModel = computed(()=>{
  const settings=desk?.state.value.settings
  if (!settings || !['planning','memory','knowledge','compression','review'].includes(props.role)) return false
  const selected=activeModel(settings.model,props.role)
  return !selected?.model || selected.provider==='demo'
})
const profile = ref<SystemRoleProfile>()
const rows = ref<SystemRoleInvocation[]>([])
const expanded = ref<string>()
const detailRefresh = ref(0)
const next = ref<string>()
const loading = ref(false)
const error = ref('')
const status = { running:'进行中', succeeded:'已完成', failed:'失败', cancelled:'已取消', interrupted:'已中断' }
const effortLabels:Record<string,string> = {default:'服务默认',low:'低',medium:'中',high:'高'}
const clock = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
function duration(row:SystemRoleInvocation) {
  if (row.endedAt==null) return ''
  const ms = Math.max(0,row.endedAt-row.startedAt)
  return ms<1000 ? ms+' ms' : ms<60000 ? (ms/1000).toFixed(1)+' 秒' : Math.floor(ms/60000)+' 分 '+Math.floor(ms/1000)%60+' 秒'
}
function model(row:SystemRoleInvocation) {
  if (row.kind==='local') return '本机处理'
  const name = row.model==='codex-default' ? '本机 Codex' : row.model || '模型调用'
  const effort = row.effort && Object.hasOwn(effortLabels,row.effort) && effortLabels[row.effort]
  return effort ? name+' · 推理强度 '+effort : name
}
function readProfile(raw:unknown, version?:number) {
  const p = raw as SystemRoleProfile
  if (p?.id!==props.role || !Number.isSafeInteger(p.version) || p.version<1 || version!==undefined && version!==p.version ||
      typeof p.instructions!=='string' || !p.instructions.trim() || typeof p.customized!=='boolean') {
    throw new Error('没有收到匹配的岗位指令，请重新加载。')
  }
  return p
}
function update(p:SystemRoleProfile) {
  if (profile.value && profile.value.version>p.version) return
  profile.value=p
  emit('profile',p)
}
// A role revision comes from the existing account snapshot. History and the
// selected detail stay device-local and are read only while this panel is open.
const revision = computed(()=>desk?.state.value.systemRoleRevisions?.[props.role])
let generation=0, seenRevision:number|undefined, refreshQueued=false, pagedRows=0
async function readPage(here:number,cursor?:string) {
  const page = await props.command('system.history',{role:props.role,...(cursor && {cursor})}) as SystemRoleHistory
  if (here!==generation) return
  const current = readProfile(page?.profile)
  if (!Array.isArray(page.entries) || page.entries.some(r=>!r?.id || r.role!==props.role || !Number.isSafeInteger(r.version) ||
    r.version<1 || !Number.isSafeInteger(r.startedAt) || !Object.hasOwn(status,r.status)) ||
    page.next!==undefined && (typeof page.next!=='string' || !page.next || page.next===cursor)) {
    throw new Error('调用历史不完整，请刷新重试。')
  }
  update(current)
  return page
}
async function load(cursor?:string, automatic=false) {
  if (loading.value) {
    if (automatic) refreshQueued=true
    return
  }
  if (!cursor && !automatic) expanded.value=undefined
  const here=generation
  loading.value=true
  error.value=''
  try {
    const page=await readPage(here,cursor)
    if (!page || here!==generation) return
    const previous=rows.value
    const list=cursor ? [...previous,...page.entries] : [...page.entries]
    let older=page.next
    // A cursor points to the next older record. Reuse the loaded tail unless
    // one of its calls was running. Never traverse unseen pages in the background.
    if (automatic) {
      const open=previous.findIndex(r=>r.id===expanded.value)
      let position=-1
      while (older) {
        const start=previous.findIndex(r=>r.id===older)
        if (start<=position || list.length>=pagedRows && open<start) break
        position=start
        const tail=previous.slice(start)
        // Keep at most one page of new arrivals beyond what was requested,
        // unless the reader is looking at an older call.
        if ((open>=start || list.length+tail.length<=pagedRows+page.entries.length) &&
            !tail.some(r=>r.status==='running')) {
          list.push(...tail)
          older=next.value
          break
        }
        const more=await readPage(here,older)
        if (!more || here!==generation) return
        list.push(...more.entries)
        older=more.next
      }
      const selected=list.find(r=>r.id===expanded.value)
      if (!selected) expanded.value=undefined
      else if (previous[open]?.status==='running' && selected.status!=='running') detailRefresh.value++
    } else {
      pagedRows=cursor ? list.length : 0
      if (cursor && page.entries.some(entry=>entry.id===expanded.value)) expanded.value=undefined
    }
    rows.value=Array.from(new Map(list.map(item=>[item.id,item])).values())
    next.value=older
  } catch (e) {
    if (here===generation) error.value=errorText(e)
  } finally {
    if (here===generation) {
      loading.value=false
      if (refreshQueued) {
        refreshQueued=false
        void load(undefined,true)
      }
    }
  }
}

const mode=ref<'edit'|'reset'>()
const draft=ref('')
const basis=ref(0)
const saving=ref(false)
const saveError=ref('')
const discard=ref(false)
const op=operationId()
const conflict=computed(()=>profile.value && basis.value!==profile.value.version)
const dirty=computed(()=>mode.value==='edit' && draft.value.trim()!==profile.value?.instructions)
const canSubmit=computed(()=>!!mode.value && !!profile.value && !conflict.value && !saving.value && !loading.value &&
  (mode.value==='reset' ? profile.value.customized : dirty.value && !!draft.value.trim() && draft.value.length<=8000))
function begin(action:'edit'|'reset') {
  if (!profile.value || loading.value) return
  mode.value=action
  basis.value=profile.value.version
  draft.value=profile.value.instructions
  saveError.value=''
  discard.value=false
}
function leave() {
  if (dirty.value) discard.value=true
  else mode.value=undefined
}
async function save() {
  if (!canSubmit.value) return
  const here=generation
  const reset=mode.value==='reset'
  const action=reset?'system.reset':'system.save'
  const input={role:props.role,expectedVersion:basis.value,...(!reset && {instructions:draft.value.trim()})}
  saving.value=true
  saveError.value=''
  try {
    const result=await props.command(action,{...input,requestId:op.for([action,input])})
    if (here!==generation) return
    const saved=readProfile(result,input.expectedVersion+1)
    op.clear()
    update(saved)
    mode.value=undefined
    props.notify((reset?'已恢复默认指令':'工作指令已保存')+' · 第 '+saved.version+' 版')
  } catch (e) {
    if (here!==generation) return
    saveError.value=errorText(e)
    // Re-read the current version without replacing the user's draft or retrying a write.
    await load()
  } finally { if (here===generation) saving.value=false }
}
const historic=ref<SystemRoleProfile>()
const version=ref<number>()
const versionError=ref('')
let versionTicket=0
async function inspect(number:number) {
  const ticket=++versionTicket
  version.value=number
  versionError.value=''
  historic.value=undefined
  try {
    const result=await props.command('system.version',{role:props.role,version:number})
    if (ticket===versionTicket) historic.value=readProfile(result,number)
  } catch (e) { if (ticket===versionTicket) versionError.value=errorText(e) }
}
function closeVersion() {
  versionTicket++
  version.value=undefined
  historic.value=undefined
}
watch([()=>props.role,session],()=>{
  generation++
  seenRevision=revision.value
  refreshQueued=false
  pagedRows=0
  closeVersion()
  expanded.value=undefined
  mode.value=undefined
  profile.value=undefined
  loading.value=saving.value=false
  rows.value=[]
  next.value=undefined
  draft.value=''
  op.clear()
  if (!desk || session.value) void load()
},{immediate:true,flush:'sync'})
watch(revision,value=>{
  if (!session.value || value===undefined || value===seenRevision) return
  seenRevision=value
  void load(undefined,true)
})
onBeforeUnmount(()=>{ generation++; versionTicket++ })
</script>
<template>
  <section class="role-detail" :aria-label="agent.name+'岗位详情'">
    <button v-if="role==='tools' && openMcp" type="button" class="m-row tool-entry" aria-label="找工具 / 管理 MCP" @click="openMcp()">
      <Search :size="19" aria-hidden="true"/>
      <span class="m-grow"><strong>找工具 / 管理 MCP</strong><small>查看候选工具、来源和所需权限</small></span>
      <ArrowUpRight :size="18" aria-hidden="true"/>
    </button>
    <div v-if="!profile && loading" class="m-empty" role="status"><LoaderCircle class="m-spinner" :size="21"/>正在读取岗位…</div>
    <div v-else-if="!profile" class="m-form">
      <p role="alert" class="m-error">{{ error }}</p>
      <button class="m-btn" @click="load()"><RefreshCw :size="15"/>重新加载</button>
      <SystemFeedback v-if="!standalone" :command="command"/>
    </div>
    <template v-else>
      <section class="instructions" aria-label="当前工作指令">
        <header class="m-row">
          <div class="m-row m-grow heading"><h3>工作指令</h3><span class="m-tag">第 {{ profile.version }} 版</span></div>
          <button class="m-text" :disabled="loading" @click="begin('edit')"><PencilLine :size="14"/>编辑工作指令</button>
        </header>
        <p class="m-wrap m-scroll copy">{{ profile.instructions }}</p>
        <div class="m-row controls">
          <small class="m-grow">{{ profile.customized?'自定义指令':'默认指令' }}<template v-if="profile.updatedAt"> · {{ clock.format(profile.updatedAt) }} 更新</template></small>
          <button v-if="profile.customized" class="m-text" :disabled="loading" @click="begin('reset')"><RotateCcw :size="13"/>恢复默认</button>
        </div>
        <details>
          <summary class="m-row"><span class="m-grow">岗位说明</span><ChevronDown :size="15" aria-hidden="true"/></summary>
          <dl>
            <dt>何时介入</dt><dd>{{ agent.trigger }}</dd>
            <dt>可用资料</dt><dd>{{ agent.inputs }}</dd>
            <dt>工作结果</dt><dd>{{ agent.output }}</dd>
            <dt>遇到问题时</dt><dd>{{ agent.fallback }}</dd>
            <template v-if="role==='chat'"><dt>执行任务的共用规则</dt><dd>{{ projectTurnRules }}</dd></template>
          </dl>
        </details>
      </section>
      <section class="history" aria-label="调用历史" :aria-busy="loading">
        <header class="m-row">
          <h3 class="m-grow">调用历史</h3>
          <SystemFeedback v-if="!standalone" :command="command"/>
          <button class="m-text" aria-label="刷新调用历史" :disabled="loading" @click="load()">
            <RefreshCw :class="{'m-spinner':loading}" :size="14"/>刷新
          </button>
        </header>
        <p v-if="standalone" class="local-note">这里只显示本机当前岗位的调用记录。旧记录缺失的正文不会补录。</p>
        <p v-else class="local-note">这里只显示本机记录，限当前账号和岗位。换机后不会从服务器拉取，旧记录缺失的正文不会补录。</p>
        <p v-if="error" class="m-error" role="alert">{{ error }}</p>
        <ol v-if="rows.length">
          <li v-for="row in rows" :key="row.id" :class="{expanded:expanded===row.id}">
            <button type="button" class="invocation" :aria-expanded="expanded===row.id"
              :aria-label="(expanded===row.id?'收起调用详情':'查看调用详情')+' · '+row.operation"
              :disabled="loading" @click="expanded=expanded===row.id?undefined:row.id">
              <span class="m-row">
                <strong class="m-wrap m-grow">{{ row.operation }}</strong>
                <span class="m-tag" :class="row.status">{{ status[row.status] }}</span>
              </span>
              <span class="meta m-row">
                <span class="m-wrap">{{ model(row) }}</span>
                <span v-if="row.endedAt!=null">用时 {{ duration(row) }}</span>
                <span class="disclosure m-row">{{ expanded===row.id?'收起详情':'查看详情' }}<ChevronDown :size="14" aria-hidden="true"/></span>
              </span>
            </button>
            <div class="m-row when">
              <time class="m-grow">{{ clock.format(row.startedAt) }}</time>
              <button type="button" class="m-text" :aria-label="'查看第 '+row.version+' 版指令'" @click="inspect(row.version)">第 {{ row.version }} 版指令</button>
            </div>
            <SystemInvocation v-if="expanded===row.id" :key="detailRefresh" :entry="row" :command="command" :status-name="status[row.status]"
              @updated="row.status=$event.status;row.endedAt=$event.endedAt"/>
          </li>
        </ol>
        <div v-else-if="!loading && !error" class="m-empty">
          <History :size="27" aria-hidden="true"/>
          <h4>还没有调用记录</h4>
          <p class="m-wrap">{{ trigger }}</p>
          <p v-if="needsModel" class="m-wrap">使用前，请在「设置 → 岗位」为{{ agent.name }}选择真实模型。</p>
        </div>
        <button v-if="next" class="m-btn more" :disabled="loading" @click="load(next)">加载更多</button>
      </section>
    </template>
  </section>
  <Teleport to="body">
    <Sheet v-if="mode && profile" :title="mode==='edit'?'编辑工作指令':'恢复默认指令'" :width="600" :busy="saving" @close="leave">
      <div class="m-form">
        <p class="m-muted">{{ agent.name }} · 保存后用于本机的新调用，原有权限和资料范围保持不变。</p>
        <template v-if="mode==='edit'">
          <label class="m-label">工作指令
            <textarea v-model="draft" class="m-input editor" aria-label="工作指令" rows="9" maxlength="8000" data-focus :disabled="saving"></textarea>
          </label>
          <div class="m-row m-muted"><span class="m-grow">请勿填入密钥、凭据或附件原文。</span>{{ draft.length }} / 8000</div>
        </template>
        <p v-else class="m-wrap reference">{{ agent.instructions }}</p>
        <div v-if="conflict" class="m-tip" role="alert">
          <strong>指令已更新到第 {{ profile.version }} 版，请先核对最新内容。</strong>
          <p class="m-wrap m-scroll latest">{{ profile.instructions }}</p>
          <button class="m-text" @click="basis=profile.version;saveError=''">{{ mode==='edit'?'已核对，保留我的草稿':'已核对，继续恢复默认' }}</button>
        </div>
        <p v-else-if="saveError" class="m-error" role="alert">{{ saveError }}</p>
      </div>
      <template #footer>
        <div v-if="discard" class="m-end">
          <span>放弃未保存的指令？</span><button class="m-btn" @click="discard=false">继续编辑</button>
          <button class="m-danger" @click="mode=undefined">放弃修改</button>
        </div>
        <div v-else class="m-end">
          <button class="m-btn" :disabled="saving" @click="leave">取消</button>
          <button class="m-primary" :disabled="!canSubmit" @click="save">{{ saving?'正在保存…':mode==='edit'?'保存指令':'确认恢复默认' }}</button>
        </div>
      </template>
    </Sheet>
    <Sheet v-if="version" :title="'第 '+version+' 版工作指令'" :width="580" @close="closeVersion">
      <div class="m-form">
        <p class="m-muted">{{ agent.name }} · 本次调用时的指令</p>
        <p v-if="historic" class="m-wrap reference">{{ historic.instructions }}</p>
        <template v-else-if="versionError">
          <p class="m-error" role="alert">{{ versionError }}</p>
          <button class="m-btn" @click="inspect(version)">重新读取版本</button>
        </template>
        <p v-else class="m-muted" role="status">正在读取指令…</p>
      </div>
    </Sheet>
  </Teleport>
</template>
<style scoped>
.role-detail { min-width:0; display:grid; gap:24px; grid-template-columns:minmax(0,1fr); }
.role-detail h3 { font-size:16px; }
.tool-entry { width:100%; text-align:left; background:var(--tint); color:var(--accent-hover); padding:13px 16px; gap:12px; border-radius:12px; }
.tool-entry:hover { background:#d5eee7; }
.tool-entry small { display:block; margin-top:2px; color:#456e66; font-size:12px; }
.instructions { border:1px solid var(--line); border-radius:13px; padding:15px 18px 0; }
.heading,.controls,.meta,.when { flex-wrap:wrap; row-gap:3px; }
.copy { line-height:1.8; margin:12px 0; max-height:16em; }
.controls { color:var(--muted); padding-bottom:12px; font-size:14px; }
.controls small { font-size:12px; }
.controls button { font-size:12px; }
details { border-top:1px solid var(--line); }
summary { cursor:pointer; color:#526971; padding-block:11px; font-size:13px; }
summary::-webkit-details-marker { display:none; }
details[open] summary svg { transform:rotate(180deg); }
dl { display:grid; grid-template-columns:minmax(74px,18%) minmax(0,1fr); gap:9px 16px; font-size:13px; line-height:1.7; margin:0 0 16px; }
dt,.meta,time { color:var(--muted); }
dd { margin:0; overflow-wrap:anywhere; }
.history header { margin:0 1px 10px; flex-wrap:wrap; row-gap:3px; }
.history h3 { min-width:max-content; }
.local-note { margin:0 0 10px; color:var(--muted); font-size:12px; line-height:1.65; }
.history ol { margin:0; padding:0; list-style:none; border-top:1px solid var(--line); }
.history li { padding:5px 2px 10px; border-bottom:1px solid var(--line); }
.invocation { display:block; width:100%; padding:8px 0 3px; text-align:left; border-radius:6px; }
.invocation:hover strong,.expanded .invocation strong,.disclosure { color:var(--accent-hover); }
.disclosure { margin-left:auto; flex:none; gap:3px; }
.expanded .disclosure svg { transform:rotate(180deg); }
.running { color:#24629f; background:#e5f1ff; }
.failed { color:var(--danger); background:#ffe7e7; }
.cancelled,.interrupted { color:#54656f; background:#edf1f3; }
.meta,.when { font-size:12px; font-variant-numeric:tabular-nums; }
.meta { margin-top:4px; gap:2px 14px; }
.when .m-text { font-size:12px; }
.history .m-empty { gap:6px; border-radius:12px; padding:27px 12px; background:var(--soft); }
.history .m-empty h4 { color:var(--ink); font-size:14px; }
.history .m-empty p { max-width:34em; line-height:1.65; }
.more { display:flex; margin:14px auto 0; }
.editor { max-height:42dvh; }
.reference { line-height:1.8; }
.latest { margin-block:8px; max-height:18dvh; }
@media (max-width:540px) {
  .role-detail { gap:18px; }
  .instructions { padding:12px 12px 0; }
  .role-detail h3 { font-size:15px; }
  dl { grid-template-columns:1fr; gap:3px; }
  dt { margin-top:5px; }
}
</style>
