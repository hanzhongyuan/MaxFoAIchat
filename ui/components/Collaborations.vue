<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Check, Circle, Clock3, Plus, ShieldCheck } from 'lucide-vue-next'
import type { AppState, Conversation } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { activeModel, modelName } from '../model-label.ts'
import { errorText, operationId } from '../host.ts'
import { memberName, nameFor } from '../view.ts'
import Invitation from '../invitations/Invitation.vue'
import TaskCreatorApproval from './TaskCreatorApproval.vue'
type Grant = AppState['collaborations'][number]
type Approval = keyof Grant['approvals']

const props = defineProps<{ chat?: Conversation }>()
const { state, command, me, open } = useDesk()
const project = computed(() => state.value.projects.find(p => p.conversationId === props.chat?.id))
const candidates = computed(() => state.value.agents.filter(a => a.shared && !a.manager && a.ownerId !== me &&
  !props.chat?.memberIds.includes(a.ownerId) && state.value.friends.some(f => f.accountId === a.ownerId)))
const grants = computed(() => state.value.collaborations
  .filter(g => state.value.session?.accountId === me && !state.value.session.locked &&
    [g.requesterId,g.ownerId,g.payerId].includes(me))
  .filter(g => props.chat ? g.conversationId === props.chat.id : ['pending','active'].includes(g.status))
  .sort((a,b) => b.createdAt - a.createdAt))
