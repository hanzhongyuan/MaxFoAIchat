<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  ArrowLeft, ArrowUpRight, Bot, ChevronRight, Copy, LockKeyhole, MessageCircle,
  Network, PencilLine, Search, Share2, UserCheck, UserPlus, UsersRound
} from 'lucide-vue-next'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { canRequestPrivateChat, countText, memberName, privateChatStatus } from '../view.ts'
import MemberLabel from './MemberLabel.vue'
import Face from './Face.vue'
import AvatarPicker from '../avatars/AvatarPicker.vue'
import AgentEditor from './AgentEditor.vue'
import Sheet from './Sheet.vue'
import Fingerprints from '../recovery/Fingerprints.vue'
const { state, me, detail, command, created, create, searchFriend, inbox, settings, notify } = useDesk()
const selected = ref('requests')
const editing = ref('')
const query = ref('')
const own = computed(() => state.value.agents.filter(a => a.ownerId === me && !a.manager))
const others = computed(() => state.value.agents.filter(a => a.ownerId !== me && a.shared && !a.manager))
const card = computed(() => [...own.value,...others.value].find(a => a.id===selected.value))
const friend = computed(() => state.value.friends.find(f => f.accountId===selected.value))
const trusted = computed(() => state.value.online && !state.value.session?.locked &&
  state.value.devices.some(d=>d.current && d.trusted && !d.revoked))
const personal = computed(() => card.value?.ownerId===me)
const chatBlocked = computed(() => !!card.value && !canRequestPrivateChat(state.value,card.value))
const requests = computed(() => state.value.requests.filter(r => r.status==='pending'))
const links = computed(() => state.value.links.filter(l => l.status==='pending'))
const incoming = computed(() => requests.value.filter(r => r.to.accountId===me).length +
  links.value.filter(l => own.value.some(a => a.id===l.toAgentId)).length)
