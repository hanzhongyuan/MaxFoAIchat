<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { Archive, ArchiveRestore, ChevronRight, FolderPlus, LoaderCircle, Megaphone, Plus, Share2, SlidersHorizontal, UserRoundPlus, UsersRound } from 'lucide-vue-next'
import type { Conversation, Message } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { countText, indexMembers, isProject, memberName, titleFor } from '../view.ts'
import MemberLabel from './MemberLabel.vue'
import { directoryStatus, queuedDirectoryNotice } from './DirectoryOutbox.vue'
import AgentEditor, { editableManagers } from './AgentEditor.vue'
import Sheet from './Sheet.vue'
import Face from './Face.vue'
import AvatarPicker from '../avatars/AvatarPicker.vue'
import Collaborations from './Collaborations.vue'
import ManagerReplacement from '../manager-replacement/ManagerReplacement.vue'
import FileText from '../file-text/FileText.vue'
import McpProjectScope from './McpProjectScope.vue'
const props = defineProps<{ chat:Conversation, closed:boolean, history:Message[], installScope?:'private'|'project' }>()
const { state, me, create, open, command, notify, archive, directoryJob } = useDesk()
const manage = ref(false)
const collabs = ref(false)
const pinning = ref(false)
const messageId = ref('')
const pinned = operationId()
const selected = ref('')
const remove = ref(false)
const disclose = ref(false)
const busy = ref(false)
const error = ref('')
const installHelp = useId()
const savingInstall = ref(false)
const installError = ref('')
watch([() => props.chat.directInstall, () => props.installScope], () => { installError.value='' })
async function toggleInstall() {
  const { chat, installScope } = props
  if (!installScope || typeof chat.directInstall!=='boolean' || !state.value.online || savingInstall.value) return
  savingInstall.value=true
  installError.value=''
  try {
    await command('mcp.market.scope',{conversationId:chat.id,allow:!chat.directInstall})
  } catch (e) {
    if (props.installScope===installScope && props.chat.id===chat.id) installError.value=errorText(e)
  } finally { savingInstall.value=false }
}
const mainId = computed(() => props.chat.parentId || props.chat.id)
const main = computed(() => state.value.conversations.find(c => c.id===mainId.value))
const groups = computed(() => state.value.conversations.filter(c => c.parentId===mainId.value))
const project = computed(() => state.value.projects.find(p => p.conversationId===props.chat.id))
const isGroup = computed(() => props.chat.kind==='group'||isProject(props.chat))
const canManage = computed(() => isGroup.value && !props.closed && props.chat.ownerId===me)
const changes = computed(() => state.value.directoryOutbox?.filter(row => row.conversationId===props.chat.id))
const memberChange = computed(() => changes.value?.find(row => row.action==='group.member'))
const announcementChange = computed(() => changes.value?.find(row => row.action==='group.announce'))
const archiveChange = computed(() => changes.value?.find(row => row.action==='archive'))
const managerCard = computed(() => state.value.agents.find(a => a.manager && a.id===props.chat.managerId && a.ownerId===me))
const editing = ref('')
const currentManager = computed(() => managerCard.value && editableManagers(state.value).find(
  item=>item.room.id===props.chat.id && item.agent.id===props.chat.managerId))
const messages = computed(() => props.history.filter(m=>m.conversationId===props.chat.id && m.seq>0 && !m.forwarded &&
  (!m.status || m.status==='sent') && m.text.trim()).reverse())
