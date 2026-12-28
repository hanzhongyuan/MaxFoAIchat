<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Files } from 'lucide-vue-next'
import type { Conversation, ProjectView, TaskView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import CopySheet from './CopySheet.vue'

const props = defineProps<{chat: Conversation, project: ProjectView, task: TaskView, writable: boolean}>()
const { state, me } = useDesk()
const open = ref(false)
const context = computed(() => {
  const { chat, project, task } = props
  const { session, activeId, agents, online, settings } = state.value
  const actor = agents.find(a => a.id === task.assigneeId && a.ownerId === me && !a.manager)
  if (!online || !session || session.locked || session.accountId !== me || !actor || !settings ||
    activeId !== chat.id || chat.ownerId !== me || chat.asAgentId || !chat.agentIds.includes(actor.id) ||
    project.conversationId !== chat.id || task.status === 'cancelled' || !project.control?.canRun ||
    project.control.holderId !== session.deviceId) return
  const capture = props.writable && project.status === 'active' && task.status !== 'delivered' &&
    project.control.canCaptureWorkspace && !!settings.workspace
  return {
    scope: { conversationId: chat.id, taskId: task.id, actorId: actor.id },
    account: me, device: session.deviceId, revision: chat.revision, actor: actor.name, title: task.title,
    status: task.status, version: task.version, workspace: capture ? settings.workspace : undefined,
    retention: settings.retentionDays,
  }
})
// A fresh host projection may arrive while the user is confirming or reading.
watch(() => JSON.stringify(context.value), () => { open.value = false })
</script>

<template>
  <div v-if="context" class="m-row">
    <button class="m-text" type="button" @click="open=true"><Files :size="15"/>临时副本</button>
    <CopySheet v-if="open" :context="context" @close="open=false"/>
  </div>
</template>
