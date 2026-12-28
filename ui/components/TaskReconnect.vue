<script setup lang="ts">
import { computed } from 'vue'
import type { Conversation, ProjectView, TaskView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { isProject } from '../view.ts'
import ModelActivity from './ModelActivity.vue'
import { activeMcpRequest, visibleMcpRequests } from '../mcp-requests.ts'

const props = defineProps<{chat:Conversation, project:ProjectView, task?:TaskView}>()
const { state, me } = useDesk()
const visible = computed(() => {
  const { chat, project, task } = props
  const { session, agents } = state.value
  if (!session || session.locked || session.accountId!==me || !isProject(chat) || chat.ownerId!==me ||
      chat.asAgentId || chat.viewerMembershipStale || !chat.memberIds.includes(me) ||
      project.conversationId!==chat.id || project.progressPending || project.status!=='active' ||
      project.control && (!project.control.canRun || project.control.paused || project.control.transfer || project.control.pending ||
        project.control.holderId && project.control.holderId!==session.deviceId)) return []
  const waiting=visibleMcpRequests(state.value,chat).filter(activeMcpRequest)
  return (task ? [task] : project.tasks).filter(t => t.status==='running' && (t.reconnecting || t.thinking) &&
    !waiting.some(r=>r.taskId===t.id) &&
    chat.agentIds.includes(t.assigneeId) && t.assigneeId!==chat.managerId &&
    agents.some(a => a.id===t.assigneeId && a.ownerId===me && !a.manager))
})
function short(text:string, max:number) {
  const chars = Array.from(text.trim().split(/[\r\n]/,1)[0])
  return chars.slice(0,max).join('')+(chars.length>max?'…':'')
}
</script>
<template>
  <span v-if="visible.length" class="task-progress" :class="{summary:!task,'m-scroll':!task}">
    <span v-for="item in visible" :key="item.id" class="m-row" :class="item.reconnecting?'task-reconnect':'task-working'">
      <ModelActivity kind="task" :room-id="chat.id" :agent-id="item.assigneeId" :request-id="item.id" :reconnecting="item.reconnecting"/>
      <span v-if="!task" class="title m-clip">{{ short(item.revisionDecision || item.title,18) }}</span>
    </span>
  </span>
</template>
<style scoped>
.task-progress { font-size:12px; max-width:100%; user-select:none; }
.title { color:var(--muted); }
.summary { flex:none; max-height: min(125px,18vh); }
.summary > .m-row { padding:5px 16px; flex-wrap:wrap; row-gap:1px; }
.summary .task-working { background:var(--tint); }
.summary .task-reconnect { background:#fff7df; }
</style>
