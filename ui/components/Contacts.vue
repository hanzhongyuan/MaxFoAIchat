<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  ArrowLeft, ArrowUpRight, Bot, ChevronRight, Copy, LockKeyhole, MessageCircle,
  Network, PencilLine, Search, Share2, UserCheck, UserPlus, UsersRound
} from 'lucide-vue-next'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { canRequestPrivateChat, countText, indexMembers, memberName, privateChatStatus } from '../view.ts'
import type { Agent, AppState } from '../../src/shared/api.ts'
import MemberLabel from './MemberLabel.vue'
import ListBlocks from './ListBlocks.vue'
import { queuedDirectoryNotice } from './DirectoryOutbox.vue'
import Face from './Face.vue'
import AvatarPicker from '../avatars/AvatarPicker.vue'
import AgentEditor from './AgentEditor.vue'
import Sheet from './Sheet.vue'
import Fingerprints from '../recovery/Fingerprints.vue'
const { state, me, detail, command, created, create, createChat, searchFriend, inbox, settings, notify, directoryJob } = useDesk()
const standalone = computed(() => state.value.standalone === true)
const selected = ref(standalone.value ? state.value.agents.find(a => a.ownerId===me && !a.manager)?.id ?? '' : 'requests')
const editing = ref('')
const query = ref('')
const scroller = ref<HTMLElement>()
const searchText = computed(() => query.value.trim())
const members = computed(() => indexMembers(state.value))
const displayName = (id: string) => memberName(state.value, id, members.value)
const cards = computed(() => {
  const own: Agent[] = [], others: Agent[] = []
  const byOwner = new Map<string, Agent[]>()
  const ownIds = new Set<string>()
  for (const agent of state.value.agents) {
    if (agent.manager) continue
    if (agent.ownerId === me) {
      own.push(agent)
      ownIds.add(agent.id)
    } else if (!standalone.value && agent.shared) {
      others.push(agent)
      const list = byOwner.get(agent.ownerId) ?? []
      list.push(agent)
      byOwner.set(agent.ownerId, list)
    }
  }
  return { own, ownIds, others, byOwner }
})
const card = computed(() => {
  const agent = members.value.agents.get(selected.value)
  if (agent && !agent.manager && (agent.ownerId === me || !standalone.value && agent.shared)) return agent
})
const friend = computed(() => standalone.value ? undefined : members.value.friends.get(selected.value)?.person)
const trusted = computed(() => state.value.online && !state.value.session?.locked &&
  state.value.devices.some(d=>d.current && d.trusted && !d.revoked))
const personal = computed(() => card.value?.ownerId===me)
const chatBlocked = computed(() => !!card.value && !canRequestPrivateChat(state.value,card.value))
const requests = computed(() => standalone.value ? [] : state.value.requests.filter(r => r.status==='pending'))
const links = computed(() => standalone.value ? [] : state.value.links.filter(l => l.status==='pending'))
const incoming = computed(() => requests.value.filter(r => r.to.accountId===me).length +
  links.value.filter(l => cards.value.ownIds.has(l.toAgentId)).length)