const collabs = computed(() => state.value.collaborations.filter(c => c.status==='pending').length)
const linked = computed(() => state.value.links.filter(l => l.status==='accepted' && [l.fromAgentId,l.toAgentId].includes(selected.value)))
const friendBots = computed(() => others.value.filter(a => a.ownerId === friend.value?.accountId))
const directory = computed(() => {
  const groups = [
    { title: '真人好友', people: state.value.friends.map(f => ({ id:f.accountId, title:f.username, kind:'direct' as const })) },
    { title: '我的智能体', people: own.value.map(a => ({ id:a.id, title:memberName(state.value,a.id), kind:'ai' as const, agent:a })) },
    { title: '好友的智能体', people: others.value.map(a => ({ id:a.id, title:memberName(state.value,a.id), kind:'ai' as const, agent:a })) },
    { title: '系统好友', people: [{id:'records',title:'工作记录',kind:'system' as const}] }
  ]
  const term = query.value.trim().toLowerCase()
  return groups.map(group => ({ ...group, people: group.people.filter(p => p.title.toLowerCase().includes(term)) }))
})
const busy = ref(false)
const op = operationId()
const sheet = ref<'grant'|'copy'|'revoke'>()
const receiver = ref('')
const mode = ref<'chat'|'copy'>('chat')
const copyName = ref('')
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
  revokeId.value = linkId
  sheet.value = which
}
async function run(action: string, input: Record<string,unknown>) {
  if (busy.value) return false
  busy.value = true
  error.value = ''
  try {
    const needsId = action === 'create' || action === 'agent.copy'
    await command(action, needsId ? { ...input,requestId:op.for([action,input]) } : input)
    op.clear()
    if (needsId) created()
    return true
  } catch (e) {
    error.value = errorText(e)
    return false
  } finally { busy.value = false }
}
async function grant(allow: boolean) {
  if (!card.value || !receiver.value) return
  if (await run('agent.grant',{agentId:card.value.id, accountId:receiver.value, mode:mode.value, allow})) {
    grantMessage.value = (allow ? '已授予' : '已撤销') + ' ' + memberName(state.value,receiver.value) + ' 的' + (mode.value==='chat'?'对话':'复制') + '权限'
  }
}
async function confirm() {
  if (!card.value) return
  if (sheet.value==='copy') {
    if (await run('agent.copy',{agentId:card.value.id,name:copyName.value.trim()})) sheet.value = undefined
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
</script>
<template>
  <section :class="['contacts',{detail}]">
    <aside class="m-col">
      <header class="m-header"><h2 class="m-grow">通讯录</h2>
        <button aria-label="添加好友" title="添加好友" class="m-icon" @click="create('friend')"><UserPlus :size="18"/></button>
        <button aria-label="创建智能体" title="创建智能体" class="m-icon marked" @click="create('newAgent')"><Bot :size="18"/></button>
      </header>
      <label class="m-row m-focus search"><Search :size="16"/><input v-model="query" type="search" placeholder="搜索好友或智能体" aria-label="搜索联系人"></label>
      <div class="directory m-grow m-scroll">
        <button :class="['line',{active:selected==='requests'}]" @click="show('requests')">
          <UserCheck :size="18"/><b class="m-grow">好友申请</b><span class="m-badge" v-if="incoming">{{ countText(incoming) }}</span>
        </button>
        <button class="line" @click="inbox('pending')">
          <Share2 :size="18"/><span class="m-grow">共享协作与待办</span><span class="m-badge" v-if="collabs">{{ countText(collabs) }}</span>
        </button>
        <template v-for="group in directory" :key="group.title">
          <h3 v-if="group.people.length">{{ group.title }} · {{ group.people.length }}</h3>
          <button v-for="person in group.people" :key="person.id" :class="['line',{active:selected===person.id}]" @click="show(person.id)">
            <Face :kind="person.kind" :name="person.title" :size="32" :seed="person.id"/>
            <template v-if="person.kind==='ai'">
              <MemberLabel class="m-grow" :ids="[person.id]"/>
              <small v-if="person.agent.ownerId!==me" :class="{allowed:state.online && person.agent.canChat===true}">{{ privateChatStatus(state,person.agent) }}</small>
            </template>
            <span v-else class="m-clip m-grow" :title="person.title">{{ person.title }}</span>
            <ArrowUpRight v-if="person.id==='records'" :size="16"/>
          </button>
        </template>
        <button v-if="query.trim() && !state.friends.some(f=>f.username===query.trim())"
          class="line lookup" @click="searchFriend(query.trim())">
          <UserPlus :size="17"/><span class="m-clip m-grow">搜索账号「{{ query.trim() }}」</span><ChevronRight :size="15"/>
        </button>
        <div v-if="query.trim() && !directory.some(g=>g.people.length)" class="m-empty">没有匹配的联系人</div>
      </div>
      <button class="add-link m-text" @click="create('link')"><Network :size="16"/>添加 AI 好友</button>
    </aside>
    <div class="profile m-grow m-col">
      <header class="m-header">
        <button class="m-icon back" aria-label="返回通讯录" @click="detail=false"><ArrowLeft :size="19"/></button>
        <h2>{{ card ? '智能体名片' : friend ? '好友资料' : '好友申请' }}</h2>
      </header>
      <div class="profile-body m-scroll">
        <div v-if="card || friend" class="card m-form">
          <div class="m-row hero">
            <Face :name="memberName(state,selected)" :kind="card?'ai':'direct'" :seed="selected" :size="74"/>
            <div class="m-grow">
              <h2 class="m-wrap">{{ memberName(state,selected) }}</h2>
              <p class="m-muted m-wrap">{{ card?.role || '真人好友' }}</p>
              <span v-if="personal" class="m-tag">{{ card?.shared ? '好友可查看名片' : '仅自己可见' }}</span>
              <small v-else-if="card" :class="{allowed:state.online && card.canChat===true}">{{ privateChatStatus(state,card) }}</small>
            </div>
          </div>
          <div class="m-row actions">
            <button :disabled="busy || chatBlocked" class="m-primary" @click="chat"><MessageCircle :size="16"/>发消息</button>
            <button v-if="card && personal" :disabled="busy" class="m-btn" @click="editing=card.id"><PencilLine :size="16"/>编辑智能体</button>
            <AvatarPicker v-if="card && personal" :key="card.id" :agent="card"/>
            <Fingerprints v-if="friend && trusted" :key="friend.accountId" :command="command" :peer-id="friend.accountId"/>
            <button v-if="card && !personal" :disabled="busy" class="m-btn" @click="dialog('copy')"><Copy :size="16"/>复制智能体</button>
            <button v-if="card?.shared && personal" class="m-btn" @click="dialog('grant')"><LockKeyhole :size="16"/>管理授权</button>
            <button v-if="card" class="m-btn" @click="create('link')"><Network :size="16"/>添加 AI 好友</button>
          </div>
          <p v-if="card && !personal" class="m-muted m-wrap">私聊、复制与任务协作需由 {{ card.ownerName }} 分别授权。AI 好友仅允许智能体互聊。</p>
          <div class="m-divider"></div>
          <template v-if="friend">
            <strong>好友分享的智能体</strong>
            <p v-if="!friendBots.length" class="m-muted">暂无开放的智能体名片</p>
            <button v-for="a in friendBots" :key="a.id" class="line" @click="show(a.id)">
              <Face :name="a.name" :seed="a.id" kind="ai" :size="33"/>
              <span class="m-grow m-col"><MemberLabel :ids="[a.id]"/><small class="m-clip">{{ a.role }}</small></span>
              <small :class="{allowed:state.online && a.canChat===true}">{{ privateChatStatus(state,a) }}</small><ChevronRight :size="16"/>
            </button>
          </template>
          <template v-if="card">
            <strong>AI 好友</strong>
            <p v-if="!linked.length" class="m-muted">暂无可查看的 AI 好友关系</p>
            <div v-for="l in linked" :key="l.id" class="m-row link">
              <MemberLabel class="m-grow" :ids="[l.fromAgentId===card.id ? l.toAgentId:l.fromAgentId]"/>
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
            <div class="m-grow m-wrap"><strong>{{ memberName(state,l.fromAgentId) }} → {{ memberName(state,l.toAgentId) }}</strong>
              <p class="m-muted">仅申请互聊权限</p></div>
            <template v-if="own.some(a=>a.id===l.toAgentId)">
              <button class="m-btn m-sm" :disabled="busy" @click="run('agent.respond',{id:l.id,accept:false})">拒绝</button>
              <button class="m-primary m-sm" :disabled="busy" @click="run('agent.respond',{id:l.id,accept:true})">同意</button>
            </template>
            <button v-else class="m-text" @click="run('agent.revoke',{id:l.id})" :disabled="busy">撤回申请</button>
          </div>
          <div v-if="!requests.length && !links.length" class="m-empty">
            <UsersRound :size="35"/><h3>暂无好友申请</h3>
            <button class="m-primary" @click="create('friend')"><UserPlus :size="16"/>添加好友</button>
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
          <p class="m-muted m-wrap">该操作仅影响 {{ memberName(state,card.id) }} 的所选权限。处理真实工作需另行申请。</p>
          <p v-if="grantMessage" role="status">{{ grantMessage }}</p>
          <div class="m-end">
            <button class="m-btn" :disabled="!receiver || busy" @click="grant(false)">撤销所选权限</button>
            <button class="m-primary" :disabled="!receiver || busy" @click="grant(true)">同意授权</button>
          </div>
        </template>
        <template v-else>
          <template v-if="sheet==='copy'">
            <label class="m-label">副本名称<input v-model="copyName" class="m-input" maxlength="64"></label>
            <p class="m-muted m-wrap">需获得所有者授权。只复制 {{ memberName(state,card.id) }} 的名称和岗位，新智能体拥有独立身份。</p>
          </template>
          <p v-else-if="revoking" class="m-wrap">解除后，{{ memberName(state,revoking.fromAgentId) }} 与 {{ memberName(state,revoking.toAgentId) }} 将不能通过这份授权继续互聊。</p>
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
