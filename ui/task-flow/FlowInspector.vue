<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChevronRight, CircleAlert, LoaderCircle, Timer } from 'lucide-vue-next'
import type { Command } from '../../src/shared/api.ts'
import type { TaskFlowCall, TaskFlowDetail } from '../../src/shared/task-flow.ts'
import { attribution, duration, elapsed, kindLabel, modelLabel, statusLabel, time, type Branch } from './timeline.ts'

const props=defineProps<{row:Branch,now:number,conversationId:string,taskId:string,command:Command,calls?:TaskFlowCall[]}>()
const emit=defineEmits<{inspect:[id:string]}>()
const node=computed(()=>props.row.node)
const calls=computed(()=>props.calls?.filter(call=>call.parentId===node.value.id)??[])
const detail=ref<TaskFlowDetail>()
const loading=ref(false)
const error=ref(false)
const refresh=ref(0)
const parent=computed(()=>props.row.parent?.node)
const actor=computed(()=>node.value.role==='chat'&&parent.value?.actor?parent.value.actor:attribution(node.value))
watch([()=>props.conversationId,()=>props.taskId,()=>node.value.id,()=>node.value.status,()=>node.value.detail,refresh],async(_,__,cleanup)=>{
  const {conversationId,taskId}=props
  const {id}=node.value
  let active=true
  cleanup(()=>{active=false})
  detail.value=undefined
  error.value=false
  loading.value=!!node.value.detail
  if(!loading.value)return
  try{
    const value=await props.command('task.flow.detail',{conversationId,taskId,id}) as TaskFlowDetail
    if(value?.id!==id||[value.demand,value.response].some(t=>t!==undefined&&typeof t!=='string'))throw new Error()
    if(active)detail.value=value
  }catch{ if(active)error.value=true }
  finally{ if(active)loading.value=false }
},{immediate:true})
</script>
<template>
  <section class="inspector" aria-label="步骤详情">
    <div class="m-row caption"><span>{{ actor }}</span><ChevronRight v-if="actor!==kindLabel[node.kind]" :size="12"/>
      <span v-if="actor!==kindLabel[node.kind]">{{ kindLabel[node.kind] }}</span></div>
    <h3>{{ node.title }}</h3>
    <div v-if="node.model" class="model">{{ modelLabel(node) }}</div>
    <dl>
      <div><dt>状态</dt><dd>{{ statusLabel[node.status] }}</dd></div>
      <div><dt>开始</dt><dd>{{ time(node.startedAt) }}</dd></div>
      <div v-if="!node.instant"><dt>结束</dt>
        <dd>{{ node.endedAt!=null?time(node.endedAt):node.status==='running'?'进行中':'没有结束记录' }}</dd></div>
      <div v-if="!node.instant"><dt>{{node.status==='running'?'已用':'用时'}}</dt>
        <dd>{{ elapsed(duration(node,now)) }}</dd></div>
    </dl>
    <p v-if="node.note" class="note">{{ node.note }}</p>
    <button v-for="(call,index) in calls" :key="call.id" type="button" class="m-btn" @click="emit('inspect',call.id)">
      查看完整上下文{{calls.length>1?' · 第 '+(index+1)+' 次':''}}
    </button>
    <p v-if="row.children.length" class="caption"><Timer :size="14"/>包含 {{ row.children.length }} 个直接子步骤</p>
    <div v-if="loading" class="m-row m-muted" role="status"><LoaderCircle :size="15" class="m-spinner"/>读取本机记录</div>
    <div v-else-if="error" class="m-row m-wrap" role="alert"><CircleAlert :size="15"/>未能读取这次调用
      <button type="button" class="m-text" @click="refresh++">重试</button>
    </div>
    <template v-else-if="detail">
      <section><h4>收到的需求</h4>
        <p class="copy">{{ detail.demand || '没有可展示的需求记录' }}</p>
      </section>
      <section><h4>返回内容</h4>
        <p class="copy">{{ detail.response || (node.status==='running'?'等待返回…':'没有可展示的回复记录') }}</p>
      </section>
    </template>
  </section>
</template>
<style scoped>
.inspector { display:grid; align-content:start; gap:12px; min-width:0; overflow-wrap:anywhere; font-size:13px; }
.caption { display:flex; flex-wrap:wrap; align-items:center; gap:5px; font-size:12px; color:var(--muted); }
h3 { font-size:17px; line-height:1.4; margin-top:-5px; }
h4 { font-weight:600; margin-bottom:6px; }
.model { color:var(--accent-hover); margin-top:-6px; }
dl { margin:0; display:grid; gap:6px; padding-block:12px; border-block:1px solid var(--line); }
dl div { display:flex; justify-content:space-between; flex-wrap:wrap; gap:6px; }
dt { color:var(--muted); }
dd { margin:0; font-variant-numeric:tabular-nums; }
.copy,.note { white-space:pre-wrap; user-select:text; line-height:1.7; }
.copy { color:#364d54; }
.note { padding:9px 12px; background:var(--soft); border-radius:8px; }
</style>