const labels = {
  invite: '邀请进入此小群', cooperate: '允许智能体处理本次工作',
  memoryHistory: '披露该群全部群记忆和保留的历次修订',
  materials: '提供指定版本的任务资料', payment: '按指定模型承担调用费用'
}
const approvals = Object.keys(labels) as Approval[]
const status = { pending:'待确认', active:'协作中', finished:'已结束', revoked:'已撤销' }
const selected = ref<Record<string,Approval[]>>({})
const showForm = ref(false)
const agentId = ref('')
const taskId = ref('')
const version = ref('')
const payer = ref(me)
const chatModel = computed(() => activeModel(state.value.settings?.model, 'chat'))
const model = ref(chatModel.value?.model ?? '')
watch(() => chatModel.value?.model, (next, previous) => {
  if (!showForm.value && model.value === (previous ?? '')) model.value = next ?? ''
})
const duration = ref<'once'|'longTerm'>('once')
const defaultExpiry = new Date(Date.now()+7*86_400_000)
const expires = ref(new Date(defaultExpiry.getTime()-defaultExpiry.getTimezoneOffset()*60_000).toISOString().slice(0,16))
const busy = ref(false)
const pendingAction = ref('')
const pendingGrant = ref('')
const submitting = computed(() => pendingAction.value==='request')
const error = ref('')
const creationError = ref<{id:string, message:string}>()
const message = ref('')
const op = operationId()
const confirmAction = ref<{id:string, action:'finish'|'revoke', status:Grant['status']}>()
const todo = computed(() => project.value?.tasks.filter(t => !t.assigneeId && t.status==='waiting') ?? [])
const canRequest = computed(() => props.chat?.kind === 'task' && props.chat.ownerId === me)
const relayService = computed(() => {
  switch (chatModel.value?.provider) {
    case 'api': return 'API 对话模型'
    case 'codex': return '本机 Codex'
    case 'local': return '本机对话模型'
    case 'demo': return '本地演示'
  }
})
function relayEnabled(g: Grant) { return state.value.relayEnabled?.includes(g.id) === true }
function relayApproved(g: Grant) { return relayEnabled(g) || state.value.relayApproved?.includes(g.id) === true }
function grantModel(g: Grant) {
  // A different payer's service cannot be inferred from this device's settings.
  return g.payerId === me ? modelName(chatModel.value?.provider, g.modelId) : g.modelId
}
watch(grants, rows => {
  for (const row of rows) selected.value[row.id] ??= []
  // A pending offer can be accepted on another device while this prompt is open.
  const target = confirmAction.value
  if (target && !rows.some(g=>g.id===target.id && g.status===target.status)) confirmAction.value = undefined
}, { immediate:true })
function label(uid: string) {
  if (uid === me) return state.value.session!.username + '（我）'
  return state.value.friends.find(f => f.accountId===uid)?.username || state.value.agents.find(a => a.ownerId === uid)?.ownerName || '其他参与人'
}
function allowed(grant: Grant, key: Approval) {
  if (key==='payment') return me === grant.payerId
  if (key==='cooperate') return me === grant.ownerId
  return me === grant.requesterId
}
// A payment or cooperation request alone gives no access to the task room.
function sourceRoom(g: Grant) {
  const room = state.value.conversations.find(c => c.id === g.conversationId)
  if (room?.kind !== 'task' || room.ownerId !== g.requesterId || g.taskCreation && room.creatorAgentId!==g.agentId ||
    !room.memberIds.includes(me) || room.viewerMembershipStale) return
  if (room.asAgentId && (g.ownerId !== me || g.agentId !== room.asAgentId ||
    g.status !== 'active' || g.expiresAt <= Date.now())) return
  return room
}
function taskName(g: Grant) {
  if (g.requesterId !== me || !state.value.online || !sourceRoom(g)) return g.taskId
  const task = state.value.projects.find(p => p.conversationId === g.conversationId)?.tasks.find(t => t.id === g.taskId)
  return task?.title || g.taskId
}
function pendingCreation(g: Grant) { return !!g.taskCreation && g.status==='pending' }
function revokeLabel(g: Grant) {
  if (!pendingCreation(g)) return '撤销协作'
  return g.ownerId===me ? '拒绝代建' : '撤销申请'
}
async function run(action: string, input: Record<string,unknown>) {
  if (busy.value) return false
  busy.value = true
  pendingAction.value = action
  pendingGrant.value = String(input.id ?? '')
  error.value = message.value = ''
  creationError.value = undefined
  try {
    const grant = grants.value.find(g=>g.id===input.id)
    await command('collaboration.' + action,input)
    message.value = ({request:'已发起申请，请逐项确认授权',authorize:'已确认所选授权',activate:'已加入任务小群',
      startTask:'任务小群已创建，等待群主派工',finish:'协作已结束',revoke:grant && pendingCreation(grant)
        ? grant.ownerId===me ? '已拒绝代建申请' : '已撤销代建申请' : '协作授权已撤销'} as Record<string,string>)[action]
    confirmAction.value = undefined
    return true
  } catch (e) {
    if (action==='startTask') creationError.value = {id:pendingGrant.value,message:errorText(e)}
    else error.value = errorText(e)
    return false
  }
  finally { pendingAction.value = pendingGrant.value = ''; busy.value = false }
}
async function request() {
  if (busy.value || !showForm.value || !canRequest.value || !props.chat) return
  const work=taskId.value.trim()
  if(!/^[\p{L}\p{N}_.:@/-]+$/u.test(work) || ['__proto__','constructor'].includes(work)) {
    error.value='任务编号请使用文字、数字、短横线或下划线，不要包含空格'
    return
  }
  if(project.value?.tasks.some(t=>t.id===work && (t.assigneeId || t.status!=='waiting')) ||
    grants.value.some(g=>g.taskId===work)) {
    error.value='本群已有同编号的工作或协作，请使用新编号'
    return
  }
  const expiresAt = new Date(expires.value).getTime()
  if (!Number.isFinite(expiresAt) || expiresAt<=Date.now()) { error.value='请选择未来的截止时间'; return }
  const input = { conversationId: props.chat.id, agentId: agentId.value, taskId:taskId.value.trim(),
    materialVersion:version.value.trim(), modelId:model.value.trim(), payerId:payer.value, expiresAt, duration:duration.value }
  if (await run('request', { ...input, requestId:op.for(input) })) {
    op.clear()
    showForm.value = false
    agentId.value = taskId.value = version.value = ''
  }
}
async function authorize(g: Grant) {
  if (g.taskCreation) return
  const approvals = Object.fromEntries(selected.value[g.id].filter(k => !g.approvals[k] && allowed(g,k)).map(k => [k,true]))
  if (Object.keys(approvals).length && await run('authorize',{id:g.id, approvals})) selected.value[g.id] = []
}
async function relay(g: Grant, allow: boolean) {
  if (!state.value.online || (allow && chatModel.value?.model !== g.modelId)) return
  if (await run('relay',{ id:g.id, allow, modelId:g.modelId, materialVersion:g.materialVersion })) {
    message.value = allow ? '已允许本机为本次任务代发一次' : '已取消本机代发，已发出的请求无法收回'
  }
}
</script>
<template>
  <section class="m-form">
    <div v-if="canRequest && !showForm" class="m-row">
      <p class="m-muted m-grow">外部智能体只加入当前小群。</p>
      <button class="m-btn m-sm" :disabled="submitting" @click="showForm=true"><Plus :size="14"/>发起申请</button>
    </div>
    <form v-if="canRequest && showForm" @submit.prevent="request" class="m-form application">
      <strong>邀请外部智能体</strong>
      <p v-if="!candidates.length" class="m-tip">没有符合条件的名片。请先添加真人好友，请对方开放智能体名片。已在群内的所有者不能通过此入口再次加入。</p>
      <template v-else>
        <label class="m-label">智能体
          <select v-model="agentId" class="m-input" required :disabled="submitting"><option value="" disabled>选择好友分享的智能体</option>
            <option v-for="a in candidates" :key="a.id" :value="a.id">{{ nameFor(state,a.id) }} · {{ a.role }}</option>
          </select>
        </label>
        <label class="m-label">协作任务编号
          <input v-model="taskId" class="m-input" maxlength="128" required :disabled="submitting" placeholder="例如，英文版核对-01" :list="todo.length?'free-work':undefined">
          <datalist v-if="todo.length" id="free-work"><option v-for="t in todo" :key="t.id" :value="t.id">{{ t.title }}</option></datalist>
        </label>
        <p class="m-muted">使用本群唯一的新编号{{ todo.length?'，也可选择未派发的待办':'' }}。加入小群后，请通过「指派」点名并发送文字要求。</p>
        <label class="m-label">资料及版本<input v-model="version" class="m-input" maxlength="128" required :disabled="submitting" placeholder="只描述获准资料与版本，勿填写正文"></label>
        <label class="m-label">协作模型<input v-model="model" required class="m-input" maxlength="128" :disabled="submitting" placeholder="与对方协商的准确模型名"></label>
        <label class="m-label">付款方<select class="m-input" v-model="payer" required :disabled="submitting">
          <option :value="me">{{ label(me) }}</option>
          <option v-for="f in state.friends" :value="f.accountId" :key="f.accountId">{{ f.username }}</option>
        </select></label>
        <label class="m-label">授权范围<select v-model="duration" class="m-input" :disabled="submitting"><option value="once">仅本次任务</option><option value="longTerm">长期协作</option></select></label>
        <label class="m-label">截止时间<input v-model="expires" type="datetime-local" required class="m-input" :disabled="submitting"></label>
        <p class="m-tip">申请信息对参与授权的各方可见。各项授权须分别确认，申请本身不会开放聊天记录或附件。</p>
      </template>
      <p v-if="submitting" class="m-muted" role="status">正在提交申请，请等待回执。</p>
      <div class="m-end"><button type="button" class="m-btn" :disabled="submitting" @click="showForm=false">取消</button>
        <button v-if="candidates.length" class="m-primary" :disabled="busy" :aria-busy="submitting">提交申请</button></div>
    </form>
    <p v-if="error" class="m-error" role="alert">{{ error }}</p>
    <p v-if="message" class="m-muted" role="status">{{ message }}</p>
    <p v-if="!grants.length && !showForm" class="m-empty">暂无共享协作</p>
    <article v-for="g in grants" :key="g.id" class="grant">
      <div class="m-row">
        <ShieldCheck :size="17"/><strong class="m-grow" :class="g.taskCreation?'m-wrap':'m-clip'">{{ g.taskCreation ? memberName(state,g.agentId) : nameFor(state,g.agentId) }}</strong><span class="m-tag">{{ status[g.status] }}</span>
      </div>
      <template v-if="g.taskCreation">
        <strong class="m-wrap">代建任务小群 · <bdi>{{ g.taskCreation.title }}</bdi></strong>
        <p class="m-wrap">任务编号 · <bdi>{{ g.taskId }}</bdi></p>
      </template>
      <template v-else>
        <p class="m-wrap">{{ taskName(g) }}</p>
        <p class="m-wrap">来源小群 · <bdi>{{ (state.online && sourceRoom(g)?.title) || '群名不可见，请核对申请编号' }}</bdi></p>
      </template>
      <p class="m-muted m-wrap">申请编号 <bdi class="request-id">{{ g.id }}</bdi></p>
      <p class="m-muted m-wrap">申请人 {{ label(g.requesterId) }} · 付款方 {{ label(g.payerId) }}<br>模型 {{ g.taskCreation ? g.modelId : grantModel(g) }} · 资料 {{ g.materialVersion }}</p>
      <p class="m-muted m-row"><Clock3 :size="14"/>{{ g.duration==='once'?'仅此任务':'长期' }} · 至 {{ new Date(g.expiresAt).toLocaleString('zh-CN') }}</p>
      <template v-if="pendingCreation(g)">
        <TaskCreatorApproval v-if="me===g.ownerId" :grant="g" :busy="busy || confirmAction?.id===g.id"
          :starting="pendingAction==='startTask' && pendingGrant===g.id" @approve="run('startTask',$event)"/>
        <p v-else class="m-tip">等待智能体主人确认协作和代建。项目群成员、消息或调度状态变化后，请撤销并重新申请。建群后需另行派工和批准本机代发。</p>
        <p v-if="creationError?.id===g.id" class="m-error" role="alert">{{ creationError.message }}<br>如项目已变化，请让群主重新申请。</p>
      </template>
      <template v-else-if="g.status==='pending'">
        <p v-if="g.payerId===me && g.ownerId!==me" class="m-tip">付款授权不会开启本机代发。协作生效后，请在「待我处理」的「共享协作」中单独批准代发设备。</p>
        <div class="checks">
          <label v-for="k in approvals" :key="k" class="m-check">
            <Check v-if="g.approvals[k]" class="ok" :size="16"/>
            <input v-else-if="allowed(g,k)" :value="k" v-model="selected[g.id]" :disabled="busy" type="checkbox">
            <Circle v-else :size="16" class="wait"/>
            <span>{{ labels[k] }}{{ !g.approvals[k] && !allowed(g,k) ? '（待对方确认）' : '' }}</span>
          </label>
        </div>
        <button v-if="selected[g.id]?.some(k=>!g.approvals[k])" class="m-primary m-sm" @click="authorize(g)" :disabled="busy">确认所选授权</button>
      </template>
      <section v-if="g.status==='active' && g.payerId===me && g.ownerId!==me && g.approvals.payment"
        class="relay" aria-label="本机代发">
        <strong v-if="relayEnabled(g)">已允许本机代发</strong>
        <strong v-else-if="relayApproved(g)">对话模型配置已变更，代发已暂停</strong>
        <strong v-else>本机代发未启用</strong>
        <p>本机可读群主确认的摘录和回信，仅向指定的对话模型代发一次纯文字请求。回信交给受托方提交到小群。代发不开放群历史或附件。</p>
        <p v-if="!state.online">请联网后核对授权。</p>
        <p v-else-if="chatModel?.model!==g.modelId" class="m-wrap">请先在「设置 → 岗位」中将日常对话模型设为「{{ grantModel(g) }}」。</p>
        <template v-else>
          <p class="m-muted m-wrap">{{ relayService }}<template v-if="grantModel(g)!==relayService"> · {{ grantModel(g) }}</template></p>
          <p v-if="chatModel?.provider==='api'">摘录将发送至你配置的 API 服务。</p>
          <p v-else-if="chatModel?.provider==='codex'">摘录由本机 Codex 处理，计入当前登录的 Codex 账号用量。</p>
        </template>
        <div class="m-end">
          <button v-if="relayApproved(g)" class="m-btn m-sm" :disabled="busy || !state.online" @click="relay(g,false)">取消本机代发</button>
          <button v-if="!relayEnabled(g)" class="m-primary m-sm" :disabled="busy || !state.online || chatModel?.model!==g.modelId"
            @click="relay(g,true)">{{ relayApproved(g) ? '重新批准本机代发' : '允许本机代发一次' }}</button>
        </div>
      </section>
      <Invitation v-if="!g.taskCreation && me===g.requesterId && sourceRoom(g)" :grant="g" :authorized="approvals.every(k=>g.approvals[k]===true)" v-model:busy="busy"
        @start="error=message='';confirmAction=undefined" @activate="run('activate',{id:g.id})"/>
      <button v-if="g.taskCreation && !chat && g.status==='active' && sourceRoom(g)" class="m-primary m-sm"
        :disabled="busy || !state.online" @click="open(g.conversationId)">进入任务小群</button>
      <div v-if="['pending','active'].includes(g.status)" class="m-end">
        <template v-if="confirmAction?.id===g.id">
          <p v-if="pendingAction===confirmAction.action" class="m-muted" role="status">{{ pendingCreation(g)?'正在处理代建申请…':pendingAction==='revoke'?'正在撤销协作授权…':'正在结束协作…' }}</p>
          <p v-else-if="pendingCreation(g)" class="m-muted m-wrap">{{ revokeLabel(g) }}「<bdi>{{ g.taskCreation?.title }}</bdi>」后，本次授权失效。</p>
          <p v-else class="m-muted">将终止本次授权，已交付记录保留。</p>
          <button class="m-btn m-sm" :disabled="busy" @click="confirmAction=undefined">取消</button>
          <button class="m-danger m-sm" :disabled="busy || (!!g.taskCreation && !state.online)" @click="run(confirmAction!.action,{id:g.id})">{{ confirmAction.action==='finish'?'确认结束':pendingCreation(g) && g.ownerId===me?'确认拒绝':'确认撤销' }}</button>
        </template>
        <template v-else>
          <button class="m-text danger" :disabled="busy || (!!g.taskCreation && !state.online)" @click="confirmAction={id:g.id,action:'revoke',status:g.status}">{{ revokeLabel(g) }}</button>
          <button v-if="g.status==='active' && g.requesterId===me" class="m-btn m-sm" :disabled="busy || (!!g.taskCreation && !state.online)" @click="confirmAction={id:g.id,action:'finish',status:g.status}">结束协作</button>
        </template>
      </div>
    </article>
  </section>
</template>
<style scoped>
.grant, .application { border: 1px solid var(--line); padding: 15px; border-radius: 12px; }
.grant { display: flex; flex-direction: column; gap: 8px; }
.request-id { user-select: all; }
.relay { display: grid; gap: 7px; background: var(--soft); border-radius: 10px; font-size: 13px; padding: 12px; }
.checks { border-block: 1px solid var(--line); padding: 7px 0; }
.checks label { padding: 4px 0; }
.checks .ok { color: var(--accent); }
.checks .wait { color: #bbc6c7; }
.grant > .m-primary { align-self: flex-end; }
</style>
