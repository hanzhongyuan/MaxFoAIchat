<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { Copy, Globe, LoaderCircle } from 'lucide-vue-next'
import type { FeatureProps } from './actions.ts'
import { errorText } from '../host.ts'
import { runFeatured } from './run-featured.ts'

const props=defineProps<FeatureProps>()
const query=ref('')
const running=ref(false)
const error=ref('')
const copied=ref(false)
const answer=ref<{text:string,searches:number}>()
let active:AbortController|undefined
let copyTicket=0
function stop() {
  active?.abort()
  active=undefined
  running.value=false
}
onBeforeUnmount(stop)
async function search() {
  if(running.value||!query.value.trim()||!props.state.online)return
  running.value=true
  answer.value=undefined
  error.value=''
  copied.value=false
  const job=active=new AbortController()
  try{
    const receipt=await runFeatured<{text:string,searches:number}>(props.command,'featured.web',
      {query:query.value.trim(),confirmed:true},job.signal)
    if(active===job)answer.value=receipt
  }catch(e){if(active===job)error.value=errorText(e)}
  finally{if(active===job){running.value=false;active=undefined}}
}
async function copy() {
  const result=answer.value
  if(!result)return
  const ticket=++copyTicket
  const current=()=>result===answer.value&&ticket===copyTicket
  copied.value=false
  error.value=''
  try {
    await navigator.clipboard.writeText(result.text)
    if(current())copied.value=true
  } catch {
    if(current())error.value='请选中查询结果手动复制'
  }
}
</script>
<template>
  <form class="mf-form" @submit.prevent="search">
    <h3>本机 Codex 联网查询 <small class="mf-chip">试验</small></h3>
    <p class="mf-note">仅将下面的问题交给本机 Codex 联网搜索，计入该账号用量。需要支持返回搜索记录的版本。</p>
    <label class="mf-field">公开信息查询
      <textarea :disabled="running" required rows="3" maxlength="1000" v-model="query" placeholder="输入公开问题，请勿填写私人资料" @input="answer=undefined;error=''"></textarea>
    </label>
    <div class="mf-row">
      <button v-if="running" class="mf-btn" type="button" @click="stop"><LoaderCircle class="m-spinner" :size="15"/>停止查询</button>
      <button v-else type="submit" class="mf-btn primary" :disabled="!query.trim()||!state.online"><Globe :size="15"/>用 Codex 搜索</button>
      <span v-if="!state.online" class="mf-note">请先恢复连接</span>
    </div>
    <p v-if="error" class="mf-warning" role="alert">{{error}}</p>
    <section v-if="answer" class="mf-block">
      <div class="mf-line">
        <strong>已收到 {{answer.searches}} 次搜索记录</strong>
        <button type="button" class="mf-link" @click="copy"><Copy :size="15"/>{{copied?'已复制':'复制结果'}}</button>
      </div>
      <p class="mf-text result">{{answer.text}}</p>
      <slot name="result" :text="answer.text"/>
    </section>
  </form>
</template>
<style scoped>
.result{white-space:pre-wrap;user-select:text}
</style>
