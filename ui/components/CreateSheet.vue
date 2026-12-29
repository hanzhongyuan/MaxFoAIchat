<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { ArrowRight, LoaderCircle, Plus, UserPlus } from 'lucide-vue-next'
import type { Agent, AgentProfileDraft, AppState, Input } from '../../src/shared/api.ts'
import { isSpecialistTemplate } from '../../src/shared/template-groups.ts'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { canRequestPrivateChat, memberName, privateChatStatus, type CreateType } from '../view.ts'
import Face from './Face.vue'
import AgentFields from './AgentFields.vue'
import { queuedDirectoryNotice } from './DirectoryOutbox.vue'
import Sheet from './Sheet.vue'

const props = defineProps<{ kind: Exclude<CreateType,'friend'>, parentId?: string, restore?: Input }>()
const emit = defineEmits<{ close: [] }>()
const formId = useId()
const { state, command, notify, me, created, create, directoryJob, createChat } = useDesk()
const standalone = computed(() => state.value.standalone === true)
const label = {
  friend: '添加好友', newAgent: '创建智能体', ai: '与智能体聊天', agent: '发起 AI 互聊', link: '添加 AI 好友',
  direct: '新建私聊', group: '创建真人群', project: '新建项目群', task: '新建任务小群'
}
const title = ref('')
const role = ref('')
type Template = NonNullable<AppState['templates']>[number]
const useTemplate = ref(false)
const template = ref<Template>()
const templateRevision = ref<string>()
const staleTemplate = ref('')
const profile = ref<AgentProfileDraft>({})
const catalogRevision = ref<string>()
const groups = computed(() => [
  {label:'常用模板', items:state.value.templates?.filter(t => !isSpecialistTemplate(t.id))},
  {label:'专业模板', items:state.value.templates?.filter(t => isSpecialistTemplate(t.id))}
].filter(group => group.items?.length))
const changed = computed(() => !!staleTemplate.value || !!template.value && templateRevision.value !== state.value.templateRevision)
const modelChanged = computed(() => !!profile.value.profileId && catalogRevision.value !== state.value.modelCatalog?.revision)
watch(() => profile.value.profileId, () => { catalogRevision.value = state.value.modelCatalog?.revision }, {flush:'sync'})
// Keep each draft while comparing templates. A directory refresh must not
// overwrite a preview or silently switch an edited copy to new instructions.
const drafts = new Map<string, {title:string,role:string,instructions?:string,projectInstructions?:string}>()
function choose(t?:Template) {
  const previous = staleTemplate.value || template.value?.id || ''
  const current = {title:title.value,role:role.value,instructions:profile.value.instructions,
    projectInstructions:profile.value.projectInstructions}
  drafts.set(previous, current)
  if (staleTemplate.value && !t) drafts.set('', current)
  staleTemplate.value = ''
  template.value = t
  templateRevision.value = state.value.templateRevision
  const draft = drafts.get(t?.id ?? '')
  title.value = draft?.title ?? t?.name ?? ''
  role.value = t?.role ?? draft?.role ?? ''
  profile.value = {...profile.value,instructions:draft?.instructions,projectInstructions:draft?.projectInstructions}
  error.value = ''
}
function mode(on:boolean) {
  if (useTemplate.value === on) return
  useTemplate.value = on
  choose()
}
function loadTemplate(event:Event) {
  const id = (event.target as HTMLSelectElement).value
  choose(state.value.templates?.find(t => t.id === id))
}
function changeName(event:Event) {
  const next = (event.target as HTMLInputElement).value
  if (directoryJob && next.trim() !== title.value.trim()) error.value = ''
  const t = template.value
  const text = profile.value.instructions
  if (t && text && t.instructions?.startsWith('你是'+t.name+'，负责'+t.role+'。')) {
    const intro = (name:string) => '你是' + (name.trim() || t.name) + '，负责' + t.role + '。'
    const previous = intro(title.value)
    if (text.startsWith(previous)) profile.value.instructions = intro(next) + text.slice(previous.length)
  }
  title.value = next
}
function changeRole(event:Event) {
  role.value = (event.target as HTMLInputElement).value
  if (template.value && role.value !== template.value.role) template.value = undefined
}
function newAgent(): Input {
  const name = title.value.trim()
  const t = template.value
  const {profileId,effort} = profile.value
  const instructions = profile.value.instructions?.trim()
  const projectInstructions = profile.value.projectInstructions?.trim()
  const defaults = t?.instructions?.replace('你是'+t.name, () => '你是'+name)
  const personal:AgentProfileDraft = {}
  if (instructions && instructions !== defaults) personal.instructions = instructions
  if (projectInstructions) personal.projectInstructions = projectInstructions
  if (profile.value.capabilities && Object.keys(profile.value.capabilities).length) personal.capabilities={...profile.value.capabilities}
  if (profileId) {
    personal.profileId = profileId
    if (effort) personal.effort = effort
  }
  return {
    name,role:role.value.trim(),shared:!standalone.value && shared.value,
    ...(t && {templateId:t.id,templateRevision:templateRevision.value}),
    ...(Object.keys(personal).length && {profile:personal}),
    ...(profileId && {catalogRevision:catalogRevision.value})
  }
}
const shared = ref(false)
const goal = ref('')
const disclosure = ref(false)
const friend = ref('')
const members = ref<string[]>([])
const agents = ref<string[]>([])
const from = ref('')
const to = ref('')
const linkId = ref('')
const busy = ref(false)
const error = ref('')
const op = operationId()
let retry: { body:string, id:string } | undefined
// Restore only the form's own fields. Keep the failed job's private draft
// detached from edits, and never apply a newer template without confirmation.
function restoreAgent(input: Input) {
  const text = (value: unknown) => typeof value === 'string' ? value : ''
  title.value = text(input.name)
  role.value = text(input.role)
  shared.value = input.shared === true
  const id = text(input.templateId)
  useTemplate.value = !!id
  templateRevision.value = text(input.templateRevision) || undefined
  const original = state.value.templates?.find(t => t.id === id && t.role === role.value)
  template.value = original && templateRevision.value === state.value.templateRevision ? original : undefined
  staleTemplate.value = template.value ? '' : id
  const draft: AgentProfileDraft = {}
  if (input.profile && typeof input.profile === 'object' && !Array.isArray(input.profile)) {
    const { instructions, projectInstructions, profileId, effort, capabilities } = input.profile as Input
    if (typeof instructions === 'string') draft.instructions = instructions
    if (typeof projectInstructions === 'string') draft.projectInstructions = projectInstructions
    if (typeof profileId === 'string' && profileId) {
      draft.profileId = profileId
      if (effort === 'default' || effort === 'low' || effort === 'medium' || effort === 'high') draft.effort = effort
    }
    if (capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)) {
      draft.capabilities = Object.fromEntries(Object.entries(capabilities).filter(([,v]) => typeof v === 'boolean'))
    }
  }
  profile.value = draft
  // The synchronous profile watcher uses today's catalog for new choices.
  catalogRevision.value = text(input.catalogRevision) || undefined
  if (typeof input.requestId === 'string' && input.requestId && !changed.value) {
    retry = { body:JSON.stringify(newAgent()), id:input.requestId }
  }
}
if (props.kind === 'newAgent' && props.restore) restoreAgent(props.restore)
const own = computed(() => state.value.agents.filter(a => a.ownerId === me && !a.manager))
const candidates = computed(() => standalone.value ? own.value : state.value.agents.filter(a => !a.manager))
const eligible = computed(() => candidates.value.filter(a => {
  const current = own.value.find(f => f.id === from.value)
  if (!current || a.id === current.id || (a.ownerId !== me && (!current.shared || !a.shared))) return false
  return !state.value.links.some(link => ['accepted','pending'].includes(link.status) &&
    [link.fromAgentId,link.toAgentId].includes(a.id) && [link.fromAgentId,link.toAgentId].includes(current.id))
}))
const links = computed(() => {
  const ids = standalone.value ? new Set(own.value.map(a=>a.id)) : undefined
  return state.value.links.filter(l => l.status === 'accepted' && (!ids || ids.has(l.fromAgentId) && ids.has(l.toAgentId)))
})
const isProject = computed(() => props.kind === 'project' || props.kind === 'task')
const creatorAgentId = ref('')
const parent = computed(() => props.kind === 'task' && props.parentId
  ? state.value.conversations.find(c => c.id === props.parentId && c.kind === 'project' &&
    c.ownerId === me && !c.asAgentId && c.memberIds.includes(me) &&
    c.members?.some(m => m.accountId === me && !m.asAgentId))
  : undefined)
