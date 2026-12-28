<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Conversation, ProjectView } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'

const props = defineProps<{chat:Conversation, project:ProjectView}>()
const { state, me, command, notify } = useDesk()
const op = operationId()
const open = ref(false)
const confirmed = ref(false)
const busy = ref(false)
const error = ref('')
const generation = computed(()=>props.chat.managerGeneration ?? 1)

function hasManager(chat:Conversation) {
  return !!chat.managerId && chat.agentIds.filter(id=>id===chat.managerId).length===1 && state.value.agents.some(a=>
    a.id===chat.managerId && a.manager && a.ownerId===me && a.shared===false)
}
// Only changes to the reviewed appointment, group or authority invalidate consent, not ordinary polling.
const scope = computed(()=>{
  const { chat, project } = props
  const { session, online, activeId } = state.value
  const { control } = project
  if (!online || !session || session.locked || session.accountId!==me || !session.deviceId ||
    activeId!==chat.id || chat.ownerId!==me || chat.asAgentId || !chat.memberIds.includes(me) ||
    !chat.members?.some(m=>m.accountId===me && !m.asAgentId) || !hasManager(chat) ||
    !chat.revision || !Number.isSafeInteger(chat.revision) || chat.revision<1 ||
    !Number.isSafeInteger(generation.value) || generation.value<1 ||
    project.conversationId!==chat.id || project.status!=='active' || !control?.canRun ||
    control.paused || control.pending || control.transfer || control.holderId && control.holderId!==session.deviceId) return
  return JSON.stringify([chat.id,chat.title,chat.kind,chat.revision,chat.managerId,chat.managerRoleId,
    generation.value,session.deviceId,control.holderId])
})
watch([scope,open],()=>{
  confirmed.value = false
  error.value = ''
  if (!scope.value) open.value = false
})

async function rebuild() {
  const { id:conversationId, managerId, managerRoleId, revision } = props.chat
  if (!scope.value || !open.value || busy.value || !confirmed.value || !managerId) return
  const input = {conversationId,expectedManagerId:managerId,expectedManagerGeneration:generation.value,revision,confirmed:true}
  busy.value = true
  error.value = ''
  try {
    await command('control.rebuildManager',{...input,requestId:op.for(input)})
    // The keyed member row may already have been replaced. Read the latest host projection.
    if (state.value.activeId!==conversationId || state.value.session?.accountId!==me) return
    const next = state.value.conversations.find(c=>c.id===conversationId)
    if (!next || !hasManager(next) || next.managerId===managerId || next.managerRoleId!==(managerRoleId ?? managerId)
      || next.managerGeneration!==input.expectedManagerGeneration+1 || next.agentIds.includes(managerId)) {
      confirmed.value = false
      error.value = '尚未核实重建结果，请刷新后核对本群管理员。'
      if (next?.managerId!==managerId || !scope.value) notify(error.value,'error')
      return
    }
    op.clear()
    open.value = false
    notify('本群 AI 管理员已重建')
  } catch (e) {
    confirmed.value = false
    error.value = errorText(e)
  } finally { busy.value = false }
}
</script>

<template>
  <button v-if="scope" type="button" class="m-text rebuild" aria-haspopup="dialog" aria-label="重建本群 AI 管理员"
    title="重建本群 AI 管理员" :disabled="busy" @click="open=true">重建</button>
  <Sheet v-if="open && scope" title="重建本群 AI 管理员" :busy="busy" @close="open=false">
    <div class="m-form">
      <strong class="m-wrap">{{ chat.kind==='task'?'任务小群':'项目群' }}「{{ chat.title }}」</strong>
      <p>新管理员将接替本群第 {{ generation }} 任管理员。旧管理员不能再向本群发消息，迟到的回复也无法发布。</p>
      <p>保留在途工作、历史派工和聊天记录。任务执行人和其他群成员不变，其他群的管理员也不变。</p>
      <p v-if="!project.control?.holderId" class="m-tip">本机将同时取得整个项目的调度权。</p>
      <label class="m-check">
        <input type="checkbox" v-model="confirmed" :disabled="busy">
        我确认重建本群的内置 AI 管理员
      </label>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
    </div>
    <template #footer>
      <div class="m-end">
        <button type="button" class="m-btn" :disabled="busy" @click="open=false">取消</button>
        <button type="button" class="m-primary" :disabled="busy || !confirmed" @click="rebuild">{{ busy?'正在重建…':'确认重建' }}</button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.rebuild { min-height:26px; padding-inline:7px; font-size:12px; }
.m-form { gap:13px; }
</style>