const chosen = computed(() => messages.value.find(m=>m.id===messageId.value))
async function announce(clear=false) {
  if (busy.value || announcementChange.value || (!clear && !chosen.value)) return
  const input = {conversationId:props.chat.id,messageId:clear?null:messageId.value}
  busy.value=true
  error.value=''
  try {
    const result=await command('group.announce',{...input,requestId:pinned.for(input)})
    pinned.clear()
    pinning.value = false
    notify(queuedDirectoryNotice(result) ?? (clear?'已移除群公告':'已更新群公告'))
  } catch (e) { error.value=errorText(e) }
  finally { busy.value=false }
}
const memberIndex = computed(() => indexMembers(state.value))
const members = computed(() => {
  const people = new Map(props.chat.members?.map(p=>[p.accountId,p.username]))
  const human = props.chat.memberIds.map(id => ({id,name:people.get(id) ?? memberName(state.value,id,memberIndex.value),
    kind:'direct' as const,role:id===props.chat.ownerId && isGroup.value ? '群主' : id===me?'我':''}))
  const bots = props.chat.agentIds.map(id => {
    const a = memberIndex.value.agents.get(id)
    return { id,name:a ? memberName(state.value,id,memberIndex.value) : id===props.chat.managerId?'AI 管理员':'智能体',
      kind:a?.manager?'manager' as const:'ai' as const,role:a?.role || '智能体', ids:a ? [id] : undefined }
  })
  return [...human,...bots]
})
const options = computed(() => {
  if (!manage.value || !canManage.value) return []
  const { chat } = props
  if (remove.value) {
    const protectedIds = new Set([me,chat.managerId])
    for (const c of state.value.collaborations) {
      if (c.status!=='active' || c.conversationId!==chat.id) continue
      protectedIds.add(c.agentId)
      protectedIds.add(c.ownerId)
    }
    return members.value.filter(p=>!protectedIds.has(p.id)).map(p=>({id:p.id,name:p.name,bot:p.kind!=='direct',role:''}))
  }
  const people = new Set(chat.memberIds)
  const rows = (state.value.standalone===true ? [] : state.value.friends)
    .filter(f=>!people.has(f.accountId)).map(f=>({id:f.accountId,name:f.username,bot:false,role:''}))
  if (!isProject(chat)) return rows

  const present = new Set(chat.agentIds)
  for (const a of state.value.agents) {
    if (a.ownerId!==me || a.manager || present.has(a.id)) continue
    rows.push({id:a.id,name:memberName(state.value,a.id,memberIndex.value),bot:true,role:a.role})
  }
  return rows
})
// Keep the native picker small even when the address book has thousands of entries.
const pageSize = 100
const query = ref('')
const page = ref(0)
const large = computed(() => options.value.length>pageSize)
const matches = computed(() => {
  const term = query.value.trim().toLowerCase()
  return term && large.value ? options.value.filter(p=>(p.name+' '+p.role).toLowerCase().includes(term)) : options.value
})
const pages = computed(() => Math.ceil(matches.value.length/pageSize))
const visible = computed(() => matches.value.slice(page.value*pageSize,(page.value+1)*pageSize))
const selection = computed(() => visible.value.find(p=>p.id===selected.value))
watch([remove,manage,large], () => { query.value = ''; page.value = 0; selected.value = ''; error.value = '' })
watch(query, () => { page.value = 0; selected.value = '' })
watch(pages, n => { if (page.value>=n) page.value = Math.max(0,n-1) })
watch(page, () => { selected.value = '' })
watch(selected, () => { disclose.value = false })
async function update() {
  const row = selection.value
  const { chat } = props
  const removing = remove.value
  if (!row || busy.value || memberChange.value || !removing && isProject(chat) && !disclose.value) return
  const input = {conversationId:chat.id, ...(chat.viewKey && {viewKey:chat.viewKey, revision:chat.revision}),
    [row.bot?'agentId':'accountId']:row.id, remove:removing, memoryHistory:disclose.value}
  const success = directoryJob && chat.viewKey
    ? row.name+(removing?' 已移出「':' 已加入「')+chat.title+'」'
    : removing ? '已移出该群' : '已加入该群'
  error.value = ''
  try {
    if (chat.viewKey && directoryJob) {
      if (directoryJob({action:'group.member', input, key:'member:'+chat.id, success,
        label:(removing?'正在移出':'正在添加')+'「'+row.name+'」…'})) manage.value = false
      else error.value = '正在处理这个群的成员变更，请稍后再试。'
      return
    }
    busy.value = true
    const result=await command('group.member',input)
    manage.value = false
    notify(queuedDirectoryNotice(result,removing) ?? success)
  } catch (e) { error.value=errorText(e) }
  finally { busy.value=false }
}
async function toggleArchive() {
  if (busy.value || archiveChange.value) return
  const next = !props.chat.archived
  busy.value=true
  try {
    const result=await command('archive',{conversationId:props.chat.id,archived:next})
    const saved=queuedDirectoryNotice(result)
    if (saved) { notify(saved); return }
    archive.value=next
    notify(next?'已归档。群内工作照常进行':'已移回进行中')
  } catch { /* shown by host */ }
  finally { busy.value=false }
}
</script>
<template>
  <div class="info m-scroll">
    <section v-if="isProject(chat)">
      <div class="m-row">
        <h4 class="m-grow">任务小群 <span>{{ groups.length }}</span></h4>
        <button v-if="main?.ownerId===me && !closed" class="m-icon small" aria-label="新建任务小群" title="新建任务小群" @click="create('task',mainId)"><Plus :size="17"/></button>
      </div>
      <button v-for="c in groups" :key="c.id" class="entry m-row" :class="{active:c.id===chat.id}" @click="open(c.id)">
        <Face :name="c.title" kind="task" :size="28" :seed="c.id"/>
        <span class="m-grow m-clip" :title="c.title">{{ c.title }}</span>
        <span v-if="c.draft?.trim()" class="draft">[草稿]</span>
        <span v-if="c.unread" class="m-badge">{{ countText(c.unread) }}</span><ChevronRight v-else :size="14"/>
      </button>
      <button v-if="!groups.length && main?.ownerId===me && !closed" @click="create('task',mainId)" class="add-group m-row">
        <FolderPlus :size="16"/>新建小群
      </button>
      <p v-else-if="!groups.length" class="m-muted">暂无可切换的小群</p>
    </section>
    <section v-if="isGroup">
      <div class="m-row">
        <h4 class="m-row m-grow"><Megaphone :size="15"/>群公告</h4>
        <button v-if="canManage" class="m-text small pin" :disabled="!!announcementChange" @click="error='';messageId='';pinning=true">设置公告</button>
      </div>
      <p v-if="announcementChange" class="unsynced">公告更改{{ directoryStatus[announcementChange.status] }}，下方仍为原内容。</p>
      <p class="m-wrap announcement">{{ chat.announcement || (project?.goal && chat.title!==project.goal?'当前目标 · '+project.goal:'暂无公告') }}</p>
    </section>
    <section v-if="installScope" class="install">
      <button type="button" class="switch" role="switch" :aria-checked="chat.directInstall" :aria-describedby="installHelp"
        :disabled="savingInstall || !state.online" @click="toggleInstall">
        允许直接安装工具和技能<span aria-hidden="true"></span>
      </button>
      <div :id="installHelp">
        <McpProjectScope v-if="installScope==='project'"/>
        <template v-else>
          <p class="scope">仅在本机的当前私聊中生效。</p>
          <p>开启后，已推荐且符合条件的工具和技能会立即安装，包括待确认项。关闭后恢复逐次询问。安装不会授予额外的数据访问权限。</p>
        </template>
        <p v-if="!state.online" role="status">当前离线，重连后可修改。</p>
        <p v-else-if="savingInstall" role="status">正在保存…</p>
      </div>
      <p v-if="installError" class="m-error" role="alert">{{ installError }}</p>
    </section>
    <section>
      <div class="m-row">
        <h4 class="m-grow m-row"><UsersRound :size="15"/>{{ isGroup?'群成员':'参与者' }} <span>{{ members.length }}</span></h4>
        <button v-if="canManage" class="m-icon small" aria-label="管理成员" title="管理成员" :disabled="busy || !!memberChange" @click="manage=true"><UserRoundPlus :size="16"/></button>
      </div>
      <p v-if="memberChange" class="unsynced">成员变更{{ directoryStatus[memberChange.status] }}，请按现有名单核对接收人。</p>
      <div class="member m-row" v-for="p in members" :key="p.id" :class="{'manager-row':p.id===currentManager?.agent.id}">
        <AvatarPicker v-if="managerCard && managerCard.id===p.id && canManage" :key="p.id" :agent="managerCard" compact/>
        <Face v-else :name="p.name" :kind="p.kind" :seed="p.id" :size="27" :index="p.kind==='direct'?undefined:memberIndex"/>
        <MemberLabel v-if="p.kind==='ai' && p.ids" :ids="p.ids" :index="memberIndex" class="m-grow"/>
        <span v-else class="m-clip m-grow" :title="p.name">{{ p.name }}</span>
        <span v-if="p.role" class="m-clip role" :title="p.role">{{ p.role }}</span>
        <div v-if="p.id===currentManager?.agent.id" class="manager-actions m-row">
          <button type="button" class="m-text manager-settings" aria-label="本群管理员能力设置"
            @click="editing=p.id"><SlidersHorizontal :size="13"/>能力设置</button>
          <ManagerReplacement v-if="canManage && project && isProject(chat)" :chat="chat" :project="project"/>
        </div>
      </div>
      <button v-if="chat.kind==='task' && state.standalone!==true" class="m-text link" @click="collabs=true"><Share2 :size="15"/>共享协作</button>
      <FileText v-if="state.standalone!==true && chat.kind==='project' && !chat.asAgentId && (!closed || chat.ownerId===me)" :chat="chat" :history="history"/>
    </section>
    <section v-if="isGroup && !chat.parentId">
      <button class="m-text" @click="toggleArchive" :disabled="busy || !!archiveChange">
        <component :is="chat.archived ? ArchiveRestore : Archive" :size="15"/>{{ chat.archived ? '移回进行中':'归档群聊' }}
      </button>
      <p v-if="archiveChange" class="unsynced">归档更改{{ directoryStatus[archiveChange.status] }}，列表位置暂时不变。</p>
      <p v-else>只整理我的列表，收到新消息会回到进行中。</p>
    </section>
    <AgentEditor v-if="editing" :key="editing" :agent-id="editing" :manager-room="chat.id" @close="editing=''"/>
    <Sheet v-if="collabs" title="共享协作" :width="520" @close="collabs=false"><Collaborations :chat="chat"/></Sheet>
    <Sheet v-if="pinning" title="设置群公告" :busy="busy" @close="pinning=false">
      <form class="m-form" @submit.prevent="announce()">
        <p class="m-muted">选择当前会话中的一条消息。只有获准查看原消息的成员可以阅读这条公告。</p>
        <p v-if="state.standalone!==true && !state.online && state.directoryOutbox" class="m-tip">离线更改会保存在本机，服务器确认后才会更新公告。</p>
        <label v-if="messages.length" class="m-label">原消息
          <select class="m-input" v-model="messageId" required>
            <option value="">请选择</option>
            <option v-for="m in messages" :key="m.id" :value="m.id">{{ m.senderName }} · {{ m.text.slice(0,50) }}</option>
          </select>
        </label>
        <p v-else class="m-tip">请先在群里发布文字消息。</p>
        <p v-if="chosen" class="announcement m-wrap">{{ chosen.text }}</p>
        <p v-if="error" role="alert" class="m-error">{{ error }}</p>
        <div class="m-end">
          <button v-if="chat.announcement" type="button" class="m-text danger" :disabled="busy || !!announcementChange" @click="announce(true)">移除公告</button>
          <button type="button" class="m-btn" :disabled="busy" @click="pinning=false">取消</button>
          <button class="m-primary" :disabled="busy||!chosen||!!announcementChange">设为群公告</button>
        </div>
      </form>
    </Sheet>
    <Sheet v-if="manage" title="管理群成员" :busy="busy" @close="manage=false">
      <form class="m-form" @submit.prevent="update">
        <div class="m-tabs">
          <button type="button" :class="{active:!remove}" :disabled="busy" @click="remove=false">添加成员</button>
          <button type="button" :class="{active:remove}" :disabled="busy" @click="remove=true">移出成员</button>
        </div>
        <strong class="m-wrap">{{ titleFor(state,chat) }}</strong>
        <p v-if="state.standalone!==true && !state.online && state.directoryOutbox" class="m-tip">{{ remove
          ? '离线移出会保存在本机。服务器确认前，对方仍可能收到群消息，请核对接收人。'
          : '离线邀请会保存在本机，服务器确认后对方才会入群。' }}</p>
        <input v-if="large" v-model="query" class="m-input" type="search" :disabled="busy"
          aria-label="搜索成员" :placeholder="!remove && isProject(chat)?'搜索名称或岗位':'搜索名称'">
        <p class="m-muted" v-if="!options.length">暂无可{{ remove?'移出':'添加' }}的成员</p>
        <p class="m-muted" role="status" v-else-if="!matches.length">未找到匹配的成员</p>
        <label v-else class="m-label">成员
          <select v-model="selected" class="m-input" :disabled="busy" required><option value="">请选择</option>
            <option v-for="p in visible" :key="p.id" :value="p.id">{{ p.bot?'AI':'真人' }} · {{ p.name }}{{ p.role?' · '+p.role:'' }}</option>
          </select>
        </label>
        <div v-if="pages>1" class="pages m-row">
          <button type="button" class="m-text" :disabled="busy || !page" @click="page--">上一页</button>
          <span role="status" class="m-muted">{{ page+1 }} / {{ pages }} 页 · 共 {{ matches.length }} 人</span>
          <button type="button" class="m-text" :disabled="busy || page+1>=pages" @click="page++">下一页</button>
        </div>
        <label v-if="!remove && isProject(chat) && matches.length" class="m-check m-tip">
          <input v-model="disclose" type="checkbox" :disabled="busy" required>同意向此成员披露该群全部群记忆及保留的历次修订。源聊天和附件按原权限访问。
        </label>
        <p v-if="chat.kind==='task' && state.standalone!==true" class="m-muted">外部智能体需在「共享协作」中单独办理授权与退出。</p>
        <p v-if="error" class="m-error" role="alert">{{ error }}</p>
        <div class="m-end"><button class="m-btn" type="button" @click="manage=false" :disabled="busy">取消</button>
          <button :class="remove?'m-danger':'m-primary'" :disabled="busy||!!memberChange||!selection||!remove&&isProject(chat)&&!disclose" :aria-busy="busy">
            <LoaderCircle v-if="busy" class="m-spinner" :size="16" aria-hidden="true"/>
            {{ busy ? remove?'正在移出…':'正在添加…' : remove?'确认移出':'确认添加' }}
          </button>
        </div>
      </form>
    </Sheet>
  </div>
