<script setup lang="ts">
import { computed } from 'vue'
import { LoaderCircle } from 'lucide-vue-next'
import type { Conversation, ProjectView, TaskView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { isProject, nameFor } from '../view.ts'

const props = defineProps<{chat:Conversation, project:ProjectView, task?:TaskView}>()
const { state, me } = useDesk()
const reconnecting = computed(() => {
  const { chat, project, task } = props
  const { session, agents } = state.value
  if (!session || session.locked || session.accountId!==me || !isProject(chat) || chat.ownerId!==me ||
      chat.asAgentId || chat.viewerMembershipStale || !chat.memberIds.includes(me) ||
      project.conversationId!==chat.id || project.progressPending || project.status!=='active' || project.control?.paused) return []
  return (task ? [task] : project.tasks).filter(t => t.status==='running' && t.reconnecting &&
    chat.agentIds.includes(t.assigneeId) && t.assigneeId!==chat.managerId &&
    agents.some(a => a.id===t.assigneeId && a.ownerId===me && !a.manager))
})
const first = computed(() => reconnecting.value[0])
const progress = computed(() => {
  const { attempt, total } = first.value?.reconnecting ?? {}
  if (!attempt || !Number.isSafeInteger(attempt) || attempt<1) return ''
  return total && Number.isSafeInteger(total) && total>=attempt ? ' '+attempt+'/'+total : ' 第 '+attempt+' 次'
})
function short(text:string, max:number) {
  const chars = Array.from(text.trim().split(/[\r\n]/,1)[0])
  return chars.slice(0,max).join('')+(chars.length>max?'…':'')
}
</script>
<template>
  <span v-if="first" class="task-reconnect m-row" :class="{summary:!task}" role="status" aria-atomic="true">
    <span class="m-row indicator"><LoaderCircle class="m-spinner" :size="14" aria-hidden="true"/>正在重新连接模型…{{ progress }}</span>
    <span v-if="!task" class="context m-row">
      <span class="m-clip">{{ short(nameFor(state,first.assigneeId),10) }} · {{ short(first.revisionDecision || first.title,18) }}</span>
      <span v-if="reconnecting.length>1" class="count">等 {{ reconnecting.length }} 项</span>
    </span>
  </span>
</template>
<style scoped>
.task-reconnect { color:#80551e; font-size:12px; font-variant-numeric:tabular-nums; gap:6px; }
.indicator { gap:5px; }
.summary { flex:none; padding:6px 16px; background:#fff7df; flex-wrap:wrap; row-gap:2px; }
.context { flex:1 1 160px; gap:4px; }
.count { flex:none; white-space:nowrap; }
</style>
