<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { AppState, Input } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { operationId } from '../host.ts'
import { memberName } from '../view.ts'

const props = defineProps<{ grant: AppState['collaborations'][number], busy: boolean, starting: boolean }>()
const emit = defineEmits<{ approve: [input: Input] }>()
const { state, me } = useDesk()
const op = operationId()
const cooperate = ref(false)
const creator = ref(false)
const expired = ref(false)
const card = computed(() => state.value.agents.find(a => a.id===props.grant.agentId &&
  a.ownerId===me && a.shared && !a.manager))
const requester = computed(() => state.value.friends.find(f => f.accountId===props.grant.requesterId))
const problem = computed(() => {
  const { session, online } = state.value
  const g = props.grant
  if (expired.value) return '申请已过期，请群主重新申请。'
  if (!online) return '请联网后再处理代建申请。'
  if (!card.value || !requester.value || session?.accountId!==me || session.locked ||
    !g.taskCreation?.title?.trim() || !g.taskId?.trim() || !g.modelId?.trim() || !g.materialVersion?.trim() ||
    g.ownerId!==me || g.requesterId===me || g.status!=='pending' ||
    g.requesterId!==g.payerId || g.duration!=='once' || g.approvals.cooperate!==false ||
    ![g.approvals.invite,g.approvals.memoryHistory,g.approvals.materials,g.approvals.payment].every(v=>v===true)) {
    return '名片或授权已变化，请与申请人重新核对。'
  }
  return ''
})
watch(() => props.grant.expiresAt, (until,_,cleanup) => {
  let timer: number
  function check() {
    const delay = until-Date.now()
    expired.value = !Number.isFinite(delay) || delay<=0
    if (!expired.value) timer = window.setTimeout(check,Math.min(delay,2_147_483_647))
  }
  check()
  cleanup(() => window.clearTimeout(timer))
}, { immediate:true })
watch(() => JSON.stringify([problem.value,requester.value?.username,card.value?.name,card.value?.role,props.grant]),
  () => { cooperate.value = creator.value = false })
function approve() {
  if (props.busy || problem.value || !cooperate.value || !creator.value) return
  if (props.grant.expiresAt<=Date.now()) { expired.value = true; return }
  const input = { id:props.grant.id, creatorAgentId:props.grant.agentId, cooperate:true, creatorConfirmed:true }
  emit('approve',{...input,requestId:op.for(input)})
}
</script>

<template>
  <p v-if="problem" class="m-tip" role="status">{{ problem }}</p>
  <section v-else class="approval" aria-label="确认代建">
    <p>群主已确认邀请、群记忆及保留修订、指定版本资料和付款。确认后立即建群，群主不变，系统另设管理员。只参与新小群，等待群主另行派工。</p>
    <label class="m-check">
      <input v-model="cooperate" type="checkbox" :disabled="busy">
      <span class="m-wrap">允许 <bdi>{{ memberName(state,grant.agentId) }}</bdi> 仅协作本次任务「<bdi>{{ grant.taskId }}</bdi>」</span>
    </label>
    <label class="m-check">
      <input v-model="creator" type="checkbox" :disabled="busy">
      <span class="m-wrap">授权该智能体为 <bdi>{{ requester?.username }}</bdi> 代建「<bdi>{{ grant.taskCreation?.title }}</bdi>」</span>
    </label>
    <button class="m-primary m-sm" :disabled="busy || !cooperate || !creator" :aria-busy="starting"
      @click="approve">{{ starting?'正在建群…':'确认代建并开群' }}</button>
  </section>
</template>

<style scoped>
.approval { display: grid; gap: 10px; background: var(--soft); padding: 12px; border-radius: 10px; font-size: 13px; }
.m-check { align-items: flex-start; }
.m-check input { margin-top: 2px; }
button { justify-self: end; }
</style>
