<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, shallowRef } from 'vue'
import { Check, Copy, LoaderCircle, RefreshCw } from 'lucide-vue-next'
import type { Command } from '../../src/shared/api.ts'
import type { SystemRoleDetail, SystemRoleInvocation } from '../../src/shared/system-roles.ts'
import { errorText } from '../host.ts'

const props = defineProps<{entry:SystemRoleInvocation,command:Command,statusName:string}>()
const emit = defineEmits<{updated:[value:Pick<SystemRoleInvocation,'status'|'endedAt'>]}>()
const fields = [{id:'demand',name:'需求'},{id:'response',name:'返回内容'}] as const
type Field = typeof fields[number]['id']
const panel = ref<HTMLElement>()
const contents = shallowRef<Pick<SystemRoleDetail,Field>>()
const loading = ref(false)
const error = ref('')
const copied = ref<Field>()
const copyError = ref(false)
let ticket=0
let copyTicket=0
function missing(field:Field) {
  if (field==='demand') return '本条记录未保存需求。'
  if (props.entry.status==='running') return '调用仍在进行，暂时没有返回内容。'
  if (props.entry.status==='succeeded') return '本条记录未保存返回内容。'
  return '调用'+props.statusName+'，没有可查看的返回内容。'
}
async function read() {
  if (loading.value) return
  const {entry}=props
  const current=++ticket
  copyTicket++
  loading.value=true
  contents.value=undefined
  error.value=''
  copied.value=undefined
  copyError.value=false
  try {
    const result=await props.command('system.detail',{role:entry.role,id:entry.id}) as SystemRoleDetail
    if (current!==ticket) return
    const item=result?.entry
    if (!item || item.id!==entry.id || item.role!==entry.role || item.version!==entry.version ||
      item.startedAt!==entry.startedAt || item.kind!==entry.kind || item.operation!==entry.operation ||
      !['running','succeeded','failed','cancelled','interrupted'].includes(item.status) ||
      item.endedAt!==undefined && !Number.isSafeInteger(item.endedAt) ||
      fields.some(({id})=>result[id]!==undefined && typeof result[id]!=='string')) {
      throw new Error('调用记录不匹配，请刷新调用历史。')
    }
    // Only status and duration may change in the list. Text lives here until this row closes.
    emit('updated',{status:item.status,endedAt:item.endedAt})
    contents.value={demand:result.demand,response:result.response}
  } catch (e) {
    if (current===ticket) error.value=errorText(e)
  } finally {
    if (current===ticket) {
      loading.value=false
      await nextTick()
      panel.value?.scrollIntoView({block:'nearest'})
    }
  }
}
async function copy(field:Field) {
  const text=contents.value?.[field]
  if (!text) return
  const current=++copyTicket
  copied.value=undefined
  copyError.value=false
  try {
    await navigator.clipboard.writeText(text)
    if (current===copyTicket) copied.value=field
  } catch {
    if (current===copyTicket) copyError.value=true
  }
}
void read()
onBeforeUnmount(()=>{ticket++;copyTicket++;contents.value=undefined})
</script>

<template>
  <section ref="panel" class="invocation-detail" aria-label="调用详情" :aria-busy="loading">
    <p v-if="loading" class="m-muted m-row" role="status"><LoaderCircle class="m-spinner" :size="14"/>正在读取本机记录…</p>
    <template v-else-if="error">
      <p class="m-error" role="alert">{{ error }}</p>
      <button type="button" class="m-text" @click="read"><RefreshCw :size="13"/>重新读取详情</button>
    </template>
    <template v-else-if="contents">
      <section v-for="field in fields" :key="field.id" :aria-label="field.name" class="part">
        <div class="m-row">
          <h4 class="m-grow">{{ field.name }}</h4>
          <button v-if="contents[field.id]?.trim()" type="button" class="m-text" :aria-label="'复制'+field.name" @click="copy(field.id)">
            <Check v-if="copied===field.id" :size="13"/><Copy v-else :size="13"/>
            <span role="status">{{ copied===field.id?'已复制':'复制' }}</span>
          </button>
        </div>
        <p v-if="contents[field.id]?.trim()" class="text m-wrap m-scroll" tabindex="0">{{ contents[field.id] }}</p>
        <p v-else class="m-muted">{{ missing(field.id) }}</p>
      </section>
      <p v-if="copyError" class="m-tip" role="alert">无法写入剪贴板，请选中正文手动复制。</p>
      <button v-if="entry.status==='running'" type="button" class="m-text" @click="read"><RefreshCw :size="13"/>刷新本次调用</button>
    </template>
  </section>
</template>

<style scoped>
.invocation-detail { background:var(--soft); padding:10px 14px; border-radius:10px; margin:7px 0 4px; scroll-margin-block:12px; }
.part { padding-block:3px 7px; }
.part + .part { border-top:1px solid var(--line); padding-top:10px; margin-top:4px; }
.part h4 { font-size:13px; color:var(--accent-hover); }
.part button { font-size:12px; gap:4px; }
.part p { margin-top:5px; }
.text { line-height:1.75; max-height:min(30dvh,340px); user-select:text; tab-size:4; }
.text:focus-visible { outline:2px solid var(--accent); outline-offset:3px; border-radius:4px; }
@media (max-width:540px) {
  .invocation-detail { padding:9px 11px; }
  .text { max-height:26dvh; }
}
</style>
