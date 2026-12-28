<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watchPostEffect } from 'vue'
import {
  ArrowLeft, BookOpenText, Brain, ChevronRight, ClipboardCheck, Compass, Lightbulb,
  ListTree, MessagesSquare, Minimize2, RotateCw, Wrench
} from 'lucide-vue-next'
import { coreAgents } from '../../src/shared/system-agents.ts'
import { activeModelRole, modelSelection } from '../../src/shared/model-catalog.ts'
import { systemRoleIds, type SystemRoleId, type SystemRoleProfile } from '../../src/shared/system-roles.ts'
import { useDesk } from '../desk.ts'
import { errorText } from '../host.ts'
import { modelName } from '../model-label.ts'
import SystemRoleDetail from './SystemRoleDetail.vue'

const props = defineProps<{small:boolean}>()
const { command, notify, detail, state } = useDesk()
const cards = {
  manager: { icon:Compass, ink:'#147669', tint:'#d6f1e8', hint:'安排分工、跟进进度和审核成果' },
  chat: { icon:MessagesSquare, ink:'#3169af', tint:'#e2efff', hint:'回答问题，处理具体工作' },
  planning: { icon:ListTree, ink:'#7450ad', tint:'#efe8fc', hint:'拆解目标，拟定计划' },
  memory: { icon:Brain, ink:'#aa526c', tint:'#fbe6ed', hint:'提取偏好，核对记忆' },
  knowledge: { icon:BookOpenText, ink:'#9c6019', tint:'#fff0d5', hint:'精读资料，查证出处' },
  compression: { icon:Minimize2, ink:'#397586', tint:'#def1f5', hint:'梳理长对话，保留要点' },
  review: { icon:ClipboardCheck, ink:'#547535', tint:'#e8f3dc', hint:'核查任务重复与疑点' },
  experience: { icon:Lightbulb, ink:'#ac5933', tint:'#fde9db', hint:'从执行结果中总结方法' },
  tools: { icon:Wrench, ink:'#475fa5', tint:'#e7ebff', hint:'查找工具，管理 MCP' },
} as const satisfies Record<SystemRoleId,unknown>
const selected = defineModel<SystemRoleId>({required:true})
const active = computed(()=>cards[selected.value])
const currentModel = computed(()=>{
  const settings=state.value.settings?.model
  if (!settings) return active.value.hint
  const id=activeModelRole(settings,selected.value)
  if (!id) return '当前未启用模型'
  const route=modelSelection(settings,selected.value)
  const name=route.provider==='demo'?'离线演示模型':modelName(route.provider,route.model)
  return (id===selected.value?'当前模型':'沿用'+coreAgents[id].name)+' · '+name
})
const back = ref<HTMLButtonElement>()
const list = ref<HTMLElement>()
watchPostEffect(()=>{
  if (!props.small || !detail.value) list.value?.querySelector('[aria-current]')?.scrollIntoView({block:'nearest'})
})
const loading = ref(false)
const error = ref('')
const profiles = ref<Partial<Record<SystemRoleId,Pick<SystemRoleProfile,'version'|'customized'>>>>({})
let disposed = false
onBeforeUnmount(()=>{ disposed=true })
function remember(p:SystemRoleProfile) {
  if ((profiles.value[p.id]?.version ?? -1)<=p.version) {
    profiles.value[p.id]={version:p.version,customized:p.customized}
  }
}
async function load() {
  if (loading.value) return
  loading.value=true
  error.value=''
  try {
    const items = await command('system.list',{}) as SystemRoleProfile[]
    if (disposed) return
    if (!Array.isArray(items) || items.length!==systemRoleIds.length || !systemRoleIds.every(id=>items.some(p=>
      p?.id===id && Number.isSafeInteger(p.version) && typeof p.customized==='boolean'))) {
      throw new Error('岗位列表不完整，请重新加载。')
    }
    items.forEach(remember)
  } catch (e) { if (!disposed) error.value=errorText(e) }
  finally { loading.value=false }
}
void load()
async function select(id:SystemRoleId) {
  selected.value=id
  detail.value=true
  if (props.small) {
    await nextTick()
    back.value?.focus()
  }
}
async function returnToList() {
  detail.value=false
  await nextTick()
  list.value?.querySelector<HTMLButtonElement>('[aria-current]')?.focus()
}
</script>
<template>
  <section class="system-friends m-row m-grow">
    <aside ref="list" v-show="!small || !detail" class="m-col" aria-label="系统好友列表">
      <header class="m-header">
        <h2 class="m-grow">系统好友</h2><span class="m-muted">{{ systemRoleIds.length }} 个岗位</span>
      </header>
      <div class="directory m-scroll m-grow">
        <div v-if="error" class="m-error m-wrap" role="alert">
          {{ error }}
          <button class="m-text" @click="load"><RotateCw :size="13"/>重新加载岗位</button>
        </div>
        <button v-for="id in systemRoleIds" :key="id" class="friend m-row" :aria-label="coreAgents[id].name"
          :aria-current="selected===id ? 'true' : undefined" @click="select(id)">
          <span class="badge" :style="{color:cards[id].ink,backgroundColor:cards[id].tint}">
            <component :is="cards[id].icon" :size="20" aria-hidden="true"/>
          </span>
          <span class="m-grow m-col">
            <span class="m-row name"><strong class="m-clip">{{ coreAgents[id].name }}</strong>
              <small v-if="profiles[id]?.customized">已自定义</small>
            </span>
            <span class="hint m-clip">{{ cards[id].hint }}</span>
          </span>
          <ChevronRight class="arrow" :size="15" aria-hidden="true"/>
        </button>
      </div>
    </aside>
    <div v-if="!small || detail" class="profile m-col m-grow">
      <header class="m-header">
        <button v-if="small" ref="back" class="m-icon" aria-label="返回系统好友列表" @click="returnToList"><ArrowLeft :size="19"/></button>
        <span class="badge" :style="{color:active.ink,backgroundColor:active.tint}">
          <component :is="active.icon" :size="21" aria-hidden="true"/>
        </span>
        <div class="m-grow">
          <h2>{{ coreAgents[selected].name }}</h2>
          <p class="hint m-clip" :title="currentModel">{{ currentModel }}</p>
        </div>
      </header>
      <div :key="selected" class="body m-grow m-scroll">
        <SystemRoleDetail :role="selected" :command="command" :notify="notify" @profile="remember"/>
      </div>
    </div>
  </section>