const collabs = computed(() => standalone.value ? 0 : state.value.collaborations.filter(c => c.status==='pending').length)
const accepted = computed(() => {
  const groups = new Map<string, AppState['links']>()
  for (const link of state.value.links) if (link.status === 'accepted') {
    if (standalone.value && (!cards.value.ownIds.has(link.fromAgentId) || !cards.value.ownIds.has(link.toAgentId))) continue
    for (const id of new Set([link.fromAgentId, link.toAgentId])) {
      const list = groups.get(id) ?? []
      list.push(link)
      groups.set(id, list)
    }
  }
  return groups
})
const linked = computed(() => accepted.value.get(selected.value) ?? [])
const friendBots = computed(() => friend.value ? cards.value.byOwner.get(friend.value.accountId) ?? [] : [])
const usernames = computed(() => new Set(state.value.friends.map(f => f.username)))
function agentRow(agent: Agent) {
  const title = displayName(agent.id)
  return { id:agent.id, title, search:title.toLowerCase(), kind:'ai' as const, agent, ids:[agent.id] }
}
const groups = computed(() => [
  { title: '真人好友', people: standalone.value ? [] : state.value.friends.map(f => ({
    id:f.accountId, title:f.username, search:f.username.toLowerCase(), kind:'direct' as const
  })) },
  { title: '我的智能体', people: cards.value.own.map(agentRow) },
  { title: '好友的智能体', people: cards.value.others.map(agentRow) },
  { title: '系统好友', people: [{id:'records',title:'工作记录',search:'工作记录',kind:'system' as const}] }
])
const directory = computed(() => {
  const term = searchText.value.toLowerCase()
  if (!term) return groups.value
  return groups.value.map(group => ({ ...group, people: group.people.filter(p => p.search.includes(term)) }))
})
const busy = ref(false)
const op = operationId()
const sheet = ref<'grant'|'copy'|'revoke'>()
const receiver = ref('')
const mode = ref<'chat'|'copy'>('chat')
const copyName = ref('')
const copyShared = ref(false)
const error = ref('')
const revokeId = ref('')
const revoking = computed(() => linked.value.find(l => l.id===revokeId.value))
const grantMessage = ref('')
function show(id: string) {
  if (id==='records') return settings('activity')
  selected.value = id
  detail.value = true
}
function dialog(which: 'grant'|'copy'|'revoke', linkId='') {
  receiver.value = grantMessage.value = error.value = ''
  mode.value = 'chat'
  copyName.value = card.value?.name || ''
  copyShared.value = false
  revokeId.value = linkId
  sheet.value = which
}
async function run(action: string, input: Record<string,unknown>) {
  if (busy.value) return false
  busy.value = true
  error.value = ''
  try {
    const needsId = action === 'create' || action === 'agent.copy'
    const payload = needsId ? { ...input,requestId:op.for([action,input]) } : input
    if (action === 'create' && createChat) {
      if (!createChat(payload)) {
        notify('正在打开此会话，请稍候。')
        return false
      }
      op.clear()
      return true
    }
    if (action === 'agent.copy' && directoryJob) {
      const name = String(input.name)
      if (!directoryJob({ action, input:payload, key:'agent:'+name,
        label:'正在复制「'+name+'」…', success:'已复制「'+name+'」' })) {
        error.value = '正在处理同名智能体，请稍后再试。'
        return false
      }
      op.clear()
      return true
    }
    const result = await command(action, payload)
    op.clear()
    const saved = queuedDirectoryNotice(result)
    if (saved) notify(saved)
    else if (needsId) created()
    return true
  } catch (e) {
    error.value = errorText(e)
    return false
  } finally { busy.value = false }
}
async function grant(allow: boolean) {
  if (!card.value || !receiver.value) return
  if (await run('agent.grant',{agentId:card.value.id, accountId:receiver.value, mode:mode.value, allow})) {
    grantMessage.value = (allow ? '已授予' : '已撤销') + ' ' + displayName(receiver.value) + ' 的' + (mode.value==='chat'?'对话':'复制') + '权限'
  }
}
async function confirm() {
  if (!card.value) return
  if (sheet.value==='copy') {
    const input = {agentId:card.value.id, name:copyName.value.trim(), ...(copyShared.value && {shared:true})}
    if (await run('agent.copy',input)) sheet.value = undefined
  } else if (sheet.value==='revoke' && revoking.value && await run('agent.revoke',{id:revoking.value.id})) {
    sheet.value=undefined
    notify('已解除 AI 好友关系')
  }
}
function chat() {
  if (chatBlocked.value) return
  if (friend.value) void run('create',{kind:'direct',memberIds:[friend.value.accountId]})
  else if (card.value) void run('create',{kind:'ai',agentIds:[card.value.id]})
}
watch([receiver,mode], () => { grantMessage.value = '' })
watch(selected, () => { error.value = '' })
watch(searchText, () => { if (scroller.value) scroller.value.scrollTop = 0 })
</script>
<template>
  <section :class="['contacts',{detail}]">
    <aside class="m-col">
      <header class="m-header"><h2 class="m-grow">通讯录</h2>
        <button v-if="!standalone" aria-label="添加好友" title="添加好友" class="m-icon" @click="create('friend')"><UserPlus :size="18"/></button>
        <button aria-label="创建智能体" title="创建智能体" class="m-icon marked" @click="create('newAgent')"><Bot :size="18"/></button>
      </header>
      <label class="m-row m-focus search"><Search :size="16"/><input v-model="query" type="search" :placeholder="standalone?'搜索智能体':'搜索好友或智能体'" aria-label="搜索联系人"></label>
      <div ref="scroller" class="directory m-grow m-scroll">
        <button v-if="!standalone" :class="['line',{active:selected==='requests'}]" @click="show('requests')">
          <UserCheck :size="18"/><b class="m-grow">好友申请</b><span class="m-badge" v-if="incoming">{{ countText(incoming) }}</span>
        </button>
        <button class="line" @click="inbox('pending')">
          <Share2 :size="18"/><span class="m-grow">{{ standalone ? '待处理任务' : '共享协作与待办' }}</span><span class="m-badge" v-if="collabs">{{ countText(collabs) }}</span>
        </button>
        <template v-for="group in directory" :key="group.title">
          <h3 v-if="group.people.length">{{ group.title }} · {{ group.people.length }}</h3>
          <ListBlocks :items="group.people" :row-height="50" v-slot="{ items }">
          <button v-for="person in items" :key="person.id" :class="['line',{active:selected===person.id}]" @click="show(person.id)">
            <Face :kind="person.kind" :name="person.title" :size="32" :seed="person.id" :index="members"/>
            <template v-if="person.kind==='ai'">
              <MemberLabel class="m-grow" :ids="person.ids" :index="members"/>
              <small v-if="person.agent.ownerId!==me" :class="{allowed:state.online && person.agent.canChat===true}">{{ privateChatStatus(state,person.agent) }}</small>
            </template>
            <span v-else class="m-clip m-grow" :title="person.title">{{ person.title }}</span>
            <ArrowUpRight v-if="person.id==='records'" :size="16"/>
          </button>
          </ListBlocks>
        </template>
        <button v-if="!standalone && searchText && !usernames.has(searchText)"
          class="line lookup" @click="searchFriend(searchText)">
          <UserPlus :size="17"/><span class="m-clip m-grow">搜索账号「{{ searchText }}」</span><ChevronRight :size="15"/>
        </button>
        <div v-if="searchText && !directory.some(g=>g.people.length)" class="m-empty">没有匹配的联系人</div>
      </div>
      <button class="add-link m-text" @click="create('link')"><Network :size="16"/>添加 AI 好友</button>
    </aside>
    <div class="profile m-grow m-col">
      <header class="m-header">
        <button class="m-icon back" aria-label="返回通讯录" @click="detail=false"><ArrowLeft :size="19"/></button>
        <h2>{{ card ? '智能体名片' : friend ? '好友资料' : standalone ? '我的智能体' : '好友申请' }}</h2>
      </header>
      <div class="profile-body m-scroll">
        <div v-if="card || friend" class="card m-form">
          <div class="m-row hero">
            <Face :name="displayName(selected)" :kind="card?'ai':'direct'" :seed="selected" :size="74" :index="members"/>
            <div class="m-grow">
              <h2 class="m-wrap">{{ displayName(selected) }}</h2>
              <p class="m-muted m-wrap">{{ card?.role || '真人好友' }}</p>
              <span v-if="personal && !standalone" class="m-tag">{{ card?.shared ? '好友可查看名片' : '仅自己可见' }}</span>
              <small v-else-if="card && !personal" :class="{allowed:state.online && card.canChat===true}">{{ privateChatStatus(state,card) }}</small>
            </div>
          </div>
          <div class="m-row actions">
            <button :disabled="busy || chatBlocked" class="m-primary" @click="chat"><MessageCircle :size="16"/>发消息</button>
            <button v-if="card && personal" :disabled="busy" class="m-btn" @click="editing=card.id"><PencilLine :size="16"/>编辑智能体</button>
            <AvatarPicker v-if="card && personal" :key="card.id" :agent="card"/>
            <Fingerprints v-if="friend && trusted" :key="friend.accountId" :command="command" :peer-id="friend.accountId"/>
            <button v-if="card && !personal" :disabled="busy" class="m-btn" @click="dialog('copy')"><Copy :size="16"/>复制智能体</button>
            <button v-if="!standalone && card?.shared && personal" class="m-btn" @click="dialog('grant')"><LockKeyhole :size="16"/>管理授权</button>
            <button v-if="card" class="m-btn" @click="create('link')"><Network :size="16"/>添加 AI 好友</button>
          </div>
          <p v-if="card && !personal" class="m-muted m-wrap">私聊、复制与任务协作需由 {{ card.ownerName }} 分别授权。AI 好友仅允许智能体互聊。</p>
          <div class="m-divider"></div>
          <template v-if="friend">
            <strong>好友分享的智能体</strong>
            <p v-if="!friendBots.length" class="m-muted">暂无开放的智能体名片</p>
            <button v-for="a in friendBots" :key="a.id" class="line" @click="show(a.id)">
              <Face :name="a.name" :seed="a.id" kind="ai" :size="33" :index="members"/>
              <span class="m-grow m-col"><MemberLabel :ids="[a.id]" :index="members"/><small class="m-clip">{{ a.role }}</small></span>
              <small :class="{allowed:state.online && a.canChat===true}">{{ privateChatStatus(state,a) }}</small><ChevronRight :size="16"/>
            </button>
          </template>
          <template v-if="card">
            <strong>AI 好友</strong>
            <p v-if="!linked.length" class="m-muted">暂无可查看的 AI 好友关系</p>
            <div v-for="l in linked" :key="l.id" class="m-row link">
              <MemberLabel class="m-grow" :ids="[l.fromAgentId===card.id ? l.toAgentId:l.fromAgentId]" :index="members"/>
              <button class="m-text" :disabled="busy" @click="run('create',{kind:'agent',agentIds:[l.fromAgentId,l.toAgentId]})">查看互聊</button>
              <button class="m-text danger" @click="dialog('revoke', l.id)">解除</button>
            </div>
          </template>
        </div>
        <section v-else class="card m-form">
          <div v-for="r in requests" :key="r.id" class="request m-row">
            <Face :name="r.to.accountId===me?r.from.username:r.to.username"/>
            <strong class="m-grow m-wrap">{{ r.to.accountId===me?r.from.username:r.to.username }}</strong>
            <template v-if="r.to.accountId===me">
              <button class="m-btn m-sm" :disabled="busy" @click="run('friend.respond',{requestId:r.id,accept:false})">拒绝</button>
              <button class="m-primary m-sm" :disabled="busy" @click="run('friend.respond',{requestId:r.id,accept:true})">接受</button>
            </template>
            <span class="m-muted" v-else>等待对方同意</span>
          </div>
          <div v-for="l in links" :key="l.id" class="request m-row">
            <Network :size="20"/>
            <div class="m-grow m-wrap"><strong>{{ displayName(l.fromAgentId) }} → {{ displayName(l.toAgentId) }}</strong>
              <p class="m-muted">仅申请互聊权限</p></div>
            <template v-if="cards.ownIds.has(l.toAgentId)">
              <button class="m-btn m-sm" :disabled="busy" @click="run('agent.respond',{id:l.id,accept:false})">拒绝</button>
              <button class="m-primary m-sm" :disabled="busy" @click="run('agent.respond',{id:l.id,accept:true})">同意</button>
            </template>
            <button v-else class="m-text" @click="run('agent.revoke',{id:l.id})" :disabled="busy">撤回申请</button>
          </div>
          <div v-if="!requests.length && !links.length" class="m-empty">
            <template v-if="standalone">
              <Bot :size="35"/><h3>{{ cards.own.length ? '选择智能体查看名片' : '还没有智能体' }}</h3>
              <button class="m-primary" @click="create('newAgent')"><Bot :size="16"/>创建智能体</button>
            </template>
            <template v-else>
              <UsersRound :size="35"/><h3>暂无好友申请</h3>
              <button class="m-primary" @click="create('friend')"><UserPlus :size="16"/>添加好友</button>
            </template>
          </div>
        </section>
      </div>
    </div>
    <AgentEditor v-if="editing" :key="editing" :agent-id="editing" @close="editing=''"/>
    <Sheet v-if="sheet && card" :title="sheet==='grant'?'管理好友授权':sheet==='copy'?'复制智能体':'解除 AI 好友关系'" :busy="busy" @close="sheet=undefined">
      <div class="m-form">
        <template v-if="sheet==='grant'">
          <label class="m-label">选择好友<select v-model="receiver" class="m-input"><option value="">请选择</option>
            <option v-for="f in state.friends" :key="f.accountId" :value="f.accountId">{{ f.username }}</option>
          </select></label>
          <label class="m-label">权限<select v-model="mode" class="m-input"><option value="chat">与智能体对话</option><option value="copy">复制智能体名片</option></select></label>
          <p class="m-muted m-wrap">该操作仅影响 {{ displayName(card.id) }} 的所选权限。处理真实工作需另行申请。</p>
          <p v-if="grantMessage" role="status">{{ grantMessage }}</p>
          <div class="m-end">
            <button class="m-btn" :disabled="!receiver || busy" @click="grant(false)">撤销所选权限</button>
            <button class="m-primary" :disabled="!receiver || busy" @click="grant(true)">同意授权</button>
          </div>
        </template>
        <template v-else>
          <template v-if="sheet==='copy'">
            <label class="m-label">副本名称<input v-model="copyName" :disabled="busy" class="m-input" maxlength="64"></label>
            <label class="m-check"><input v-model="copyShared" :disabled="busy" type="checkbox">允许真人好友查看副本名片</label>
            <p class="m-muted m-wrap">需获得所有者授权。只复制 {{ displayName(card.id) }} 的名称和岗位。副本拥有独立身份，不继承原授权。</p>
            <p v-if="copyShared" class="m-muted">好友可查看名片，私聊、复制和协作仍需另行授权。</p>
            <p v-if="!state.online && state.directoryOutbox" class="m-tip">复制请求会先存本机，联网核对授权后才会创建副本。</p>
          </template>
          <p v-else-if="revoking" class="m-wrap">解除后，{{ displayName(revoking.fromAgentId) }} 与 {{ displayName(revoking.toAgentId) }} 将不能通过这份授权继续互聊。</p>
          <p v-else class="m-muted">这份互聊授权已失效。</p>
          <div class="m-end">
            <button class="m-btn" :disabled="busy" @click="sheet=undefined">取消</button>
            <button :class="sheet==='copy'?'m-primary':'m-danger'" :disabled="busy || (sheet==='copy' ? !copyName.trim() : !revoking)" @click="confirm">{{ sheet==='copy'?'创建副本':'确认解除' }}</button>
          </div>
        </template>
        <p class="m-error" role="alert" v-if="error">{{ error }}</p>
      </div>
    </Sheet>
  </section>