const delegates = computed(() => {
  const p = parent.value
  if (!p?.revision) return []
  return own.value.filter(a => p.agentIds.includes(a.id) && a.id !== p.managerId &&
    !p.members?.some(m => m.asAgentId === a.id))
})
const inviteFriends = computed(() => {
  if (standalone.value) return []
  if (!creatorAgentId.value) return state.value.friends
  const p = parent.value
  return state.value.friends.filter(f => f.accountId !== me && p?.memberIds.includes(f.accountId) &&
    p.members?.some(m => m.accountId === f.accountId && !m.asAgentId))
})
const inviteAgents = computed(() => creatorAgentId.value ? delegates.value : own.value)
const invalidCreator = computed(() => !!creatorAgentId.value && !delegates.value.some(a => a.id === creatorAgentId.value))
const agentIds = computed(() => creatorAgentId.value && !invalidCreator.value
  ? [...new Set([creatorAgentId.value, ...agents.value])] : agents.value)
const invalidInvite = computed(() => !!creatorAgentId.value && (
  members.value.some(id => !inviteFriends.value.some(f => f.accountId === id)) ||
  agents.value.some(id => !delegates.value.some(a => a.id === id))))
// Only the chosen initiator joins automatically. Recheck disclosure for a changed audience.
watch([creatorAgentId, () => parent.value?.revision, invalidCreator, invalidInvite], () => {
  if (invalidInvite.value) {
    members.value = members.value.filter(id => inviteFriends.value.some(f => f.accountId === id))
    agents.value = agents.value.filter(id => delegates.value.some(a => a.id === id))
  }
  disclosure.value = false
  error.value = ''
})
watch([members, agents], () => { if (creatorAgentId.value) disclosure.value = false })
// Re-open a failed room draft without carrying consent across a change of
// audience. An unchanged resubmission retains its original idempotency key.
if (props.restore && ['project','task','group'].includes(props.kind)) {
  const {requestId,...draft} = props.restore
  title.value = typeof draft.title === 'string' ? draft.title : ''
  goal.value = typeof draft.goal === 'string' ? draft.goal : ''
  if (typeof draft.creatorAgentId === 'string' && delegates.value.some(a => a.id === draft.creatorAgentId)) {
    creatorAgentId.value = draft.creatorAgentId
  }
  if (Array.isArray(draft.memberIds)) members.value = draft.memberIds.filter(id => inviteFriends.value.some(f=>f.accountId===id))
  if (Array.isArray(draft.agentIds)) agents.value = draft.agentIds.filter(id => inviteAgents.value.some(a=>a.id===id))
  if (typeof requestId==='string') retry={id:requestId,body:JSON.stringify(draft)}
}
const missing = computed(() => {
  if (props.kind === 'link' && own.value.length < (standalone.value ? 2 : 1) || props.kind === 'ai' && !candidates.value.length) return 'newAgent'
  if (props.kind === 'direct' && !state.value.friends.length) return 'friend'
  if (props.kind === 'agent' && !links.value.length) return 'link'
})
const options = computed(() => props.kind === 'link' ? eligible.value : candidates.value)
const selectedLink = computed(() => links.value.find(l => l.id===linkId.value))
const canChoose = (a: Agent) => props.kind==='link' || canRequestPrivateChat(state.value,a)
const submitLabel = computed(() => props.kind === 'link' ? standalone.value ? '建立 AI 好友关系' : '发送申请'
  : ['ai','agent','direct'].includes(props.kind) ? '进入会话' : creatorAgentId.value ? '确认代建' : '创建')
