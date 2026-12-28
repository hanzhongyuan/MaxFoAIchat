<script lang="ts">
import type { Ref } from 'vue'
import type { Desk } from '../desk.ts'

// The chat, task list and task detail can all show the same request at once.
type Clock = { seconds:Ref<number>, timer:number, viewers:number }
const clocks = new WeakMap<Desk,Map<string,Clock>>()
</script>
<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { LoaderCircle } from 'lucide-vue-next'
import type { ModelReconnect } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { memberName } from '../view.ts'

const props = defineProps<{
  kind:'manager'|'private'|'task', roomId:string, agentId:string, requestId:string, reconnecting?:ModelReconnect
}>()
const desk = useDesk()
const current = shallowRef<Clock>()
watch(() => JSON.stringify([props.kind,props.roomId,props.agentId,props.requestId]), (id,_,cleanup) => {
  const active = clocks.get(desk) ?? new Map<string,Clock>()
  clocks.set(desk,active)
  let clock = active.get(id)
  if (!clock) {
    const started = Date.now()
    const seconds = ref(0)
    const timer = window.setInterval(() => { seconds.value=Math.max(0,Math.floor((Date.now()-started)/1000)) },1000)
    clock = {seconds,timer,viewers:0}
    active.set(id,clock)
  }
  clock.viewers++
  current.value=clock
  cleanup(() => {
    if (--clock.viewers===0) {
      window.clearInterval(clock.timer)
      active.delete(id)
    }
  })
}, {immediate:true})
const waited = computed(() => {
  const seconds = current.value?.seconds.value ?? 0
  return (seconds>=60 ? Math.floor(seconds/60)+' 分 ' : '')+seconds%60+' 秒'
})
const label = computed(() => {
  const name = memberName(desk.state.value,props.agentId)
  if (!props.reconnecting) return name+'正在工作中…'
  const {attempt,total} = props.reconnecting
  const text = name+'正在重新连接模型…'
  if (!attempt || !Number.isSafeInteger(attempt) || attempt<1) return text
  const count = total && Number.isSafeInteger(total) && total>=attempt ? attempt+'/'+total : attempt
  return text+' 第 '+count+' 次'
})
</script>
<template>
  <span class="activity m-row" :class="{reconnecting:!!reconnecting}">
    <span class="indicator m-row" role="status" aria-atomic="true">
      <LoaderCircle class="m-spinner" :size="14" aria-hidden="true"/><span class="m-wrap">{{ label }}</span>
    </span>
    <span class="waited" role="timer" aria-live="off">已等待 {{ waited }}</span>
  </span>
</template>
<style scoped>
.activity { color:var(--accent-hover); font-size:12px; font-variant-numeric:tabular-nums; line-height:1.6;
  flex-wrap:wrap; gap:1px 9px; user-select:none; }
.reconnecting { color:#80551e; }
.indicator { gap:5px; }
.waited { color:var(--muted); font-size:11px; white-space:nowrap; }
</style>
