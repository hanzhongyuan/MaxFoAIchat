<script setup lang="ts">
import { onBeforeUnmount, ref, useId } from 'vue'
import { LoaderCircle, MessageSquareHeart, RefreshCw } from 'lucide-vue-next'
import type { Command } from '../../src/shared/api.ts'
import { errorText } from '../host.ts'
import Sheet from './Sheet.vue'

interface FeedbackStatus { enabled:boolean; pending:number; available:boolean }
const props=defineProps<{command:Command}>()
const help=useId()
const opened=ref(false)
const status=ref<FeedbackStatus>()
const saving=ref(false)
const error=ref('')
let ticket=0
function close() {
  ticket++
  opened.value=false
  status.value=undefined
}
onBeforeUnmount(close)

// Read the local preference only when the user opens this panel or asks to refresh.
async function request(enabled?:boolean) {
  if (saving.value) return
  if (enabled!==undefined && (!status.value || enabled===status.value.enabled || enabled && !status.value.available)) return
  const here=++ticket
  opened.value=true
  error.value=''
  saving.value=enabled!==undefined
  if (!saving.value) status.value=undefined
  try {
    const result=(enabled===undefined
      ? await props.command('system.feedback.status',{})
      : await props.command('system.feedback.set',{enabled})) as FeedbackStatus
    if (here!==ticket) return
    if (typeof result?.enabled!=='boolean' || typeof result.available!=='boolean' ||
        !Number.isSafeInteger(result.pending) || result.pending<0 ||
        enabled!==undefined && result.enabled!==enabled) throw new Error('未能确认使用改进设置，请重新读取本机状态。')
    status.value=result
  } catch (e) {
    if (here===ticket) {
      status.value=undefined
      error.value=errorText(e)
    }
  } finally { if (here===ticket) saving.value=false }
}
</script>

<template>
  <button type="button" class="m-text entry" aria-haspopup="dialog" @click="request()">
    <MessageSquareHeart :size="14" aria-hidden="true"/>参与使用改进
  </button>
  <Teleport to="body">
    <Sheet v-if="opened" title="参与使用改进" :width="490" :busy="saving" @close="close">
      <div class="feedback">
        <div v-if="status" class="m-row summary">
          <span role="status" class="m-row m-grow">
            <span class="m-tag" :class="{off:!status.enabled}">{{ saving?'正在保存…':status.enabled?'已开启':'已关闭' }}</span>
            <span v-if="status.pending && !saving">待上传 {{ status.pending }} 条</span>
          </span>
          <button type="button" class="m-text" :disabled="saving" aria-label="刷新使用改进状态" @click="request()">
            <RefreshCw :size="13"/>刷新
          </button>
        </div>
        <div v-else-if="error">
          <p class="m-error" role="alert">{{ error }}</p>
          <button type="button" class="m-text" @click="request()">重新读取本机状态</button>
        </div>
        <p v-else class="m-row m-muted" role="status"><LoaderCircle class="m-spinner" :size="14"/>正在读取本机状态…</p>
        <div :id="help" class="explanation">
          <p>默认关闭，未经本人同意不会上传。此设置适用于本机当前账号的所有系统好友。</p>
          <p>开启后，后续调用的<strong>需求和返回正文</strong>经敏感信息过滤后单向上传到当前服务器，不补传已有记录。同时发送岗位、操作、调用类型、指令版本、状态、耗时和随机反馈编号。</p>
          <p class="m-tip">过滤后的正文仍可能包含业务信息。服务器维护者可查看并分析这些内容，仅用于改进产品。请确认你有权分享这些内容。</p>
          <p>可随时取消勾选。关闭会清除尚未发送的记录，已发出的内容不会撤回。历史只显示本机记录，换机后也不会从服务器拉取。</p>
        </div>
        <p v-if="status && !status.available" class="m-muted">单机模式或当前服务暂不支持上传。<template v-if="status.enabled">仍可取消勾选，关闭上传。</template></p>
        <label v-if="status" class="m-check agree">
          <input type="checkbox" :checked="status.enabled" :disabled="saving || !status.available && !status.enabled"
            :aria-describedby="help" @change="request(($event.target as HTMLInputElement).checked)">
          我已了解上述内容，同意参与使用改进
        </label>
      </div>
    </Sheet>
  </Teleport>
</template>

<style scoped>
.entry { font-size:12px; gap:4px; }
.feedback,.explanation { display:grid; gap:12px; min-width:0; line-height:1.7; }
.summary { color:var(--muted); font-size:12px; flex-wrap:wrap; }
.summary [role=status] { flex-wrap:wrap; }
.off { color:#526971; background:#eef2f3; }
.agree { border-top:1px solid var(--line); padding-top:14px; font-weight:500; align-items:flex-start; }
.agree input { margin-top:3px; }
.agree:has(input:disabled) { color:var(--muted); }
@media (max-width:540px) {
  .feedback,.explanation { font-size:13px; gap:10px; }
}
</style>
