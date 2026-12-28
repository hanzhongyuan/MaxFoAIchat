<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Forward } from 'lucide-vue-next'
import type { Conversation, Message } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { kindNames, memberName, nameFor, titleFor } from '../view.ts'
import Sheet from './Sheet.vue'

const props=defineProps<{source:Message,sourceRevision?:number,targets:Conversation[]}>()
const emit=defineEmits<{close:[]}>()
const {state,command,notify}=useDesk()
const targetId=ref('')
const summary=ref('')
const confirmed=ref(false)
const busy=ref(false)
const error=ref('')
const target=computed(()=>props.targets.find(c=>c.id===targetId.value))
const op=operationId()
function title(c:Conversation) {
  const parent=state.value.conversations.find(p=>p.id===c.parentId)
  return kindNames[c.kind]+' · '+(parent?titleFor(state.value,parent)+' / ':'')+titleFor(state.value,c)
}
const audience=computed(()=>{
  const c=target.value
  if(!c) return ''
  const people=c.memberIds.map(id=>c.members?.find(m=>m.accountId===id)?.username || nameFor(state.value,id))
  return [...people,...c.agentIds.map(id=>memberName(state.value,id))].join('、')
})
// Confirmation belongs to a specific audience and the exact text being disclosed.
watch([summary,targetId,()=>target.value?.revision,()=>state.value.online,audience],()=>{ confirmed.value=false; error.value='' })
const allowed=computed(()=>!busy.value && !!target.value && !!summary.value.trim() && confirmed.value && state.value.online)
async function forward() {
  if(!allowed.value || !target.value) return
  busy.value=true
  error.value=''
  const destination=title(target.value)
  const input={conversationId:target.value.id,sourceConversationId:props.source.conversationId,sourceMessageId:props.source.id,
    sourceSeq:props.source.seq,sourceRevision:props.sourceRevision,targetRevision:target.value.revision,
    summary:summary.value.trim(),confirmDisclosure:true}
  try {
    await command('forward',{...input,requestId:op.for(input)})
    op.clear()
    notify('已向「'+destination+'」转发摘要')
    emit('close')
  } catch(e) { error.value=errorText(e) }
  finally { busy.value=false }
}
</script>
<template>
  <Sheet title="转发摘要" :width="510" :busy="busy" @close="emit('close')">
    <div class="m-form">
      <p class="m-muted">只发送你填写的文字。原消息、附件和原会话权限不会随摘要转发。摘要里的 @ 和指令仅供阅读。</p>
      <details>
        <summary>查看原消息</summary>
        <p class="m-scroll m-wrap source">{{ source.text }}</p>
      </details>
      <label class="m-label">转发到
        <select aria-label="转发到" v-model="targetId" class="m-input" :disabled="busy" data-focus>
          <option value="" disabled>请选择接收会话</option>
          <option v-for="c in targets" :key="c.id" :value="c.id">{{ title(c) }}（{{ c.memberIds.length }} 真人 · {{ c.agentIds.length }} AI）</option>
        </select>
      </label>
      <p v-if="target" class="m-muted m-wrap m-scroll audience">接收成员 · {{ audience }}</p>
      <p v-else-if="!targets.length" class="m-tip">没有其他可转发的会话。</p>
      <label class="m-label">文字摘要
        <textarea class="m-input" v-model="summary" rows="5" maxlength="2000" :disabled="busy"
          placeholder="仅填写获准向这些成员披露的内容"></textarea>
      </label>
      <label class="m-check">
        <input type="checkbox" v-model="confirmed" :disabled="busy || !target || !summary.trim()">
        我已核对接收成员，有权向他们披露这段摘要
      </label>
      <p v-if="!state.online" class="m-tip">请在恢复连接后重新核对接收成员。</p>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
    </div>
    <template #footer>
      <div class="m-end">
        <button class="m-btn" :disabled="busy" @click="emit('close')">取消</button>
        <button class="m-primary" :disabled="!allowed" @click="forward"><Forward :size="16"/>{{ busy?'正在转发…':'确认转发' }}</button>
      </div>
    </template>
  </Sheet>
</template>
<style scoped>
summary { color:var(--accent); font-size:13px; cursor:pointer; }
.source { max-height:18dvh; background:var(--soft); border-radius:9px; padding:12px; margin-top:8px; }
.audience { max-height:11dvh; }
</style>