const canSubmit = computed(() => {
  if (busy.value || missing.value) return false
  if (props.kind === 'task' && !parent.value) return false
  if (invalidCreator.value || invalidInvite.value) return false
  switch (props.kind) {
    case 'newAgent': return Boolean(title.value.trim() && role.value.trim() && !changed.value && !modelChanged.value &&
      (profile.value.instructions?.length ?? 0) <= 8000 && (profile.value.projectInstructions?.length ?? 0) <= 8000)
    case 'direct': return Boolean(friend.value)
    case 'agent': return !!selectedLink.value
    case 'ai': case 'link': return options.value.some(a=>a.id===to.value && canChoose(a))
    case 'group': return Boolean(title.value.trim() && members.value.length)
    default: return Boolean(title.value.trim() && (!members.value.length && !agentIds.value.length || disclosure.value))
  }
})
watch(from, () => { to.value = '' })
async function submit() {
  if (!canSubmit.value) return
  busy.value = true
  error.value = ''
  let action = 'create'
  let input: Input
  try {
    switch (props.kind) {
      case 'newAgent':
        action = 'agent.create'
        input = newAgent()
        break
      case 'direct': input = { kind: 'direct', memberIds: [friend.value] }; break
      case 'link': action = 'agent.link'; input = { fromAgentId: from.value, toAgentId: to.value }; break
      case 'ai': input = { kind: 'ai', agentIds: [to.value] }; break
      case 'agent': {
        const link = links.value.find(l => l.id === linkId.value)
        if (!link) throw new Error('这份互聊授权已经失效')
        input = { kind: 'agent', agentIds: [link.fromAgentId,link.toAgentId] }
        break
      }
      default:
        input = { kind: props.kind, title: title.value.trim(), memberIds: members.value, agentIds: agentIds.value,
          parentId: props.parentId, goal: goal.value.trim() || undefined, memoryHistory: disclosure.value,
          ...(creatorAgentId.value && { creatorAgentId: creatorAgentId.value, creatorConfirmed: true, parentRevision: parent.value?.revision }) }
    }
    const requestId = retry && retry.body === JSON.stringify(input)
      ? retry.id : op.for([action,input])
    if (action === 'create' && createChat) {
      if (createChat({...input, requestId})) emit('close')
      else error.value = '这个会话正在处理中，请稍后再试。'
      return
    }
    if (action === 'agent.create' && directoryJob) {
      const name = String(input.name).trim()
      if (directoryJob({ action, input:{...input, requestId}, key:'agent:'+name,
        label:'正在创建「'+name+'」…', success:'已创建「'+name+'」' })) emit('close')
      else error.value = '同名智能体正在处理中，请稍后再试或修改名称。'
      return
    }
    const result = await command(action, { ...input, requestId })
    const saved = queuedDirectoryNotice(result)
    if (saved) notify(saved)
    else if (props.kind === 'link') notify(standalone.value ? '已建立 AI 好友关系，可以发起互聊' : '已提交 AI 好友申请，可在通讯录查看状态')
    else created()
    emit('close')
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
</script>
<template>
  <Sheet :title="label[kind]" :width="kind==='newAgent' ? 550 : 460" :busy="busy" @close="emit('close')">
    <form :id="formId" class="m-form" @submit.prevent="submit">
      <template v-if="missing">
        <p v-if="standalone">{{ missing==='link' ? '先让两个智能体成为 AI 好友，即可发起互聊。' : kind==='link' ? 'AI 互聊需要至少两个智能体。' : '先创建一个自己的智能体。' }}</p>
        <p v-else>{{ missing==='friend' ? '先添加好友，对方接受后就可以私聊。'
          : missing==='link' ? '双方所有者同意互聊后，就可以发起会话。' : '先创建一个自己的智能体。' }}</p>
        <button type="button" class="m-primary" @click="create(missing)"><Plus :size="16"/>{{ label[missing] }}</button>
      </template>
      <template v-else-if="kind==='newAgent'">
        <div v-if="groups.length || changed" class="m-tabs" role="group" aria-label="创建方式">
          <button type="button" :disabled="busy" :class="{active:!useTemplate}" :aria-pressed="!useTemplate" @click="mode(false)">从零创建</button>
          <button type="button" :disabled="busy" :class="{active:useTemplate}" :aria-pressed="useTemplate" @click="mode(true)">使用模板</button>
        </div>
        <label v-if="useTemplate && groups.length" class="m-label">岗位模板
          <select class="m-input" aria-label="岗位模板" :value="changed ? '' : template?.id ?? ''" :disabled="busy" @change="loadTemplate">
            <option value="">选择模板，查看完整指令</option>
            <optgroup v-for="group in groups" :label="group.label" :key="group.label">
              <option v-for="t in group.items" :key="t.id" :value="t.id">{{ t.name }} · {{ t.role }}</option>
            </optgroup>
          </select>
          <span v-if="template" class="m-muted">{{ template.description }} 修改岗位将切换为自定义。</span>
        </label>
        <p v-if="changed" class="m-tip" role="alert">模板目录已更新，当前草稿已保留。请{{ groups.length ? '重新选择模板或切换到「从零创建」' : '切换到「从零创建」' }}，核对后再创建。</p>
        <div class="identity">
          <label class="m-label">名称<input :value="title" @input="changeName" data-focus :disabled="busy" class="m-input" maxlength="64" placeholder="为智能体取个名字" required></label>
          <label class="m-label">岗位<input :value="role" @input="changeRole" :disabled="busy" class="m-input" maxlength="128" placeholder="例如，产品分析师" required></label>
        </div>
        <AgentFields v-model="profile" :disabled="busy" :template="template" :name="title"/>
        <p v-if="modelChanged" class="m-tip" role="alert">模型列表已更新，请重新选择个人对话模型。</p>
        <label v-if="!standalone" class="m-check"><input v-model="shared" :disabled="busy" type="checkbox">允许真人好友查看名片</label>
        <p v-if="!standalone && shared" class="m-muted">名片只显示身份与岗位。使用、复制和协作需要另行授权。</p>
      </template>
      <template v-else-if="kind==='direct'">
        <label class="m-label">好友
          <select v-model="friend" data-focus class="m-input" required><option value="" disabled>选择好友</option>
            <option v-for="f in state.friends" :value="f.accountId" :key="f.accountId">{{ f.username }}</option>
          </select>
        </label>
      </template>
      <template v-else-if="kind==='agent'">
        <label class="m-label">已授权互聊的智能体
          <select v-model="linkId" data-focus class="m-input" required><option value="" disabled>选择一对 AI 好友</option>
            <option v-for="l in links" :key="l.id" :value="l.id">{{ memberName(state,l.fromAgentId) }} ⇄ {{ memberName(state,l.toAgentId) }}</option>
          </select>
        </label>
        <p v-if="selectedLink" class="m-wrap">{{ memberName(state,selectedLink.fromAgentId) }} ⇄ {{ memberName(state,selectedLink.toAgentId) }}</p>
        <p v-if="!standalone" class="m-muted">互聊授权仅用于交流。处理任务还须取得独立的协作授权。</p>
      </template>
      <template v-else-if="kind==='link' || kind==='ai'">
        <label v-if="kind==='link'" class="m-label">我的智能体
          <select v-model="from" data-focus class="m-input" required><option value="" disabled>选择发起方</option>
            <option v-for="a in own" :value="a.id" :key="a.id">{{ memberName(state,a.id) }} · {{ a.role }}{{ standalone || a.shared ? '' : '（仅自己）' }}</option>
          </select>
        </label>
        <label class="m-label">{{ kind==='link'?'对方智能体':'智能体' }}
          <select v-model="to" class="m-input" required :disabled="!options.length"><option value="" disabled>选择智能体</option>
            <option v-for="a in options" :value="a.id" :key="a.id" :disabled="!canChoose(a)">{{ memberName(state,a.id) }} · {{ a.role }}{{ kind==='ai' && a.ownerId!==me ? ' · '+privateChatStatus(state,a) : '' }}</option>
          </select>
        </label>
        <p v-if="to && canSubmit" class="m-wrap">
          <template v-if="kind==='link'">{{ memberName(state,from) }} → </template>{{ memberName(state,to) }}
        </p>
        <p v-if="kind==='link'" class="m-muted">{{ standalone ? '选择两个智能体成为 AI 好友。已成为好友的组合不会重复显示。' : '仅申请 AI 互聊。跨账号申请需双方都开放名片，已申请或已成为好友的智能体不重复显示。' }}</p>
      </template>
      <template v-else>
        <label class="m-label">群名称<input data-focus v-model="title" class="m-input" maxlength="80" required placeholder="输入群名称"></label>
        <label v-if="isProject" class="m-label">{{ kind==='task'?'任务说明':'项目目标' }}
          <textarea v-model="goal" rows="3" class="m-input" maxlength="4000" placeholder="可选，说明要完成的工作和交付要求"></textarea>
        </label>
        <div v-if="delegates.length || creatorAgentId" class="m-row">
          <label for="task-creator">发起方式</label>
          <select id="task-creator" class="m-input m-grow" v-model="creatorAgentId" :disabled="busy">
            <option value="">本人发起</option>
            <option v-if="invalidCreator" :value="creatorAgentId" disabled>原代建智能体已不可用</option>
            <option v-for="a in delegates" :key="a.id" :value="a.id">委托 {{ memberName(state,a.id) }} 代建 · {{ a.role }}</option>
          </select>
        </div>
        <p v-if="kind==='task' && !parent" class="m-error" role="alert">项目群身份已变化，请关闭后重新核对。</p>
        <p v-else-if="invalidCreator" class="m-error" role="alert">请重新选择发起方式。</p>
        <p v-else-if="kind==='task'" class="m-muted">小群沿用项目群的{{ standalone ? '' : '真人' }}群主，另设独立 AI 管理员，可读取小群公开消息。
          <template v-if="creatorAgentId">代建智能体会作为成员加入。{{ standalone ? '可邀请项目群内的其他智能体。' : '仅可邀请项目群内的真人好友和自己的智能体。' }}</template>
        </p>
        <p v-else-if="isProject" class="m-muted">群内会独立配置 AI 管理员，可读取群里的公开消息。<template v-if="!standalone">外部智能体在小群内按任务申请协作。</template></p>
        <section v-if="!standalone && (!creatorAgentId || inviteFriends.length)">
          <h3>邀请真人好友 <span>{{ members.length }} 人</span></h3>
          <div class="choices m-scroll" v-if="inviteFriends.length">
            <label class="m-check" v-for="f in inviteFriends" :key="f.accountId">
              <input type="checkbox" v-model="members" :value="f.accountId"><Face :name="f.username" :size="26" :seed="f.accountId"/><span class="m-clip">{{ f.username }}</span>
            </label>
          </div>
          <button v-else type="button" class="m-text" @click="create('friend')"><UserPlus :size="15"/>添加好友</button>
        </section>
        <section v-if="isProject">
          <h3>我的智能体 <span>已选 {{ agentIds.length }} 个</span></h3>
          <div class="choices m-scroll" v-if="inviteAgents.length">
            <label class="m-check" v-for="a in inviteAgents" :key="a.id">
              <input v-if="a.id===creatorAgentId" type="checkbox" checked disabled>
              <input v-else type="checkbox" v-model="agents" :value="a.id">
              <Face :name="a.name" kind="ai" :size="26" :seed="a.id"/>
              <span class="m-wrap">{{ memberName(state,a.id) }} · {{ a.role }}</span>
              <span v-if="a.id===creatorAgentId" class="m-tag">代建</span>
            </label>
          </div>
          <p v-else class="m-muted">暂无可选智能体。可先创建智能体，再将它加入项目。</p>
        </section>
      </template>
      <label v-if="isProject && (members.length || agentIds.length)" class="m-check m-tip">
        <input type="checkbox" v-model="disclosure">允许加入者查看该群全部群记忆和保留的历次修订。源聊天和附件按各自权限提供。
      </label>
      <p v-if="!standalone && !state.online && state.directoryOutbox && !missing && ['newAgent','group','project','task'].includes(kind)"
        class="m-tip">离线提交会先存本机，联网同步后才会创建。</p>
      <p v-if="error && kind!=='newAgent'" role="alert" class="m-error">{{ error }}</p>
      <div v-if="!missing && kind!=='newAgent'" class="m-end">
        <button type="button" :disabled="busy" class="m-btn" @click="emit('close')">取消</button>
        <button type="submit" class="m-primary" :disabled="!canSubmit">{{ submitLabel }}
          <LoaderCircle v-if="busy" class="m-spinner" :size="16"/><ArrowRight v-else :size="16"/>
        </button>
      </div>
    </form>
    <template v-if="kind==='newAgent'" #footer>
      <p v-if="error" role="alert" class="m-error agent-error">{{ error }}</p>
      <div class="m-end">
        <button type="button" :disabled="busy" class="m-btn" @click="emit('close')">取消</button>
        <button type="submit" :form="formId" class="m-primary" :disabled="!canSubmit">创建
          <LoaderCircle v-if="busy" class="m-spinner" :size="16"/><ArrowRight v-else :size="16"/>
        </button>
      </div>
    </template>
  </Sheet>
</template>
<style scoped>
.identity { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 12px; }
.agent-error { margin-bottom: 9px; }
@media (max-width: 420px) { .identity { grid-template-columns: 1fr; } }
h3 { font-size: 14px; margin-bottom: 7px; }
h3 span { color: var(--muted); font-size: 12px; font-weight: 400; margin-left: 4px; }
.choices { max-height: 140px; border: 1px solid var(--line); padding: 3px; border-radius: 10px; }
.choices label { padding: 6px 10px; cursor: pointer; border-radius: 7px; }
.choices label:hover { background: var(--soft); }
</style>