</template>
<style scoped>
.system-friends { align-items:stretch; gap:0; }
aside { flex:none; width:clamp(270px,23vw,312px); background:#fbfcfc; border-right:1px solid var(--line); }
.directory { padding:0 9px 12px; }
.friend { width:100%; min-height:63px; padding:9px 10px; text-align:left; gap:11px; border-radius:11px; margin-bottom:3px; }
.friend:hover { background:#eef4f3; }
.friend[aria-current] { background:var(--tint); color:#124943; }
.badge { display:grid; place-items:center; width:38px; height:38px; flex:none; border-radius:12px; }
.name { gap:6px; }
.name small { color:var(--accent-hover); font-size:10px; white-space:nowrap; }
.hint { font-size:12px; color:#60737b; margin-top:2px; }
.arrow { color:#8b9c9f; }
.friend[aria-current] .arrow { color:var(--accent-hover); }
.profile .m-header { border-bottom:1px solid var(--line); gap:11px; }
.profile h2 { font-size:17px; line-height:1.35; }
.body { padding:22px clamp(18px,3vw,44px) 40px; }
.body > * { max-width:840px; margin-inline:auto; }
@media (max-width:1024px) { aside { width:248px; } }
@media (max-width:760px) {
  aside { width:100%; border-right:none; }
  .profile .m-header { padding:8px; min-height:62px; gap:7px; }
  .body { padding:16px 14px 30px; }
}
@media (max-width:760px) and (max-height:680px) {
  aside .m-header { min-height:58px; }
  .friend { min-height:52px; padding-block:5px; margin-bottom:2px; }
}
</style>
