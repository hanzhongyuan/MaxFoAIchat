<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { ArrowLeft, Bot, Copy, LoaderCircle } from 'lucide-vue-next'
import type { TaskFlowCall, TaskFlowContext, TaskFlowNode, TaskFlowView } from '../../src/shared/task-flow.ts'
import { useDesk } from '../desk.ts'
import { elapsed, time } from './timeline.ts'

const props = defineProps<{ view: TaskFlowView, actors: Map<string,string> }>()
const emit = defineEmits<{ locate: [node: TaskFlowNode] }>()
const actorId = defineModel<string>('actorId', { required: true })
const callId = defineModel<string>('callId', { required: true })
const { command, notify } = useDesk()
const status = { running:'进行中', ok:'已完成', unknown:'待核实', invalid:'返回无效',
  unavailable:'不可用', rejected:'已拒绝', interrupted:'已中断' }
const action = { initial:'请求', retry:'重试', continue:'续写', regenerate:'重新生成', repair:'修复参数' }
const roles = { system:'系统提示词', user:'用户消息', assistant:'助手消息', tool:'工具结果' }
const calls = computed(() => props.view.calls ?? [])
const nodes = computed(() => new Map(props.view.nodes.map(n => [n.id, n])))
const parent = (call: TaskFlowCall) => call.parentId ? nodes.value.get(call.parentId) : undefined
const filtered = computed(() => calls.value.filter(c => !actorId.value || c.actorId === actorId.value))
const chosen = computed(() => filtered.value.find(c => c.id === callId.value) ?? filtered.value.at(-1))
const step = computed(() => chosen.value && parent(chosen.value))
const detail = shallowRef<TaskFlowContext>()
const refresh = ref(0)
const failed = ref(false)
const body = ref<HTMLElement>()
const queue = ref<HTMLElement>()
function switchAgent(event: Event) {
  actorId.value = (event.target as HTMLSelectElement).value
  callId.value = ''
}

watch([queue, actorId, () => chosen.value?.id], () => {
  queue.value?.querySelector('button[aria-pressed=true]')?.scrollIntoView({ block:'nearest', inline:'nearest' })
}, { flush:'post' })

watch([() => props.view.conversationId, () => props.view.taskId, () => chosen.value?.id,
  () => chosen.value?.status, () => chosen.value?.endedAt, refresh], async (_, __, cleanup) => {
  const { conversationId, taskId } = props.view
  const call = chosen.value
  let live = true
  cleanup(() => { live = false })
  failed.value = false
  detail.value = undefined
  if (!call) return
  if (body.value) body.value.scrollTop = 0
  try {
    const value = await command('task.flow.context',{ conversationId, taskId, id: call.id }) as TaskFlowContext
    if (!live) return
    if (value?.id !== call.id || value.actorId !== call.actorId || !Array.isArray(value.messages)) throw new Error()
    detail.value = value
  } catch { if (live) failed.value = true }
}, { immediate: true })
const asText = (value: unknown) => JSON.stringify(value, null, 2)
const image = (source: string) => /^data:image\/(png|jpeg|webp|gif);base64,/i.test(source)
async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    notify('已复制')
  } catch { notify('无法使用剪贴板，请选择文字后复制') }
}
</script>
<template>
  <p v-if="!calls.length" class="none" role="status">本机没有保存这项任务的模型上下文。旧记录无法还原当时的提示词。</p>
  <section v-else class="history">
    <div class="top">
      <label>执行智能体
        <select :value="actorId" aria-label="执行智能体" @change="switchAgent">
          <option value="">全部智能体</option>
          <option v-for="[id, name] in actors" :key="id" :value="id">{{name}}</option>
        </select>
      </label>
      <span>{{view.truncated?'仅显示本机保留的最近记录 · ':''}}{{ filtered.length }} 次调用</span>
    </div>
    <div v-if="chosen" class="split">
      <div ref="queue" class="queue m-scroll" aria-label="模型调用轮次">
        <button v-for="(call,i) in filtered" :key="call.id" type="button" :data-call-id="call.id"
          :aria-pressed="call.id===chosen.id" @click="callId=call.id">
          <span class="row"><Bot :size="15"/><strong class="m-clip">{{actors.get(call.actorId)}}</strong>
            <span>{{status[call.status]}}</span></span>
          <span class="m-clip">第 {{i+1}} 次 · {{action[call.attempt]}} · {{parent(call)?.title ?? call.model}}</span>
          <small>{{time(call.startedAt)}}<span v-if="call.endedAt!=null"> · {{elapsed(call.endedAt-call.startedAt)}}</span></small>
        </button>
      </div>
      <div ref="body" class="body m-scroll" aria-label="完整上下文">
        <div class="head">
          <strong>{{actors.get(chosen.actorId)}} · {{chosen.model}}</strong>
          <button v-if="step" class="m-text" type="button" @click="emit('locate',step)">
            <ArrowLeft :size="14"/>定位执行步骤
          </button>
        </div>
        <p v-if="failed" role="alert" class="none">未能读取这次上下文
          <button type="button" class="m-text" @click="refresh++">重试</button>
        </p>
        <p v-else-if="!detail" role="status" class="none"><LoaderCircle :size="15" class="m-spinner"/> 正在读取本机记录</p>
        <div v-else :key="detail.id" class="content">
          <div class="head">
            <span>{{detail.messages.length}} 条消息 · {{detail.tools?.length ?? 0}} 个工具 · {{status[detail.status]}}</span>
            <button class="m-text" type="button" @click="copy(asText(detail))"><Copy :size="13"/>复制完整上下文</button>
          </div>
          <details v-if="detail.submitted" class="block">
            <summary>{{detail.submitted.kind==='codex'?'最终提交的 Codex 提示词':'实际提交的请求正文'}}</summary>
            <button class="m-text" type="button" @click="copy(detail.submitted.text)">复制原文</button>
            <pre>{{detail.submitted.text}}</pre>
          </details>
          <details v-for="(msg,index) in detail.messages" :key="index" class="block message" :class="msg.role" open>
            <summary>{{index+1}} · {{roles[msg.role]}}<span v-if="msg.callId"> · {{msg.callId}}</span></summary>
            <pre v-if="msg.content">{{msg.content}}</pre>
            <details v-if="msg.calls?.length" open>
              <summary>工具调用与参数</summary><pre>{{asText(msg.calls)}}</pre>
            </details>
            <template v-for="(src,i) in msg.images" :key="i">
              <img v-if="image(src)" :src="src" :alt="'输入图片 '+(i+1)" loading="lazy"/>
              <pre v-else>{{src}}</pre>
            </template>
          </details>
          <details v-if="detail.tools?.length" class="block">
            <summary>工具定义 · {{detail.tools.length}}</summary><pre>{{asText(detail.tools)}}</pre>
          </details>
          <details class="block reply" open>
            <summary>本次模型返回</summary>
            <pre v-if="detail.reply">{{detail.reply}}</pre>
            <template v-if="detail.proposals?.length"><strong>提议的工具调用</strong><pre>{{asText(detail.proposals)}}</pre></template>
            <p v-else-if="!detail.reply">{{detail.status==='running'?'等待模型返回…':'没有保存返回内容'}}</p>
          </details>
          <details class="block">
            <summary>调用信息与用量</summary>
            <dl>
              <dt>智能体编号</dt><dd>{{detail.actorId}}</dd>
              <dt>工作编号</dt><dd>{{detail.workId}}</dd>
              <dt>请求编号</dt><dd>{{detail.requestId}}</dd>
              <dt>调用编号</dt><dd>{{detail.id}}</dd>
              <dt>发起时间</dt><dd>{{time(detail.startedAt)}}</dd>
              <template v-if="detail.endedAt!=null"><dt>结束时间</dt><dd>{{time(detail.endedAt)}}</dd></template>
              <template v-if="detail.purpose"><dt>用途</dt><dd>{{detail.purpose}}</dd></template>
              <template v-if="detail.effort"><dt>推理强度</dt><dd>{{detail.effort}}</dd></template>
              <template v-if="detail.outputFormat"><dt>返回格式</dt><dd>{{detail.outputFormat}}</dd></template>
              <template v-if="detail.finishReason"><dt>结束原因</dt><dd>{{detail.finishReason}}</dd></template>
              <template v-if="detail.usage"><dt>词元用量</dt><dd>输入 {{detail.usage.input??'未知'}} · 输出 {{detail.usage.output??'未知'}} · 总计 {{detail.usage.total??'未知'}}</dd></template>
            </dl>
          </details>
        </div>
      </div>
    </div>
    <p v-else class="none" role="status">本机没有这位智能体的调用记录。可选择其他智能体查看。</p>
  </section>
