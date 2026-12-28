<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { customizationOf } from '../../src/shared/customization.ts'
import { CopyCheck } from 'lucide-vue-next'
import type { Conversation, ProjectView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { analysisModelLabel } from '../model-label.ts'
import { errorText, operationId } from '../host.ts'
import Sheet from './Sheet.vue'

const props = defineProps<{chat: Conversation, project: ProjectView}>()
const { state, me, command, notify, settings } = useDesk()
const open = ref(false)
const busy = ref(false)
const error = ref('')
const op = operationId()
const available = computed(() => {
  const { session, online, activeId } = state.value
  const { chat, project } = props
  const control = project.control
  return online && session && !session.locked && session.accountId === me && activeId === chat.id &&
    chat.ownerId === me && chat.memberIds?.includes(me) && !chat.asAgentId && !chat.viewerMembershipStale &&
    project.conversationId === chat.id &&
    project.status === 'active' && control?.canRun && !control.paused && !control.pending && !control.transfer &&
    (!control.holderId || control.holderId === session.deviceId)
})
const threshold = computed(() => customizationOf(state.value.settings).duplicateThreshold)
const model = computed(() => analysisModelLabel(state.value.settings?.model, 'review'))
watch([available, threshold, () => JSON.stringify(state.value.settings?.model), () => props.chat.revision, () => props.chat.title],
  () => { open.value = false })
onBeforeUnmount(() => { open.value = false })
const feedback = {
  get none() { return `本群没有同轮同组累计超过 ${threshold.value} 项的相似任务，未调用模型。` },
  checking: '检查仍在进行中，未重复提交。',
  reported: '这些任务已检查过，可在工作记录中查看报告。',
  requested: '已提交后台检查，结果将记入工作记录。',
}
async function check() {
  if (!open.value || busy.value || !available.value || !model.value) return
  const input = { conversationId: props.chat.id, confirmed: true }
  busy.value = true
  error.value = ''
  try {
    const result = await command('project.reviewDuplicates', { ...input, requestId: op.for(input) })
    if (!open.value || !available.value) return
    const status = result && typeof result === 'object' && 'status' in result && result.status
    if (typeof status !== 'string' || !Object.hasOwn(feedback, status)) throw new Error('请先核对工作记录，检查请求尚未确认。')
    op.clear()
    open.value = false
    notify(feedback[status as keyof typeof feedback])
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
</script>

<template>
  <button v-if="available" type="button" class="m-text" aria-haspopup="dialog" @click="error=''; open=true">
    <CopyCheck :size="15"/>检查重复任务
  </button>
  <Sheet v-if="open && available" title="检查重复任务" :busy="busy" @close="open=false">
    <div class="m-form">
      <p class="m-wrap">只检查「{{ chat.title }}」本轮的任务，含已完成的任务。排除明确分工后，同组相似任务累计超过 {{ threshold }} 项才调用模型。</p>
      <p v-if="model" class="m-wrap">确认后，只将待检查分组的任务编号、原始要求、分工、输入版本、交付目标和验收要求发给{{ model }}。</p>
      <p v-else class="m-tip">请先在「设置 → 岗位」中为「任务审查」选择模型，保存后回到本群检查。</p>
      <p class="m-muted">结果只写入「设置」里的「工作记录」，不会发到群里，所有任务按原计划执行。</p>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
      <div class="m-end">
        <button type="button" class="m-btn" :disabled="busy" @click="open=false">取消</button>
        <button v-if="model" type="button" class="m-primary" :disabled="busy" @click="check">{{ busy?'提交中':'确认检查' }}</button>
        <button v-else type="button" class="m-primary" @click="open=false; settings('roles')">前往模型设置</button>
      </div>
    </div>
  </Sheet>
</template>