</template>
<style scoped>
.info { flex: 1; padding: 0 17px; }
section { padding: 18px 0; border-bottom: 1px solid var(--line); }
section:last-child { border:none; }
h4 { font-size: 13px; margin-bottom: 9px; }
h4 span { margin-left: 2px; color: var(--muted); font-weight: 400; font-size: 12px; }
h4 svg { color: var(--muted); }
h4.m-row { gap: 6px; }
.small { width: 26px; height: 26px; margin-top: -9px; }
.small.pin { width:auto; font-size:12px; }
.pages { justify-content:space-between; flex-wrap:wrap; gap:4px; font-size:12px; }
.announcement { max-height:168px; overflow-y:auto; }
.install { padding-top:12px; }
.switch { display:flex; align-items:center; justify-content:space-between; gap:5px; width:100%; min-height:34px;
  text-align:left; font-size:13px; font-weight:600; text-wrap:balance; border-radius:6px; }
.switch span { display:flex; flex:none; align-items:center; width:34px; height:20px; border-radius:99px; padding:3px; background:#85979d; }
.switch span::after { content:""; width:14px; height:14px; border-radius:50%; background:white; }
.switch[aria-checked=true] span { justify-content:flex-end; background:var(--accent); }
.scope { margin:3px 0 5px; color:var(--accent-hover); }
.install .m-error { color:var(--danger); margin-top:6px; }
.entry, .member { width: 100%; font-size: 13px; padding: 6px 0; }
.manager-row { flex-wrap:wrap; row-gap:3px; }
.manager-actions { width:100%; padding-left:32px; justify-content:space-between; flex-wrap:wrap; }
.manager-settings { font-size:12px; }
.entry { width: calc(100% + 14px); margin-inline: -7px; border-radius: 8px; padding-inline: 7px; text-align:left; }
.entry:hover { background: var(--soft); }
.entry.active { background: var(--tint); }
.entry .draft { flex: none; font-size: 12px; color: #a14c2c; }
.entry svg { color: #9aa8ad; }
.role { max-width: 39%; font-size: 11px; color: var(--muted); }
.add-group { justify-content:center; background:var(--soft); color:var(--accent-hover); border:1px dashed #c8dbd7; border-radius: 8px; padding: 9px; width:100%; font-size:13px; }
.add-group:hover { background: var(--tint); }
p { color:var(--muted); font-size: 12px; line-height: 1.7; }
.unsynced { color: #77531e; }
.link { margin-top: 9px; }
</style>
