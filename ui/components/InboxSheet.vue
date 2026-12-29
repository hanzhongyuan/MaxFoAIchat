<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { CheckCheck, ChevronRight, Inbox, Paperclip, Pencil, Send, Trash2 } from 'lucide-vue-next'
import { useDesk } from '../desk.ts'
import { awaitingSync, queueIssue, type Queued } from '../drafts.ts'
import { errorText } from '../host.ts'
import { dateLabel, fileSize, isProject, nameFor, needsSupplement, taskStatusLabel, timeOfDay, titleFor } from '../view.ts'
import Sheet from './Sheet.vue'
import Collaborations from './Collaborations.vue'
const props = defineProps<{ which: 'pending'|'outbox' }>()
const emit = defineEmits<{close:[]}>()
const { state, me, command, open, notify } = useDesk()
const selection = ref<string[]>([])
const busy = ref(false)
const deleting = ref(false)
const error = ref('')
const editing = ref<ReturnType<typeof review>>()
const editor = ref<HTMLTextAreaElement>()
const text = ref('')
const confirmed = ref(false)
const tab = ref<'tasks'|'collab'>(state.value.standalone!==true && !state.value.todos.length && state.value.collaborations.some(c => c.status==='pending') ? 'collab' : 'tasks')
const rows = computed(() => state.value.outbox.map(review))
const hasAuto = computed(() => rows.value.some(item => !item.problem && awaitingSync(item)))
const manualRows = computed(() => rows.value.filter(item => item.status==='pending' && !awaitingSync(item)))
const pending = computed(() => rows.value.filter(item => item.status==='pending' && selection.value.includes(item.id)))
const selectedAuto = computed(() => pending.value.some(awaitingSync))
const assignments = computed(() => pending.value.filter(item => item.assignment).length)
const blocked = computed(() => pending.value.some(item => item.problem))
const count = computed(() => state.value.collaborations.filter(c => c.status==='pending').length)
const pendingTasks = computed(() => state.value.todos.map(item => {
  const project = state.value.projects.find(p => p.conversationId===item.conversationId)
  const task = project?.tasks.find(t => t.id===item.taskId)
  const question = task && (task.status==='awaitingReply' || needsSupplement(task)) ? task : undefined
  return { ...item, question }
}))
const title = computed(() => props.which === 'pending' ? '待我处理' : '待发箱')
function room(id: string) {
  const c = state.value.conversations.find(c => c.id===id)
  return c ? titleFor(state.value,c) : '不可用的会话'
}
function review(item: Queued) {
  const assignment = assignmentFor(item)
  const problem = item.audienceChanged ? '收件范围已改变，请重新编写' : assignment?.problem
  const editable = item.status==='pending' && !item.forwarded && !item.editBlocked && !problem &&
    (!assignment || state.value.agents.some(a => a.id===item.assigneeId && a.ownerId===me))
  return { ...item, assignment, problem, editable }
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
    current.autoSync===original.autoSync && current.syncIssue===original.syncIssue &&
    current.conversationId===original.conversationId && current.assigneeId===original.assigneeId &&
    current.text===original.text && current.replyTo===original.replyTo && current.forwarded===original.forwarded &&
    current.attachment?.name===original.attachment?.name && current.attachment?.size===original.attachment?.size
}
function body(item: Queued) {
  return item.attachment && item.text==='[附件] '+item.attachment.name ? '' : item.text
}
const stale = computed(() => {
  const original = editing.value
  return !!original && !rows.value.some(row => row.editable && matches(row,original))
})
const canSave = computed(() => {
  const original = editing.value
  return original && !busy.value && !stale.value && (!original.assignment || confirmed.value) &&
    (!!text.value.trim() || !!original.attachment && !original.assignment) &&
    (text.value.trim() ? text.value : '')!==body(original)
})
watch([text,stale], () => { confirmed.value = false }, {flush:'sync'})
// Keep a batch selection or edit confirmation from carrying over on reconnect.
watch(() => state.value.online, online => {
  confirmed.value = false
  if (!online) return
  selection.value = []
  deleting.value = false
})
function edit(item?: ReturnType<typeof review>) {
  if (busy.value || deleting.value || item && !item.editable) return
  editing.value = item
  text.value = item ? body(item) : ''
  confirmed.value = false
  error.value = ''
  if (item) void nextTick(() => editor.value?.focus())
}
async function save() {
  const item = editing.value
  if (!item || !canSave.value) return
  busy.value = true
  error.value = ''
  try {
    const receipt = await command('outbox.edit',{id:item.id,text:text.value,
      ...(item.assigneeId && {confirmAssigneeId:item.assigneeId})}) as {id:string} | undefined
    selection.value = []
    editing.value = undefined
    text.value = ''
    const updated = rows.value.find(row=>row.id===(receipt?.id ?? item.id) && row.conversationId===item.conversationId)
    const issue = updated && (queueIssue(updated) || updated.problem)
    if (issue) notify('已保存修改，请到待发箱核对。'+issue)
    else if (updated && awaitingSync(updated)) notify('已保存修改，消息将自动发送')
    else if (item.autoSync || updated?.status==='checking') notify('已保存修改，请在会话中查看发送进度')
    else notify('已保存到待发箱，请重新勾选后发送')
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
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
  if (busy.value || !pending.value.length || (!remove && (!state.value.online || selectedAuto.value))) return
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
      if (!current || !selection.value.includes(item.id) || (!remove && (!state.value.online || awaitingSync(current) || review(current).problem))) {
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
        <div v-if="state.standalone!==true" class="m-tabs">
          <button :class="{active:tab==='tasks'}" @click="tab='tasks'">任务 {{ state.todos.length || '' }}</button>
          <button :class="{active:tab==='collab'}" @click="tab='collab'">共享协作 {{ count || '' }}</button>
        </div>
        <Collaborations v-if="state.standalone!==true && tab==='collab'"/>
        <template v-else>
          <div v-if="!state.todos.length" class="m-empty"><CheckCheck :size="30"/>暂无待处理任务</div>
          <button v-for="t in pendingTasks" :key="t.id" class="entry m-row" @click="go(t.conversationId,t.taskId)">
            <span class="m-col m-grow">
              <strong class="m-wrap">{{ t.title }}</strong>
                <span v-if="t.question" class="m-clip">{{ t.question.status==='awaitingReply' ? t.question.text : t.question.reason }}</span>
              <span class="m-muted">{{ room(t.conversationId) }}</span>
            </span>
            <span v-if="t.question" class="m-tag">{{ taskStatusLabel(t.question) }}</span>
            <ChevronRight :size="16"/>
          </button>
        </template>
      </template>
      <template v-else-if="editing">
        <strong class="m-wrap">{{ room(editing.conversationId) }}</strong>
        <span v-if="editing.replyTo" class="m-muted">保留对原消息的回复</span>
        <span v-if="editing.attachment" class="m-muted m-row">
          <Paperclip :size="14"/><span class="m-wrap">{{ editing.attachment.name }} · {{ fileSize(editing.attachment.size) }}</span>
        </span>
        <label class="m-label">编辑待发消息
          <textarea ref="editor" v-model="text" class="m-input" rows="5" maxlength="100000" :disabled="busy"/>
        </label>
        <p v-if="stale" class="m-error" role="alert">消息或权限已变化，无法保存。请复制修改后的文字，再返回待发箱核对。</p>
        <label v-else-if="editing.assignment" class="m-check">
          <input type="checkbox" v-model="confirmed" :disabled="busy || !text.trim()">
          <span class="m-wrap">我已核对最新任务要求，重新授权本次派工（{{ editing.assignment.label }}）</span>
        </label>
        <p v-if="!stale && editing.syncIssue" class="m-muted m-wrap">需核对 · {{ editing.syncIssue }}<br>保存后请查看同步状态。</p>
        <p v-else-if="!stale && awaitingSync(editing)" class="m-muted">编辑不会暂停自动发送。请在发送前保存修改，或返回待发箱删除消息以取消自动发送。</p>
        <p v-else-if="!stale" class="m-muted">只在本机保存。保存后请重新勾选并手动发送。</p>
      </template>
      <template v-else>
        <div v-if="!state.outbox.length" class="m-empty"><Inbox :size="30"/>{{ state.sendingIds?.length?'消息正在发送，请在会话中查看进度。':'没有待发消息' }}</div>
        <template v-else>
          <p v-if="hasAuto" class="m-muted">待同步的消息{{ state.online?'将自动发送':'将在重连后自动发送' }}，无需勾选。发送前可编辑，删除会取消自动发送。</p>
          <p v-if="manualRows.some(item=>!item.problem)" class="m-muted">{{ state.autoSyncMessages?'需手动发送的消息，请核对后单独勾选发送。':'重连后请重新勾选，再手动发送。' }}</p>
          <p v-if="rows.some(item=>item.status==='checking')" class="m-muted">核对中的消息需先确认原回执，请勿重复发送。</p>
        </template>
        <div v-for="item in rows" :key="item.id" class="entry m-row">
          <label class="m-check m-grow" :id="'queued-'+item.id">
            <input type="checkbox" v-model="selection" :value="item.id" :disabled="busy || deleting || item.status!=='pending'">
            <span class="m-grow m-col">
              <span class="m-row"><strong class="m-grow m-clip">{{ room(item.conversationId) }}</strong>
                <span class="m-muted">{{ dateLabel(item.createdAt) }} {{ timeOfDay(item.createdAt) }}</span></span>
              <strong v-if="item.assignment" class="assignment m-wrap">{{ item.assignment.label }}</strong>
              <span v-else class="m-muted">仅发消息</span>
              <span v-if="item.syncIssue" class="problem m-wrap">需核对 · {{ item.syncIssue }}</span>
              <span v-else-if="!item.problem && awaitingSync(item)" class="assignment">待同步</span>
              <span v-else-if="!item.problem && state.autoSyncMessages && item.status==='pending'" class="m-muted">需手动发送</span>
              <span v-if="item.status==='pending' && item.problem" class="problem m-wrap"><template v-if="!item.syncIssue">需核对 · </template>{{ item.problem }}，暂不能发送</span>
              <span v-if="item.forwarded" class="m-muted">转发摘要 · 仅供阅读</span>
              <span v-if="body(item)" class="m-wrap">{{ body(item) }}</span>
              <span v-if="item.attachment" class="m-muted m-row">
                <Paperclip :size="14"/><span class="m-wrap">{{ item.attachment.name }} · {{ fileSize(item.attachment.size) }}</span>
              </span>
              <span v-if="item.status==='checking'" class="m-muted">核对中</span>
              <span v-else-if="item.editBlocked" class="m-muted">{{ item.editBlocked }}</span>
            </span>
          </label>
          <button v-if="item.editable" class="m-text" :aria-describedby="'queued-'+item.id" :disabled="busy || deleting"
            @click="edit(item)"><Pencil :size="14"/>编辑</button>
        </div>
      </template>
    </div>
    <template #footer v-if="which==='outbox' && (editing || state.outbox.length)">
      <div v-if="editing" class="m-end">
        <button class="m-btn" :disabled="busy" @click="edit()">取消编辑</button>
        <button class="m-primary" :disabled="!canSave" @click="save">保存修改</button>
      </div>
      <div v-else class="m-end">
        <span v-if="pending.length" class="summary m-muted" role="status">
          <template v-if="deleting">删除所选的 {{ pending.length }} 条消息（含 {{ assignments }} 条派工）？<template v-if="selectedAuto">删除会取消自动发送。</template></template>
          <template v-else>含 {{ assignments }} 条派工<span v-if="blocked" class="problem"> · 有消息无法发送</span></template>
        </span>
        <template v-if="deleting">
          <button class="m-btn" @click="deleting=false">取消</button>
          <button class="m-danger" :disabled="busy || !pending.length" @click="apply(true)">确认删除</button>
        </template>
        <template v-else>
          <button class="m-btn" @click="deleting=true" :disabled="busy || !pending.length"><Trash2 :size="15"/>删除</button>
          <button v-if="(!state.autoSyncMessages || manualRows.length) && !selectedAuto" class="m-primary" :disabled="busy || !pending.length || !state.online || blocked" @click="apply(false)"><Send :size="15"/>发送所选（{{ pending.length }}）</button>
        </template>
      </div>
    </template>
  </Sheet>
</template>
<style scoped>
.entry { width: 100%; padding: 12px; cursor: pointer; text-align: left; border-radius: 10px; border: 1px solid var(--line); gap: 12px; }
.entry .m-col { gap: 5px; }
.entry label { cursor: pointer; }
.entry:hover { background: var(--soft); }
.entry:has(input:checked) { background: var(--tint); border-color: #b9dfd5; }
.entry .m-wrap { user-select: text; }
.assignment { color: var(--accent-hover); }
.problem { color: var(--danger); }
.summary { margin-right: auto; }
@media (max-width: 430px) { .summary { flex-basis: 100%; } }
</style>