</template>
<style scoped>
.history { font-size:13px; min-width:0; }
.top,.head,.row,button.m-text,label { display:flex; gap:7px; align-items:center; }
.top,.head { justify-content:space-between; flex-wrap:wrap; }
.top { padding-bottom:12px; }
.top span,.head>span,small,dt,.none { color:var(--muted); }
label { max-width:100%; white-space:nowrap; }
select { border:1px solid var(--line); border-radius:8px; padding:7px 10px; color:var(--ink); width:215px; min-width:0; }
.split { display:grid; grid-template-columns:27% minmax(0,1fr); height:clamp(250px,calc(100dvh - 288px),680px); border-top:1px solid var(--line); }
.queue,.body { min-width:0; padding-block:12px; height:100%; }
.queue { border-right:1px solid var(--line); padding-right:10px; }
.queue button { padding:10px 12px; border-radius:9px; display:grid; grid-template-columns:minmax(0,1fr); text-align:left; width:100%; gap:4px; }
.queue button:hover { background:var(--soft); }
.queue button[aria-pressed=true] { background:#e6f4ef; color:var(--accent-hover); }
.row span { margin-left:auto; font-size:12px; white-space:nowrap; }
.body { padding-inline:18px 9px; overflow-wrap:anywhere; }
.body>.head { font-size:15px; }
.head strong { min-width:0; }
button.m-text { font-size:13px; padding:4px 0; }
.content { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; margin-top:8px; }
.block { border:1px solid var(--line); border-radius:9px; padding:10px 12px; }
.system { background:#f5f7fa; }
.reply { background:#f2f9f6; border-color:#d6eae2; }
.reply summary { color:var(--accent-hover); }
summary { font-weight:600; cursor:pointer; }
details details,.block p,pre,dl { margin-top:8px; }
pre,dd,img { user-select:text; margin-bottom:0; }
pre { font-size:13px; font-family:inherit; line-height:1.7; white-space:pre-wrap; overflow-wrap:anywhere; }
img { display:block; max-width:100%; margin-top:8px; }
dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:6px 12px; }
dd { margin:0; }
.none { padding:52px 12px; text-align:center; }
@media(max-width:740px){
  .split { display:block; height:auto; }
  .queue { display:flex; overflow-x:auto; padding:8px 0; height:auto; border:0; gap:4px; }
  .queue button { flex:0 0 min(218px,85%); }
  .body { padding:10px 0; height:auto; overflow:visible; }
  .top { padding-bottom:7px; }
}
</style>
