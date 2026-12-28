<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue'
import { scheduleZone } from './time.ts'

const props=defineProps<{local:string,disabled:boolean}>()
const zone=defineModel<string>({required:true})
const id=useId()
const input=ref<HTMLInputElement>()
const list=ref<HTMLUListElement>()
const open=ref(false)
const active=ref(-1)
const names=computed(()=>[...new Set([props.local,'UTC',...Intl.supportedValuesOf('timeZone')])])
const matches=computed(()=>{
  const query=zone.value.trim().toLowerCase().replaceAll(' ','_')
  return names.value.filter(name=>name.toLowerCase().includes(query))
})
const expanded=computed(()=>open.value && !props.disabled && matches.value.length>0)
const invalid=computed(()=>!expanded.value && !scheduleZone(zone.value))
function choose(name:string) {
  zone.value=name
  open.value=false
  active.value=-1
}
function step(delta:number) {
  if(!matches.value.length)return
  open.value=true
  const count=matches.value.length
  active.value=active.value<0?(delta>0?0:count-1):(active.value+delta+count)%count
  void nextTick(()=>list.value?.children[active.value]?.scrollIntoView({block:'nearest'}))
}
function accept(){
  const name=matches.value[active.value] ?? (matches.value.length===1?matches.value[0]:scheduleZone(zone.value))
  if(name)choose(name)
}
function dismiss(){
  open.value=false
  active.value=-1
}
function escape(event:KeyboardEvent){
  if(!expanded.value)return
  event.preventDefault()
  dismiss()
}
</script>

<template>
  <div class="zone">
    <div class="m-row">
      <label :for="id" class="m-grow">派工时区<span class="m-muted" aria-hidden="true"> · 可搜索</span></label>
      <button class="m-text" type="button" :disabled="disabled || zone===local" @click="choose(local)">使用本机时区</button>
    </div>
    <input ref="input" :id="id" class="m-input" type="search" role="combobox" aria-autocomplete="list"
      :aria-expanded="expanded" :aria-controls="id+'-zones'"
      :aria-invalid="invalid" :aria-describedby="invalid?id+'-error':undefined"
      :aria-activedescendant="expanded && active>=0?id+'-'+active:undefined"
      v-model="zone" autocomplete="off" spellcheck="false" placeholder="搜索城市或 IANA 时区，如 Tokyo"
      required maxlength="128" :disabled="disabled"
      @focus="input?.select()" @input="open=true; active=-1" @blur="dismiss"
      @keydown.down.prevent="step(1)" @keydown.up.prevent="step(-1)" @keydown.enter.prevent="accept"
      @keydown.esc="escape">
    <ul v-show="expanded" ref="list" :id="id+'-zones'" class="m-scroll" role="listbox" aria-label="匹配的时区">
      <template v-if="expanded">
        <li v-for="(name,i) in matches" :id="id+'-'+i" :key="name" class="m-wrap" role="option"
          :aria-selected="active===i" @mousedown.prevent @click="choose(name)">{{ name }}</li>
      </template>
    </ul>
    <p v-if="invalid" :id="id+'-error'" class="m-error" role="alert">请选择有效的 IANA 时区，如 Asia/Shanghai 或 UTC。</p>
  </div>
</template>

<style scoped>
.zone { min-width:0; display:grid; gap:5px; }
label { font-weight:500; }
ul { max-height:136px; margin:0; padding:3px; list-style:none; border:1px solid var(--line); border-radius:8px; }
li { padding:7px 9px; border-radius:6px; cursor:pointer; }
li:hover, li[aria-selected=true] { color:var(--accent-hover); background:var(--tint); }
</style>
