<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue'
import { LoaderCircle, RefreshCw, RotateCcw } from 'lucide-vue-next'
import { capabilityEnabled, type CapabilityGroup } from '../../src/shared/agent-capabilities.ts'
import { useDesk } from '../desk.ts'
import { errorText } from '../host.ts'

type Item = CapabilityGroup['items'][number]
const props = defineProps<{ agentId?:string, manager?:boolean, disabled?:boolean }>()
const emit = defineEmits<{ ready:[value:boolean] }>()
const overrides = defineModel<Record<string,boolean>>()
const { command } = useDesk()
const prefix = useId()
const notice = ref<HTMLElement>()
const groups = shallowRef<CapabilityGroup[]>([])
const items = computed(()=>new Map(groups.value.flatMap(group=>group.items.map(item=>[item.id,item] as const))))
const active = ref(0)
const loading = ref(false)
const error = ref('')
let ticket = 0

const named=(value:unknown)=>typeof value==='string' && !!value.trim()
async function load() {
  const here=++ticket
  const id=props.agentId
  emit('ready',false)
  loading.value=true
  groups.value=[]
  active.value=0
  error.value=''
  try {
    const result=await command('agent.capabilities',id?{agentId:id}:{}) as CapabilityGroup[]
    if (ticket!==here) return
    if (!Array.isArray(result) || result.some(g=>!named(g?.id) || !named(g.name) || !Array.isArray(g.items) ||
      g.items.some((item:Item)=>!named(item?.id) || !named(item.name) || typeof item.description!=='string' ||
        typeof item.defaultOn!=='boolean' || (item.requires!==undefined && !named(item.requires)))) ||
      new Set(result.map(g=>g.id)).size!==result.length) throw new Error('能力列表不完整，请重新读取。')
    const ids=result.flatMap(g=>g.items.map(item=>item.id))
    if (new Set(ids).size!==ids.length) throw new Error('能力列表存在重复项，请重新读取。')
    groups.value=result
    emit('ready',!!ids.length)
  } catch (e) { if (ticket===here) error.value=errorText(e) }
  finally { if (ticket===here) loading.value=false }
}
watch(()=>props.agentId,load,{immediate:true})
onBeforeUnmount(()=>{ ticket++ })

function selected(item:Item) {
  const draft=overrides.value
  return draft && Object.hasOwn(draft,item.id) ? draft[item.id] : item.defaultOn
}
// A disabled parent suspends its children without overwriting the user's choices.
function blockedBy(item:Item) {
  const visited=new Set([item.id])
  let target=item.requires
  while (target) {
    const required=items.value.get(target)
    if (!required || visited.has(target)) return '所需能力暂不可用'
    if (!selected(required)) return '需先开启「'+required.name+'」'
    visited.add(target)
    target=required.requires
  }
  // Material tools and skill lookup also require general tool access.
  const tools=items.value.get('useTools')
  if (tools && item.id!==tools.id && !selected(tools) && capabilityEnabled({useTools:true},!!props.manager,item.id)
    && !capabilityEnabled({useTools:false},!!props.manager,item.id)) return '需先开启「'+tools.name+'」'
  return ''
}
const counts=computed(()=>groups.value.map(g=>g.items.filter(item=>selected(item)&&!blockedBy(item)).length))
const total=computed(()=>counts.value.reduce((sum,n)=>sum+n,0))
const pending=computed(()=>[...items.value.values()].filter(item=>selected(item) && blockedBy(item)).length)
const options=computed(()=>groups.value[active.value]?.items.map(item=>({item,reason:blockedBy(item)})))
function change(item:Item,checked:boolean) {
  if (props.disabled || blockedBy(item)) return
  const next={...overrides.value}
  if (checked===item.defaultOn) delete next[item.id]
  else next[item.id]=checked
  overrides.value=next
}
async function select(index:number) {
  active.value=index
  await nextTick()
  // The previous category may have been scrolled far below its sticky tabs.
  notice.value?.scrollIntoView({block:'nearest'})
  document.getElementById(prefix+'-tab-'+index)?.focus()
}
function navigate(event:KeyboardEvent,index:number) {
  const size=groups.value.length
  let to:number
  if (event.key==='ArrowRight') to=(index+1)%size
  else if (event.key==='ArrowLeft') to=(index+size-1)%size
  else if (event.key==='Home') to=0
  else if (event.key==='End') to=size-1
  else return
  event.preventDefault()
  void select(to)
}
</script>

