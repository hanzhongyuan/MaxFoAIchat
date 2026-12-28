<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { CheckCheck, ChevronRight, Inbox, Paperclip, Send, Trash2 } from 'lucide-vue-next'
import type { AppState } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText } from '../host.ts'
import { dateLabel, fileSize, isProject, nameFor, timeOfDay, titleFor } from '../view.ts'
import Sheet from './Sheet.vue'
import Collaborations from './Collaborations.vue'
const props = defineProps<{ which: 'pending'|'outbox' }>()
const emit = defineEmits<{close:[]}>()
type Queued = AppState['outbox'][number]
const { state, me, command, open, notify } = useDesk()
const selection = ref<string[]>([])
const busy = ref(false)
const deleting = ref(false)
const error = ref('')
const tab = ref<'tasks'|'collab'>(!state.value.todos.length && state.value.collaborations.some(c => c.status==='pending') ? 'collab' : 'tasks')
const rows = computed(() => state.value.outbox.map(review))
const pending = computed(() => rows.value.filter(item => item.status==='pending' && selection.value.includes(item.id)))
const assignments = computed(() => pending.value.filter(item => item.assignment).length)
const blocked = computed(() => pending.value.some(item => item.problem))
const count = computed(() => state.value.collaborations.filter(c => c.status==='pending').length)
const title = computed(() => props.which === 'pending' ? '待我处理' : '待发箱')
function room(id: string) {
  const c = state.value.conversations.find(c => c.id===id)
  return c ? titleFor(state.value,c) : '不可用的会话'
}
function review(item: Queued) {
  const assignment = assignmentFor(item)
  const problem = item.audienceChanged ? '收件范围已改变，请重新编写' : assignment?.problem
  return { ...item, assignment, problem }
}
function assignmentFor(item: Queued) {
  const id = item.assigneeId
  if (id===undefined) return
  const { agents, conversations, projects, session, collaborations } = state.value
  const agent = agents.find(a => a.id===id)
  if (!agent) return { label:'派工 · 找不到原执行者', problem:'请重新确认执行者' }
  const chat = conversations.find(c => c.id===item.conversationId)
  const project = projects.find(p => p.conversationId===item.conversationId)
  const peers = agents.filter(a => a.id!==id && a.ownerId===agent.ownerId && a.name===agent.name && chat?.agentIds.includes(a.id))
  let label = '派给 ' + nameFor(state.value,id)
  if (peers.length) label += ' · ' + agent.role
  const sameRole = peers.filter(a => a.role===agent.role)
  if (sameRole.length) {
    const suffix = id.slice(-8)
    label += '（' + (sameRole.some(a => a.id.endsWith(suffix)) ? id : suffix) + '）'
  }
  if (!chat || !isProject(chat) || chat.ownerId!==me || chat.asAgentId || !chat.memberIds.includes(me) ||
    session?.accountId!==me || session.locked)
    return { label, problem:'当前无权在本群派工' }
  if (!chat.agentIds.includes(id)) return { label, problem:'执行者已不在本群' }
  if (agent.manager || chat.managerId===id) return { label, problem:'管理员不能接收派工' }
  if (project?.status!=='active' || project.control?.paused || project.control?.canRun===false ||
    (project.control?.holderId && project.control.holderId!==session.deviceId))
    return { label, problem:'请核对项目状态和本机调度权限' }
  if (agent.ownerId!==me) {
    const authorized = chat.kind==='task' && agent.shared && chat.memberIds.includes(agent.ownerId) &&
      collaborations.some(g => g.conversationId===chat.id && g.agentId===id && g.requesterId===me &&
        g.ownerId===agent.ownerId && g.status==='active' && g.expiresAt>Date.now())
    if (!authorized || item.attachment) return { label, problem:'请核对协作授权和材料范围' }
  }
  return { label }
}
function matches(current: Queued, original: Queued) {
  return current.id===original.id && current.status==='pending' &&
    current.conversationId===original.conversationId && current.assigneeId===original.assigneeId
}
// A selection must not carry over to a changed assignment or a receipt under review.
watch(() => state.value.outbox, (current, previous) => {
  if (!selection.value.length) return
  const kept = previous.filter(item => selection.value.includes(item.id) && current.some(row => matches(row,item)))
  if (kept.length!==selection.value.length) {
    selection.value = kept.map(item => item.id)
    if (!busy.value) deleting.value = false
  }
})
async function apply(remove: boolean) {
  if (busy.value || !pending.value.length || (!remove && !state.value.online)) return
  if (!remove && pending.value.some(item => review(item).problem)) {
    error.value = '收件范围或派工权限已变化，请重新核对所选消息。'
    return
  }
  busy.value = true
  error.value = ''
  let done = 0
  try {
    for (const item of pending.value) {
      const current = state.value.outbox.find(row => matches(row,item))
      if (!current || (!remove && (!state.value.online || review(current).problem))) {
        error.value = (done ? (remove ? '已删除 ' : '已提交 ') + done + ' 条。' : '') +
          '待发消息或发送权限已变化，请重新核对剩余消息。'
        return
      }
      await command(remove ? 'outbox.delete':'outbox.send', {id:item.id})
      selection.value = selection.value.filter(id => id !== item.id)
      done++
    }
    notify((remove ? '已删除 ' : '已提交 ') + done + ' 条待发消息')
    if (!state.value.outbox.length) emit('close')
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = deleting.value = false }
}
async function go(id: string, task?: string) {
  if (!await open(id,task)) error.value = '此会话暂时无法打开，请刷新后重试。'
}
</script>
<template>
  <Sheet :title="title" :width="520" :busy="busy" @close="emit('close')">
    <div class="m-form">
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
      <template v-if="which==='pending'">
        <div class="m-tabs">
          <button :class="{active:tab==='tasks'}" @click="tab='tasks'">任务 {{ state.todos.length || '' }}</button>
          <button :class="{active:tab==='collab'}" @click="tab='collab'">共享协作 {{ count || '' }}</button>
        </div>
        <Collaborations v-if="tab==='collab'"/>
        <template v-else>
          <div v-if="!state.todos.length" class="m-empty"><CheckCheck :size="30"/>暂无待处理任务</div>
          <button v-for="t in state.todos" :key="t.id" class="entry m-row" @click="go(t.conversationId,t.taskId)">
            <span class="m-col m-grow"><strong class="m-wrap">{{ t.title }}</strong><span class="m-muted">{{ room(t.conversationId) }}</span></span>
            <ChevronRight :size="16"/>
          </button>
        </template>
      </template>
      <template v-else>
        <div v-if="!state.outbox.length" class="m-empty"><Inbox :size="30"/>没有待发消息</div>
        <p v-else class="m-muted">重连后仅发送你选中的消息。核对中的消息需先确认原回执。</p>
        <label v-for="item in rows" :key="item.id" class="entry m-check">
          <input type="checkbox" v-model="selection" :value="item.id" :disabled="busy || deleting || item.status!=='pending'">
          <span class="m-grow m-col">
            <span class="m-row"><strong class="m-grow m-clip">{{ room(item.conversationId) }}</strong>
              <span class="m-muted">{{ dateLabel(item.createdAt) }} {{ timeOfDay(item.createdAt) }}</span></span>
            <strong v-if="item.assignment" class="assignment m-wrap">{{ item.assignment.label }}</strong>
            <span v-else class="m-muted">仅发消息</span>
            <span v-if="item.status==='pending' && item.problem" class="problem">{{ item.problem }}，暂不能发送</span>
            <span v-if="item.forwarded" class="m-muted">转发摘要 · 仅供阅读</span>
            <span v-if="item.text && item.text!=='[附件] '+item.attachment?.name" class="m-wrap">{{ item.text }}</span>
            <span v-if="item.attachment" class="m-muted m-row">
              <Paperclip :size="14"/><span class="m-wrap">{{ item.attachment.name }} · {{ fileSize(item.attachment.size) }}</span>
            </span>
            <span v-if="item.status==='checking'" class="m-muted">核对中</span>
          </span>
        </label>
      </template>
    </div>
    <template #footer v-if="which==='outbox' && state.outbox.length">
      <div class="m-end">
        <span v-if="pending.length" class="summary m-muted" role="status">
          <template v-if="deleting">删除所选的 {{ pending.length }} 条消息（含 {{ assignments }} 条派工）？</template>
          <template v-else>含 {{ assignments }} 条派工<span v-if="blocked" class="problem"> · 有消息无法发送</span></template>
        </span>
        <template v-if="deleting">
          <button class="m-btn" @click="deleting=false">取消</button>
          <button class="m-danger" :disabled="busy || !pending.length" @click="apply(true)">确认删除</button>
        </template>
        <template v-else>
          <button class="m-btn" @click="deleting=true" :disabled="busy || !pending.length"><Trash2 :size="15"/>删除</button>
          <button class="m-primary" :disabled="busy || !pending.length || !state.online || blocked" @click="apply(false)"><Send :size="15"/>发送所选（{{ pending.length }}）</button>
        </template>
      </div>
    </template>
  </Sheet>
</template>
<style scoped>
.entry { width: 100%; padding: 12px; cursor: pointer; text-align: left; border-radius: 10px; border: 1px solid var(--line); gap: 12px; }
.entry .m-col { gap: 5px; }
.entry:hover { background: var(--soft); }
.entry:has(input:checked) { background: var(--tint); border-color: #b9dfd5; }
.entry .m-wrap { user-select: text; }
.assignment { color: var(--accent-hover); }
.problem { color: var(--danger); }
.summary { margin-right: auto; }
@media (max-width: 430px) { .summary { flex-basis: 100%; } }
</style>
