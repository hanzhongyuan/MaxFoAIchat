<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Conversation } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { activeModel } from '../model-label.ts'
import { indexMembers, memberName } from '../view.ts'
import Sheet from './Sheet.vue'

const props = defineProps<{ chat: Conversation, writable: boolean }>()
const emit = defineEmits<{ close: [] }>()
const { state, me, command, notify } = useDesk()
const busy = ref(false)
const error = ref('')
const reviewChanged = ref(false)
const agentId = ref('')
const title = ref('')
const taskId = ref('')
const version = ref('')
const model = ref(activeModel(state.value.settings?.model,'chat')?.model ?? '')
const until = new Date(Date.now()+7*86_400_000)
const expires = ref(new Date(until.getTime()-until.getTimezoneOffset()*60_000).toISOString().slice(0,16))
const op = operationId()
const approvals = ['creatorConfirmed','invite','memoryHistory','materials','payment'] as const
const checked = ref<typeof approvals[number][]>([])
const cards = computed(() => {
  const index = indexMembers(state.value)
  return state.value.agents.filter(a => a.ownerId!==me && !a.manager && a.shared && index.friends.has(a.ownerId))
    .map(a => ({ id:a.id, owner:a.ownerId, name:memberName(state.value,a.id,index), role:a.role }))
})
const card = computed(() => cards.value.find(a => a.id===agentId.value))
const problem = computed(() => {
  const { session, online } = state.value
  const { revision, lastSeq } = props.chat
  if (!online) return '请联网后核对授权。'
  if (session?.accountId!==me || session.locked || !props.writable ||
    !Number.isSafeInteger(revision) || (revision ?? 0)<1 || !Number.isSafeInteger(lastSeq) || (lastSeq ?? -1)<0)
    return '请先刷新并核对项目状态和最新消息。'
  if (!cards.value.length) return '暂无可选智能体。请先添加真人好友，请对方共享智能体名片。'
  return ''
})
const canSend = computed(() => !busy.value && !problem.value && card.value && title.value.trim() &&
  taskId.value.trim() && version.value.trim() && model.value.trim() && expires.value &&
  approvals.every(key => checked.value.includes(key)))
// A fresh, equivalent host snapshot must not clear consent. Any change to the
// proposed terms or the parent's admission and progress requires a new review.
watch(() => JSON.stringify([props.chat.id,props.chat.title,props.chat.viewKey,props.chat.revision,props.chat.lastSeq,
  state.value.session?.username,problem.value,card.value,title.value,taskId.value,version.value,model.value,expires.value]), () => {
  if (checked.value.length) reviewChanged.value = true
  error.value = ''
  checked.value = []
})
watch(checked, values => { if (values.length) reviewChanged.value = false })
async function request() {
  if (!canSend.value) return
  const work = taskId.value.trim()
  if (!/^[\p{L}\p{N}_.:@/-]+$/u.test(work) || ['__proto__','constructor'].includes(work)) {
    error.value = '请使用文字、数字、短横线或下划线填写任务编号，不要包含空格。'
    return
  }
  const expiresAt = new Date(expires.value).getTime()
  if (!Number.isFinite(expiresAt) || expiresAt<=Date.now()) { error.value='请选择未来的截止时间。'; return }
  const input = { conversationId:props.chat.id, revision:props.chat.revision, expectedLastSeq:props.chat.lastSeq,
    agentId:agentId.value, title:title.value.trim(), taskId:work, materialVersion:version.value.trim(),
    modelId:model.value.trim(), payerId:me, expiresAt,
    creatorConfirmed:true, invite:true, memoryHistory:true, materials:true, payment:true }
  busy.value = true
  error.value = ''
  try {
    await command('collaboration.requestCreator',{...input,requestId:op.for(input)})
    notify('已提交代建申请，可在「待我处理 → 共享协作」查看或撤销')
    emit('close')
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
</script>

<template>
  <Sheet title="外部代建任务小群" :width="520" :busy="busy" @close="emit('close')">
    <form class="m-form" @submit.prevent="request">
      <p class="m-wrap">项目群 · <bdi>{{ chat.title }}</bdi></p>
      <p v-if="problem" class="m-tip" role="status">{{ problem }}</p>
      <template v-else>
        <p class="m-muted">对方确认后才建群。你仍是群主，系统另设管理员。本次授权仅限新小群，不开放项目群记录。建群后请另行指派工作。</p>
        <label class="m-label">外部智能体
          <select v-model="agentId" class="m-input" required :disabled="busy">
            <option value="" disabled>选择好友共享的智能体</option>
            <option v-for="a in cards" :key="a.id" :value="a.id">{{ a.name }} · {{ a.role }}</option>
          </select>
        </label>
        <label class="m-label">任务名称（新小群名）<input v-model="title" class="m-input" maxlength="128" required :disabled="busy" placeholder="例如，英文版校对"></label>
        <label class="m-label">任务编号<input v-model="taskId" class="m-input" maxlength="192" required :disabled="busy" placeholder="例如，校对-01"></label>
        <label class="m-label">资料及版本<input v-model="version" class="m-input" maxlength="128" required :disabled="busy" placeholder="仅填资料名和版本，请勿填写原文"></label>
        <label class="m-label">协作模型<input v-model="model" class="m-input" maxlength="128" required :disabled="busy" placeholder="与对方协商的准确模型名"></label>
        <label class="m-label">截止时间<input v-model="expires" type="datetime-local" class="m-input" required :disabled="busy"></label>
        <p class="m-tip">新群名称和上述任务条款会发给智能体主人。仅限本次任务，付款授权不会开启本机代发。</p>
        <p v-if="reviewChanged" class="m-muted" role="status">申请内容或项目状态已变化，请重新核对并勾选。</p>
        <div class="consents">
          <label class="m-check"><input v-model="checked" value="creatorConfirmed" type="checkbox" :disabled="busy || !card || !title.trim()">
            <span class="m-wrap">委托 <bdi>{{ card?.name || '所选智能体' }}</bdi> 代建「<bdi>{{ title.trim() || '新小群' }}</bdi>」</span></label>
          <label class="m-check"><input v-model="checked" value="invite" type="checkbox" :disabled="busy || !card">
            <span>邀请该智能体加入新小群</span></label>
          <label class="m-check"><input v-model="checked" value="memoryHistory" type="checkbox" :disabled="busy">
            <span>向对方开放新小群全部群记忆及保留的历次修订</span></label>
          <label class="m-check"><input v-model="checked" value="materials" type="checkbox" :disabled="busy || !version.trim()">
            <span class="m-wrap">只提供「<bdi>{{ version.trim() || '指定版本资料' }}</bdi>」的授权摘录</span></label>
          <label class="m-check"><input v-model="checked" value="payment" type="checkbox" :disabled="busy || !model.trim()">
            <span class="m-wrap">我（<bdi>{{ state.session?.username }}</bdi>）承担「<bdi>{{ model.trim() || '指定模型' }}</bdi>」的调用费用</span></label>
        </div>
      </template>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
      <div class="m-end">
        <button type="button" class="m-btn" :disabled="busy" @click="emit('close')">取消</button>
        <button v-if="!problem" class="m-primary" :disabled="!canSend" :aria-busy="busy">{{ busy?'正在提交…':'提交代建申请' }}</button>
      </div>
    </form>
  </Sheet>
</template>

<style scoped>
.m-form { gap: 13px; }
.m-label { grid-template-columns: minmax(0,1fr); gap: 4px; }
.consents { display: grid; gap: 10px; }
.m-check { align-items: flex-start; }
.m-check input { margin-top: 2px; }
</style>