<template>
  <section class="capabilities" aria-label="能力设置" :aria-busy="loading">
    <p v-if="loading" class="m-muted m-row" role="status"><LoaderCircle class="m-spinner" :size="15"/>正在读取能力列表…</p>
    <div v-else-if="error">
      <p class="m-error" role="alert">{{ error }}</p>
      <button type="button" class="m-text" :disabled="disabled" @click="load"><RefreshCw :size="14"/>重新读取能力</button>
    </div>
    <p v-else-if="!items.size" class="m-muted">暂时没有可设置的能力。</p>
    <template v-else>
      <div class="summary m-row">
        <strong class="m-grow" role="status">已允许 {{ total }} / {{ items.size }} 项<small v-if="pending">，另有 {{ pending }} 项随上级关闭，已保留选择</small></strong>
        <button v-if="!manager" type="button" class="m-text" :disabled="disabled || !Object.keys(overrides??{}).length"
          @click="overrides={}"><RotateCcw :size="13"/>恢复能力默认值</button>
      </div>
      <p ref="notice" class="notice">仅在本机生效。勾选不会安装工具、启用未验证的技能或授予额外的数据访问权限。</p>
      <div class="categories" role="tablist" aria-label="能力分类">
        <button v-for="(group,i) in groups" :id="prefix+'-tab-'+i" :key="group.id" type="button" role="tab"
          :aria-selected="active===i" :aria-controls="prefix+'-panel-'+i" :tabindex="active===i?0:-1"
          :aria-label="group.name" :aria-description="'已允许 '+counts[i]+' 项'" @click="select(i)" @keydown="navigate($event,i)">
          {{ group.name }}<small aria-hidden="true">{{ counts[i] }}</small>
        </button>
      </div>
      <section v-for="(group,i) in groups" v-show="active===i" :id="prefix+'-panel-'+i" :key="group.id" role="tabpanel"
        :aria-labelledby="prefix+'-tab-'+i">
        <template v-if="active===i">
          <p v-if="!group.items.length" class="m-muted empty">这一类暂无可选项。</p>
          <label v-for="({item,reason},j) in options" :key="item.id" class="option" :class="{blocked:reason}">
            <input type="checkbox" :checked="selected(item)" :disabled="disabled || !!reason"
              :aria-label="item.name" :aria-describedby="prefix+'-description-'+i+'-'+j"
              @change="change(item,($event.target as HTMLInputElement).checked)">
            <span class="m-grow">
              <strong>{{ item.name }}</strong>
              <span class="description" :id="prefix+'-description-'+i+'-'+j">
                {{ item.description }}
                <span v-if="reason" class="requirement">{{ reason }}{{ selected(item)?'，已保留选择':'' }}</span>
              </span>
            </span>
          </label>
        </template>
      </section>
    </template>
  </section>
</template>

<style scoped>
.capabilities { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; font-size:13px; }
.summary { flex-wrap:wrap; row-gap:4px; }
.summary strong { min-width:100px; }
.summary small { color:var(--muted); font-weight:400; font-size:12px; }
.summary button { font-size:12px; }
.categories { display:flex; flex-wrap:wrap; gap:5px; position:sticky; top:0; z-index:1; background:white; padding-block:5px; }
.categories button { display:inline-flex; justify-content:center; align-items:center; gap:5px; flex:1 0 auto; max-width:100%;
  overflow-wrap:anywhere; color:#4a6068; background:#eef3f3; font-size:13px; padding:7px 9px; border-radius:9px; }
.categories button:hover { background:#e0eceb; }
.categories button[aria-selected=true] { background:var(--accent-hover); color:white; font-weight:600; }
.categories small { min-width:17px; border-radius:5px; font-size:11px; background:#ffffffa1; }
.categories button[aria-selected=true] small { background:#ffffff2e; }
.capabilities label.option { display:flex; align-items:flex-start; gap:11px; cursor:pointer; padding:11px 4px;
  border-bottom:1px solid var(--line); overflow-wrap:anywhere; font-weight:400; }
.option input { margin-top:2px; cursor:inherit; scroll-margin-top:90px; }
.option input:focus-visible { outline:2px solid var(--accent); outline-offset:3px; }
.capabilities .option.blocked { cursor:not-allowed; color:var(--muted); }
.description,.notice { display:block; color:#60737b; font-size:12px; line-height:1.65; margin-top:3px; }
.requirement { display:block; color:#906014; margin-top:3px; }
.notice { padding:9px 12px; margin:0; background:var(--soft); border-radius:9px; }
.empty { padding-block:10px; }
@media(max-width:480px) {
  .categories button { flex:1 1 calc(50% - 5px); padding:7px 4px; font-size:12px; }
  .option input { scroll-margin-top:135px; }
}
</style>