</template>
<style scoped>
.contacts { display: flex; flex: 1; min-width: 0; }
aside { width: clamp(270px,23vw,312px); background: #fbfcfc; border-right: 1px solid var(--line); }
.search { margin-inline: 15px; background: #eef3f3; padding-inline: 11px; color: var(--muted); border-radius: 9px; border: 1px solid transparent; min-height: 37px; }
.search:focus-within { background: white; border-color: #6cada4; }
.search input { width: 0; flex: 1; border: 0; outline: none; background: transparent; padding: 0; color: var(--ink); font-size: 13px; }
.directory { padding: 12px 10px; }
.directory h3 { margin: 19px 10px 6px; color: var(--muted); font-size: 12px; }
.line { display: flex; align-items: center; gap: 10px; line-height: 1.5; padding: 9px 11px; border-radius: 9px; width: 100%; text-align: left; }
.line:hover { background: #eef3f3; }
.line.active { background: var(--tint); color: var(--accent-hover); }
.lookup { color: var(--accent-hover); background: var(--soft); margin-top: 10px; }
small { font-size: 12px; color: var(--muted); white-space: nowrap; }
.allowed { color: var(--accent-hover); }
.add-link { margin: 12px; min-height: 34px; }
.profile .m-header { border-bottom: 1px solid var(--line); }
.profile .m-header h2 { font-size: 16px; }
.profile-body { padding: 22px 30px; }
.card { max-width: 540px; margin: 12px auto; }
.actions { flex-wrap: wrap; }
.request, .link { padding: 12px 0; border-bottom: 1px solid var(--line); }
.hero { gap: 19px; padding-bottom: 10px; }
.hero h2 { font-size: 22px; }
.hero .m-muted { margin: 5px 0; }
.back { display: none; }
@media (max-width: 1024px) { aside { width: 248px; } }
@media (max-width: 760px) {
  aside { width: 100%; }
  .profile-body { padding: 16px; }
  .detail aside, .contacts:not(.detail) .profile { display: none; }
  .back { display: inline-flex; }
}
</style>
