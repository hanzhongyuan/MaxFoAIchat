<script lang="ts">
import type { ReadingAnchor } from '../drafts.ts'
// Draft objects belong to one login. A stored pixel value alone cannot tell us
// whether the reader had reached the end of this exact conversation.
const knownTails = new WeakMap<object,{scope:string,id:string,anchor?:ReadingAnchor}>()
</script>
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onBeforeUpdate, onMounted, ref, shallowRef, watch } from 'vue'
import {
  ArrowDown, ArrowLeft, Brain, ChevronDown, ChevronUp, ClipboardList, Copy, Download,
  FileText, Forward, LoaderCircle, MessagesSquare, MoreHorizontal, PanelRight, PencilLine, Reply, Search, Settings, X
} from 'lucide-vue-next'
import type { Conversation, Message } from '../../src/shared/api.ts'
import { customizationOf } from '../../src/shared/customization.ts'
import { useDesk } from '../desk.ts'
import { awaitingSync, queueIssue } from '../drafts.ts'
import { analysisModelLabel, chatModelLabel } from '../model-label.ts'
import { errorText, HostError } from '../host.ts'
import { messageGap, positionAt, readingAnchor } from '../reading.ts'
import { attachmentLabels, canReplyToTask, canViewDeliveries, dateLabel, downloadAttachment, fileSize, isProject, kindNames, listenNarrow, managerWorking, nameFor, taskReview, timeOfDay, titleFor } from '../view.ts'
import Face from './Face.vue'
import AgentEditor from './AgentEditor.vue'
import MemberLabel from './MemberLabel.vue'
import Composer from './Composer.vue'
import RoomInfo from './RoomInfo.vue'
import Sheet from './Sheet.vue'
import ForwardSheet from './ForwardSheet.vue'
import PrivateTasks from './PrivateTasks.vue'
import Tasks from './Tasks.vue'
import TaskReconnect from './TaskReconnect.vue'
import ModelActivity from './ModelActivity.vue'
import ModelMessage from './ModelMessage.vue'
import McpRequests from './McpRequests.vue'
import { activeMcpRequest, visibleMcpRequests } from '../mcp-requests.ts'

const props = defineProps<{ chat:Conversation,visible:boolean }>()
const { state, drafts, detail, command, notify, me, open, settings, inbox } = useDesk()
const appearance = computed(() => customizationOf(state.value.settings))
const postGaps = { compact:12, normal:24, relaxed:36 }
const chatStyle = computed(() => ({
  '--chat-font-size': appearance.value.messageFontSize+'px',
  '--chat-post-gap': postGaps[appearance.value.messageSpacing]+'px',
}))
const showTime = computed(() => appearance.value.showMessageTime)
const compactQuery = listenNarrow(1110)
const compact = ref(compactQuery.matches)
const showSubgroups = computed(() => props.chat.kind==='task' || (props.chat.kind==='project' && compact.value))
const panel = ref<'info'|'tasks'|undefined>(props.chat.kind==='project' && !compact.value ? 'info' : undefined)
const sidebar = ref<HTMLElement>()
const feed = ref<HTMLElement>()
const composer = ref<InstanceType<typeof Composer>>()
const tasks = ref<InstanceType<typeof Tasks>>()
const searchBox = ref<HTMLInputElement>()
const pinned = ref(true)
const search = ref(false)
const query = ref('')
const currentHit = ref(0)
const highlight = ref('')
const dragging = ref(false)
const downloading = ref('')
const forwarding = ref<Message>()
const extraction = ref<Message>()
const extractRequest = ref('')
const extracting = computed(() => !!extractRequest.value)
const submitting = ref(false)
const extractError = ref('')
const draft = drafts.get(props.chat)
const title = computed(() => titleFor(state.value,props.chat))
const personal = computed(() => props.chat.kind === 'ai' && !props.chat.asAgentId && props.chat.memberIds.length===1 &&
  props.chat.memberIds[0]===me && props.chat.agentIds.length===1 &&
  state.value.agents.some(a=>props.chat.agentIds[0]===a.id && a.ownerId===me && !a.manager))
const installScope = computed(() => {
  const { chat } = props
  const { activeId, session } = state.value
  if (typeof chat.directInstall!=='boolean' || !props.visible || activeId!==chat.id ||
      session?.accountId!==me || session.locked || chat.ownerId!==me || !chat.memberIds.includes(me) ||
      chat.asAgentId || chat.viewerMembershipStale) return
  if (personal.value) return 'private'
  if (isProject(chat)) return 'project'
})
const panelTitle = computed(() => {
  if (panel.value==='tasks') return personal.value ? '在途任务' : '任务与成果'
  if (props.chat.kind==='task') return '小群与成员'
  if (props.chat.kind==='project') return '项目信息'
  return installScope.value==='private' ? '会话设置' : '会话信息'
})
// Local generation placeholders are activity, never searchable or quotable history.
const currentRows = computed(() => state.value.messages.filter(m => m.conversationId===props.chat.id))
const recent = computed(() => {
  const rows=currentRows.value.filter(m=>m.status!=='generating')
  if(!draft.echoes.length||props.chat.viewerMembershipStale)return rows
  const seen=new Set(rows.filter(m=>m.senderId===me).map(m=>m.clientId??m.id))
  return rows.concat(draft.echoes.filter(m=>!seen.has(m.id)))
})
const mcpRequests = computed(() => visibleMcpRequests(state.value,props.chat))
const activeMcp = computed(() => mcpRequests.value.filter(activeMcpRequest))
const personalStatus = computed(() => {
  const {chat} = props
  const {session,activeId} = state.value
  if (!personal.value || activeMcp.value.length || activeId!==chat.id || chat.ownerId!==me || chat.viewerMembershipStale ||
      session?.accountId!==me || session.locked) return
  const row = currentRows.value.at(-1)
  if (row?.status==='generating' && row.agentId===chat.agentIds[0] && row.senderId===me && !row.forwarded) return row
})
const earlier = shallowRef<Message[]>([])
const loadingPage = ref(false)
const exhausted = ref(false)
const access = computed(() => JSON.stringify([props.chat.id,props.chat.revision,
  props.chat.memberIds,props.chat.agentIds,props.chat.asAgentId]))
const messages = computed(() => {
  if (!earlier.value.length) return recent.value
  const first=recent.value.find(m=>m.seq>0)?.seq
  if(!first) return recent.value
  return [...earlier.value.filter(m=>m.seq<first),...recent.value]
})
// Only the feed is staged. Search, replies and the task panel see the complete
// projection immediately. Bookmarks and old pixel positions need real heights.
const initialRows=32
function previousTail() {
  const tail=knownTails.get(draft)
  if(tail?.scope===access.value) return tail
}
const tail=previousTail()
const omitted=ref(!draft.anchor && (tail ? tail.id===messages.value.at(-1)?.id : draft.scroll===undefined)
  ? Math.max(0,messages.value.length-initialRows) : 0)
const shown=computed(()=>omitted.value ? messages.value.slice(omitted.value) : messages.value)
const before = computed(() => messages.value.find(m=>m.seq>0)?.seq || 0)
const canLoad = computed(() => before.value>1 && !exhausted.value)
const gap = computed(() => earlier.value.length ? messageGap(messages.value) : undefined)
const lookup = computed(() => new Map(messages.value.map(m => [m.id,m])))
const fileLabels = computed(() => attachmentLabels(messages.value))
const project = computed(() => state.value.projects.find(p => p.conversationId === props.chat.id))
const managerStatus = computed(() => {
  const { chat } = props
  const { session,activeId,agents } = state.value
  const p = project.value
  if (!p?.managerReply || activeMcp.value.some(r=>r.actorId===chat.managerId) || !isProject(chat) || activeId!==chat.id || chat.ownerId!==me || !chat.memberIds.includes(me) ||
      !chat.managerId || !chat.agentIds.includes(chat.managerId) || chat.asAgentId || chat.viewerMembershipStale ||
      session?.accountId!==me || session.locked || p.progressPending || p.status!=='active' ||
      !p.control?.canRun || p.control.paused || p.control.pending || p.control.transfer ||
      p.control.holderId && p.control.holderId!==session.deviceId ||
      !agents.some(a=>a.id===chat.managerId && a.manager && a.ownerId===me && !a.shared)) return
  return p.managerReply
})
const editing = ref('')
const personalModel = computed(() => {
  const id = personal.value && state.value.agentProfiles?.[props.chat.agentIds[0]]?.profileId
  if (id) return state.value.modelCatalog?.profiles.find(p => p.id === id)?.name ?? '模型待选择'
})
function humanRoom(c:Conversation) {
  if(c.asAgentId || c.kind==='agent' || !c.memberIds.includes(me)) return false
  return c.kind!=='ai' || c.ownerId===me
}
const targets=computed(()=>humanRoom(props.chat)
  ? state.value.conversations.filter(c=>c.id!==props.chat.id && humanRoom(c)) : [])
function canForward(m:Message) {
  return !!targets.value.length && m.mine && !m.agentId && !m.forwarded && m.seq>0 && m.status==='sent'
}
const memoryModel = computed(() => analysisModelLabel(state.value.settings?.model,'memory'))
const memoryScope = computed(() => {
  if (!memoryModel.value || props.chat.asAgentId) return
  if (isProject(props.chat) && props.chat.ownerId===me) return props.chat.id
  if (personal.value) return me
})
// A confirmation opened for a different service must not release the source.
watch(() => JSON.stringify(state.value.settings?.model), () => {
  extraction.value=undefined
  extractRequest.value=''
  submitting.value=false
})
const parent = computed(() => state.value.conversations.find(c=>c.id===props.chat.parentId))
const outstanding = computed(() => {
  const p=project.value
  if (!p) return 0
  return p.tasks.filter(t=>p.managerReview
    ? t.reason==='原交付待核对' || ['awaitingReply','failed','waiting','paused'].includes(t.status) && !managerWorking(t)
    : ['submitted','awaitingReply','failed','waiting','paused','accepted'].includes(t.status)).length
})
const questionTasks = computed(() => {
  const result = new Map<string,string>()
  const p = project.value
  if (!p || state.value.session?.accountId!==me || state.value.activeId!==props.chat.id) return result
  for (const task of p.tasks) {
    if (task.status!=='awaitingReply' || !task.questionMessageId || !canReplyToTask(state.value,props.chat,p,task)) continue
    const m = lookup.value.get(task.questionMessageId)
    if (m && !m.forwarded && m.seq>0 && m.status==='sent' && m.senderId===me && m.agentId===task.assigneeId) result.set(m.id,task.id)
  }
  return result
})
// Only a newly delivered worker question in an already open, owner-only group
// can select a reply. A restored history or a later permission change cannot.
const replyScope = computed(() => {
  const { chat, visible } = props
  const { session, online, activeId, agents } = state.value
  const p = project.value
  const control = p?.control
  if (!visible || !online || activeId!==chat.id || session?.accountId!==me || session.locked ||
      !isProject(chat) || !chat.viewKey || chat.revision===undefined || chat.historyPending || chat.archived ||
      chat.ownerId!==me || chat.asAgentId || chat.viewerMembershipStale || chat.memberIds.length!==1 ||
      chat.memberIds[0]!==me || chat.members?.some(m=>m.accountId!==me || m.asAgentId) ||
      !chat.agentIds.every(id=>agents.some(a=>a.id===id && a.ownerId===me && !a.shared)) ||
      p?.status!=='active' || p.progressPending || !control?.canRun || control.paused || control.pending ||
      control.transfer || control.holderId && control.holderId!==session.deviceId) return
  return JSON.stringify([session.deviceId,chat.viewKey,access.value,chat.managerId,control.holderId])
})
const incomingQuestion = shallowRef<{ id:string, taskId:string, version?:string }>()
const lastPost = computed(() => recent.value.at(-1))
let observedSeq = Math.max(props.chat.lastSeq ?? 0, lastPost.value?.seq ?? 0)
watch([replyScope,lastPost,project,() => props.chat.lastSeq], ([scope,m,p,seq],[previous]) => {
  const fresh = !!m && m.seq>observedSeq
  observedSeq = Math.max(observedSeq,seq ?? 0,m?.seq ?? 0)
  const waiting = p?.tasks.filter(t=>t.status==='awaitingReply')
  const task = waiting?.length===1 ? waiting[0] : undefined
  if (!scope || scope!==previous || !m || m.seq<observedSeq || m.manager || !m.replyTo || m.attachment ||
      !task || task.canSupplement || task.managerReview?.state==='awaitingReply' || !task.sourceMessageId ||
      questionTasks.value.get(m.id)!==task.id) {
    incomingQuestion.value=undefined
    return
  }
  const current=incomingQuestion.value
  if (current?.id===m.id && current.taskId===task.id && current.version===task.version) return
  incomingQuestion.value = fresh && !document.hidden && pinned.value && !restoring && !search.value &&
    !document.querySelector('dialog[open]') ? {id:m.id,taskId:task.id,version:task.version} : undefined
})
const inProgress = computed(() => {
  const p=project.value
  return p?.tasks.filter(t=>['assigned','running'].includes(t.status) || p.managerReview && managerWorking(t)).length || 0
})
const blockedReviews = computed(() => project.value?.managerReview
  ? project.value.tasks.filter(t=>taskReview(t)?.state==='blocked').length : 0)
// Delivery notices have no task ID. Only the current room's task records
// can identify a result, even if multiple tasks share a title or a file name.
const latestDelivery = computed(() => {
  const p=project.value
  if (!p || p.progressPending || !canViewDeliveries(state.value,props.chat)) return
  return p.tasks.filter(t=>t.status==='delivered').sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0))[0]
})
async function viewDelivery() {
  const result=latestDelivery.value
  if (!result) return
  panel.value='tasks'
  await nextTick()
  const current=latestDelivery.value
  if (alive && current?.id===result.id && current.version===result.version) tasks.value?.select(result.id)
}
const roomType = computed(() => {
  if (props.chat.kind==='ai') return state.value.agents.find(a=>a.id===props.chat.agentIds[0])?.role || '智能体'
  if (props.chat.kind==='agent') return state.value.standalone===true ? 'AI 互聊' : '已获双方授权的 AI 互聊'
  return kindNames[props.chat.kind]
})
const closed = computed(() => project.value?.status==='closed')
const runnable = computed(() => !closed.value && (project.value?.control?.canRun ?? true))
const matches = computed(() => {
  const q=query.value.trim().toLowerCase()
  return q ? messages.value.filter(m => [m.text,m.senderName,m.attachment?.name].some(t=>t?.toLowerCase().includes(q))) : []
})
// The host replaces snapshots. Local navigation, panel toggles and search
// keystrokes can reuse rows until their data or actions change. Local echoes
// also change status in place, so that field is tracked per row below.
const rowInputs = computed(()=>[state.value,props.chat,shown.value,canLoad.value,loadingPage.value,downloading.value])
let displayDay=new Date().toDateString()
onBeforeUpdate(()=>{ displayDay=new Date().toDateString() })
const sendingStatus = { sent:'', sending:'发送中', pending:'待发送', checking:'核对中', syncing:'待同步', failed:'发送失败' }
const queued = computed(() => new Map(state.value.outbox.filter(row=>row.conversationId===props.chat.id).map(row=>[row.id,row])))
function outboxItem(m:Message) {
  if (m.senderId===me && (m.status==='pending' || m.status==='checking' || m.status==='syncing')) {
    return queued.value.get(m.clientId ?? m.id)
  }
}
function deliveryStatus(m:Message) {
  const item=outboxItem(m)
  if (m.status==='checking' || item?.status==='checking') return sendingStatus.checking
  const issue=item && queueIssue(item)
  if (issue) return '需核对 · '+issue
  if (item && awaitingSync(item)) return sendingStatus.syncing
  return m.status && m.status!=='generating' ? sendingStatus[m.status] : ''
}
const marked = new Map<string,HTMLElement>()
let priorRead = 0
let flash: number | undefined
let alive = true
let restoring = true
let priorOffset = 0
let temporaryScroll: number | undefined
let frame:number|undefined
function cancelPrefix() {
  if(frame!==undefined) window.cancelAnimationFrame(frame)
  frame=undefined
}
function schedulePrefix() {
  if(frame!==undefined || !omitted.value || !alive || !props.visible || restoring) return
  // Give the current rows a paint before mounting another batch.
  frame=window.requestAnimationFrame(()=>{
    frame=window.requestAnimationFrame(()=>{
      frame=undefined
      void revealPrefix(20)
    })
  })
}
async function revealPrefix(count=omitted.value) {
  const box=feed.value
  if(!omitted.value || !box || !alive || !props.visible || restoring) return
  cancelPrefix()
  const scope=access.value
  const height=box.scrollHeight, top=box.scrollTop
  const atEnd=height-top-box.clientHeight<=24
  const anchor=atEnd ? undefined : readingAnchor(box,shown.value,marked)
  omitted.value=Math.max(0,omitted.value-count)
  await nextTick()
  if(!alive || !props.visible || restoring || scope!==access.value || box!==feed.value) return
  if(atEnd) box.scrollTop=box.scrollHeight
  else if(!anchor || !positionAt(box,shown.value,marked,anchor)) box.scrollTop=top+box.scrollHeight-height
  remember()
}
// Local pages never enter the draft, host snapshot or browser storage. A changed audience
// invalidates both displayed pages and in-flight replies from the previous membership.
watch([access,recent], ([key,rows],[previousKey,prior])=>{
  const head=rows.find(m=>m.seq>0)?.seq
  if(key!==previousKey || !head) {
    cancelPrefix()
    omitted.value=0
    earlier.value=[]
    exhausted.value=false
    extraction.value=undefined
    forwarding.value=undefined
    priorOffset=0
    temporaryScroll=undefined
    return
  }
  // A first login can show the recent 100 messages while an older prefix
  // arrives. The latest message did not change, but its position just moved.
  const formerHead=prior.find(m=>m.seq>0)?.seq
  if((!formerHead || head<formerHead) && pinned.value && !restoring) {
    if(!earlier.value.length && !loadingPage.value && !draft.anchor) {
      omitted.value=Math.max(0,rows.length-Math.max(initialRows,prior.length-omitted.value))
    }
    void bottom()
  }
  if(omitted.value) omitted.value=Math.min(omitted.value,Math.max(0,rows.length-initialRows))
  if(!earlier.value.length && pinned.value && !loadingPage.value) return
  // As new messages arrive the host drops the oldest row of its current window.
  // Keep those rows between the pages the reader has already requested.
  const saved=prior.filter(m=>m.seq>0 && m.seq<head)
  if(saved.length && saved.at(-1)!.seq===head-1) {
    earlier.value=[...earlier.value.filter(m=>m.seq<saved[0].seq),...saved]
  } else if(saved.length) {
    earlier.value=[]
    priorOffset=0
    temporaryScroll=undefined
    exhausted.value=false
  }
})
async function historyPage(beforeSeq:number,limit:number) {
  const {id,viewKey,revision}=props.chat
  const page=await command('history.page',{conversationId:id,beforeSeq,limit,...(viewKey&&{viewKey,revision})}) as {messages:Message[],hasMore:boolean}
  if(!Array.isArray(page?.messages) || page.messages.length>limit ||
    page.messages.some((m,i)=>m.conversationId!==props.chat.id || m.seq<=0 || m.seq>=beforeSeq ||
      i>0 && page.messages[i-1].seq>=m.seq)) {
    notify('早期消息页不完整，请重新加载','error')
    return
  }
  return page
}
async function fillGap() {
  const pending=gap.value
  if(!pending || loadingPage.value) return
  const scope=access.value
  const count=Math.min(100,pending.end-pending.first)
  loadingPage.value=true
  try {
    const page=await historyPage(pending.first+count,count)
    if(!page || !alive || scope!==access.value || gap.value?.first!==pending.first) return
    const next=page.messages.filter(m=>m.seq<gap.value!.end)
    earlier.value=[...earlier.value,...next].sort((a,b)=>a.seq-b.seq)
    await nextTick()
    if(!alive || scope!==access.value) return
    if(next.length) marked.get(next[0].id)?.scrollIntoView({block:'start'})
    remember()
  } catch { /* useHost reports sync errors */ }
  finally { loadingPage.value=false }
}
async function loadEarlier(searching=false) {
  if (!canLoad.value || loadingPage.value) return
  const scope=access.value
  const beforeSeq=before.value
  loadingPage.value=true
  try {
    if(omitted.value) {
      await revealPrefix()
      if(!alive || scope!==access.value || !props.visible) return
    }
    const page=await historyPage(beforeSeq,100)
    const el=feed.value
    if(!page || !alive || !el || scope!==access.value || !before.value || before.value>beforeSeq) return
    const height=el.scrollHeight
    const position=el.scrollTop
    const selected=matches.value[currentHit.value]?.id
    // Part of the requested page may have arrived through a background sync
    // first. Keep only its missing prefix and still search the newly visible rows.
    earlier.value=[...page.messages.filter(m=>m.seq<before.value),...earlier.value]
    exhausted.value=!page.hasMore || !page.messages.length
    await nextTick()
    if(!alive || scope!==access.value) return
    const added=el.scrollHeight-height
    priorOffset+=added
    el.scrollTop=position+added
    if(query.value) {
      const newHit=matches.value.findLastIndex(m=>m.seq>0 && m.seq<beforeSeq)
      const kept=matches.value.findIndex(m=>m.id===selected)
      currentHit.value=searching && newHit>=0?newHit:Math.max(0,kept)
      if(searching && newHit>=0) jump(matches.value[newHit].id)
      else if(searching) notify(canLoad.value?'这页没有匹配的消息，还可以继续向前查找。':'已到可查看的最早消息。')
    } else el.scrollTop=Math.max(0,el.scrollTop-Math.min(added,el.clientHeight*.4))
    remember()
  } catch { /* service errors are displayed by useHost */ }
  finally { loadingPage.value=false }
}
function mark(el:unknown, id: string) {
  if (el instanceof HTMLElement) marked.set(id,el)
  else marked.delete(id)
}
function isNewDay(index:number) {
  return index===0 || new Date(shown.value[index-1].createdAt).toDateString()!==new Date(shown.value[index].createdAt).toDateString()
}
function remember() {
  const box=feed.value
  if (!box || !props.visible || restoring || !box.clientHeight) return
  pinned.value = box.scrollHeight-box.scrollTop-box.clientHeight <= 24
  const last=messages.value.at(-1)
  if(pinned.value && last) {
    // If a newer message arrives while away, restore the old viewport without
    // marking the new tail read. This fallback is kept only for this login.
    knownTails.set(draft,{scope:access.value,id:last.id,
      anchor:omitted.value ? readingAnchor(box,shown.value,marked) : undefined})
  } else knownTails.delete(draft)
  // Partial heights are not valid saved positions. An explicit scroll away
  // from the end still yields a usable message bookmark, even on quick exit.
  if(omitted.value) schedulePrefix()
  else temporaryScroll=box.scrollTop
  const value=omitted.value ? draft.scroll : Math.max(0,Math.round(box.scrollTop-priorOffset))
  const anchor=pinned.value ? undefined : readingAnchor(box,shown.value,marked)
  if (draft.scroll!==value || draft.anchor?.seq!==anchor?.seq || draft.anchor?.offset!==anchor?.offset) {
    draft.scroll=value
    draft.anchor=anchor
    drafts.schedule(props.chat.id)
  }
  read()
}
function read() {
  if (!props.visible || !alive || restoring || !pinned.value || document.hidden || !document.hasFocus() ||
    !props.chat.unread || document.querySelector('dialog[open]')) return
  const seq=messages.value.findLast(m=>(!m.status || m.status==='sent') && m.seq>0)?.seq ?? 0
  if (seq <= priorRead) return
  priorRead = seq
  void command('read',{conversationId:props.chat.id,seq}).catch(() => {priorRead=0})
}
async function bottom() {
  await nextTick()
  if (!feed.value || !props.visible) return
  feed.value.scrollTop=feed.value.scrollHeight
  pinned.value=true
  remember()
}
async function restore() {
  restoring=true
  const previous=previousTail()
  const fallback=previous?.id!==messages.value.at(-1)?.id ? previous?.anchor : undefined
  if(fallback) omitted.value=0
  await nextTick()
  const el=feed.value
  if (!el || !props.visible) return
  const anchor=draft.anchor ?? fallback
  const scope=access.value
  if(anchor && anchor.seq<before.value && !loadingPage.value && (props.chat.viewKey||state.value.online)){
    loadingPage.value=true
    try {
      const end=Math.min(before.value,anchor.seq+100)
      const page=await historyPage(end,200)
      if(page && alive && scope===access.value && anchor.seq<before.value) {
        const height=el.scrollHeight
        earlier.value=[...page.messages.filter(m=>m.seq<before.value),...earlier.value]
        exhausted.value=!page.hasMore
        await nextTick()
        priorOffset+=Math.max(0,el.scrollHeight-height)
      }
    } catch { /* Fall back to a position in the available window. */ }
    finally { loadingPage.value=false }
  }
  if(!alive || !props.visible) return
  if (!anchor || scope!==access.value || !positionAt(el,messages.value,marked,anchor)) {
    // Settings unmounts the chat. A different font or spacing changes where the same last message ends.
    const sameTail=previous && previous.scope===access.value && previous.id===messages.value.at(-1)?.id
    el.scrollTop=omitted.value || sameTail ? el.scrollHeight : temporaryScroll ?? draft.scroll ?? el.scrollHeight
  }
  restoring=false
  remember()
}
async function jump(id:string) {
  if(omitted.value && !marked.has(id) && lookup.value.has(id)) {
    const scope=access.value
    await revealPrefix()
    if(!alive || scope!==access.value || !props.visible) return
  }
  const node=marked.get(id)
  if (!node) { notify('当前记录中找不到原消息', 'error'); return }
  node.scrollIntoView({block:'center'})
  remember()
  highlight.value=id
  window.clearTimeout(flash)
  flash=window.setTimeout(() => {highlight.value=''},2000)
}
function nextHit(inc:number) {
  if (!matches.value.length) return
  currentHit.value = (currentHit.value+inc+matches.value.length)%matches.value.length
  jump(matches.value[currentHit.value].id)
}
function toggleSearch() {
  search.value=!search.value
  query.value=''
  if(search.value) void nextTick(() => searchBox.value?.focus())
}
function toggle(which:'tasks'|'info') { panel.value=panel.value===which?undefined:which }
async function showTask(id?:string) {
  if(!isProject(props.chat)) return
  panel.value='tasks'
  await nextTick()
  if(id)tasks.value?.select(id)
}
function escape(e:KeyboardEvent) {
  if(e.defaultPrevented || document.querySelector('dialog[open]')) return
  if(search.value) { toggleSearch(); e.preventDefault() }
  else if(panel.value) { panel.value=undefined; e.preventDefault() }
}
async function download(item:NonNullable<Message['attachment']>) {
  if(downloading.value) return
  downloading.value=item.id
  try {
    const file=await command('attachment.download',{conversationId:props.chat.id,id:item.id})
    if(!alive) return
    if(file && typeof file==='object' && 'base64' in file && typeof file.base64==='string') {
      downloadAttachment(item.name,file.base64)
    } else notify('附件暂时不可下载', 'error')
  } catch { /* shown by host */ }
  finally { downloading.value='' }
}
async function copy(m:Message) {
  try { await navigator.clipboard.writeText(m.text); notify('已复制') }
  catch { notify('无法访问剪贴板，请手动选择文字复制','error') }
}
function canExtract(m:Message) {
  return !!(memoryScope.value && !m.forwarded && !m.agentId && !m.assigneeId && !m.attachment && m.text.trim() && (m.mine || isProject(props.chat))
    && (!m.status || m.status==='sent'))
}
function emptyExtractionHint(text:string) {
  // Explain an empty result only. The host still decides which sources can be analyzed.
  if(text.includes('不再') && text.split(/[，,。；;！!？?\r\n]/u).some(part=>part.trim() && !part.includes('不再'))) {
    return '未提炼出新记忆。消息含否定表述，可单独发送仍有效的要求再提炼。'
  }
  return '这条消息中没有新的候选记忆。'
}
function receiptFor(message:Message) {
  return state.value.extractions?.find(row=>row.messageId===message.id &&
    row.conversationId===props.chat.id && row.scopeId===memoryScope.value)
}
function selectExtraction(message:Message) {
  const prior=receiptFor(message)
  if(prior?.status==='done' && state.value.memories.some(m=>!m.confirmed && prior.candidates?.includes(m.id))) {
    notify('这条消息已有候选记忆，请到设置中确认后生效。')
    return
  }
  extractError.value=''
  extractRequest.value=prior && ['running','unknown'].includes(prior.status) ? prior.requestId : ''
  extraction.value=message
}
const receipt=computed(()=>{
  const row=extraction.value && receiptFor(extraction.value)
  return row && row.requestId===extractRequest.value ? row : undefined
})
watch(receipt,row=>{
  const message=extraction.value
  if(!message || !row) return
  submitting.value=false
  extractError.value=''
  if(row.status==='running') return
  if(row.status==='unknown') {
    extractError.value='尚未核实提交结果，请到设置的长期记忆中核对，勿重复提炼。'
    return
  }
  extractRequest.value=''
  if(row.status==='failed') {
    extractError.value=row.error || '提炼未完成，请检查原消息后重试'
    return
  }
  extraction.value=undefined
  const count=row.candidates?.length
  notify(count?'已提炼 '+count+' 条候选记忆，请到设置中确认后生效。':emptyExtractionHint(message.text))
})
async function extract() {
  const message=extraction.value
  if (!message || extracting.value || !canExtract(message)) return
  const requestId=crypto.randomUUID()
  extractRequest.value=requestId
  submitting.value=true
  extractError.value=''
  try {
    const result=await command('memory.extract',{messageId:message.id,scopeId:memoryScope.value,
      conversationId:props.chat.id,background:true,requestId})
    if(extractRequest.value!==requestId) return
    if(result && typeof result==='object' && 'requestId' in result && typeof result.requestId==='string') {
      extractRequest.value=result.requestId
    } else throw new HostError('未取得提炼回执')
  } catch(e) {
    if(extractRequest.value!==requestId || receipt.value) return
    if(e instanceof HostError) {
      extractError.value='暂未收到受理回执，正在核对处理结果，请勿重复提交。'
    } else {
      extractRequest.value=''
      extractError.value=errorText(e)
    }
  } finally {
    if(extraction.value===message) submitting.value=false
  }
}
function drop(e:DragEvent) {
  dragging.value=false
  const files=e.dataTransfer?.files
  if (!files?.length) return
  if(files.length>1) { notify('每次请添加一个附件','error'); return }
  composer.value?.choose(files[0])
}
function save() { void drafts.flush(props.chat.id).catch(()=>{}) }
function onResize() {
  compact.value=compactQuery.matches
  // The sidebar owns its dialogs. Unmounting an open one would discard the
  // current form and bypass its normal close confirmation.
  if (compact.value) {
    if (sidebar.value?.querySelector('dialog[open]')) detail.value=true
    else panel.value=undefined
  }
  else if (!panel.value && props.chat.kind==='project') panel.value='info'
  if (pinned.value && !restoring) void bottom()
}
function visibility() {
  if (document.hidden) save()
  else read()
}
onMounted(() => {
  void restore()
  compactQuery.addEventListener('change', onResize)
  window.addEventListener('focus', read)
  window.addEventListener('pagehide', save)
  document.addEventListener('visibilitychange',visibility)
})
onBeforeUnmount(() => {
  alive=false
  cancelPrefix()
  window.clearTimeout(flash)
  compactQuery.removeEventListener('change', onResize)
  window.removeEventListener('focus', read)
  window.removeEventListener('pagehide',save)
  document.removeEventListener('visibilitychange',visibility)
  save()
})
watch(() => props.visible, visible=>{ if(visible) void restore(); else {cancelPrefix(); save()} })
// Reflow around the message under the reader's eyes or follow the current tail.
watch([() => appearance.value.messageFontSize, () => appearance.value.messageSpacing, showTime], () => {
  if (!props.visible || restoring) return
  if (pinned.value) void bottom()
  else void restore()
})
watch([() => messages.value.at(-1)?.id, () => !!personalStatus.value, () => !!managerStatus.value,
  () => JSON.stringify(mcpRequests.value.map(r=>[r.id,r.status])),
  () => !!personalStatus.value?.reconnecting, () => !!managerStatus.value?.reconnecting,
  () => project.value?.tasks.filter(t=>t.status==='running' && (t.reconnecting || t.thinking)).length],
  () => { if(pinned.value && !restoring) void bottom() })
watch(() => props.chat.unread, read, {flush:'post'})
watch(query, () => { currentHit.value = Math.max(matches.value.length-1,0); nextHit(0) })
watch(panel, () => { if (pinned.value && !restoring) void bottom() })
defineExpose({showTask})
</script>
<template>
  <section class="window m-row m-grow" @keydown.esc="escape">
    <div class="main m-col m-grow" :style="chatStyle" @dragover.prevent="dragging=$event.dataTransfer?.types.includes('Files') ?? false"
      @dragleave.self="dragging=false" @drop.prevent="drop">
      <header class="header m-row">
        <button class="m-icon back" aria-label="返回会话列表" @click="detail=false"><ArrowLeft :size="19"/></button>
        <button v-if="parent" class="m-text parent" :title="'返回 '+parent.title" @click="open(parent.id)"><ArrowLeft :size="15"/>大群</button>
        <div class="m-grow heading">
          <h2 class="m-clip" :title="title">
            <MemberLabel v-if="chat.kind==='ai' || chat.kind==='agent'" :ids="chat.agentIds"/>
            <template v-else>{{ title }}</template>
          </h2>
          <div class="line m-row" v-if="project">
            <span v-if="closed" class="m-tag">已结项</span>
            <span v-else-if="project.progressPending" class="m-clip alert" :title="project.control?.label">
              {{ project.control?.pending || project.control?.paused || project.control?.transfer ? project.control.label : '调度端进度未同步' }}
            </span>
            <span v-else-if="project.control?.label && !runnable" class="m-clip alert" :title="project.control.label">{{ project.control.label }}</span>
            <template v-else>
              <span>待处理 {{ outstanding }}</span><i></i>
              <template v-if="blockedReviews">
                <span class="alert" title="打开任务查看 AI 管理员验收受阻的原因">验收受阻 {{ blockedReviews }}</span><i></i>
              </template>
              <span :class="{'m-clip':blockedReviews}">进行中 {{ inProgress }}</span><i v-if="!blockedReviews"></i>
              <button v-if="!blockedReviews && latestDelivery" :key="latestDelivery.id" class="delivery m-row"
                      aria-label="查看成果" :aria-description="latestDelivery.title" :title="'查看成果 · '+latestDelivery.title"
                      @click="viewDelivery">
                <span class="m-clip">最新交付 {{ latestDelivery.path || latestDelivery.title }}</span>
                <strong>查看成果</strong>
              </button>
              <span v-else-if="!blockedReviews" class="m-clip">最新交付 暂无</span>
            </template>
          </div>
          <div class="line m-row" v-else>
            <span class="m-clip">{{ roomType }}</span>
            <button v-if="chat.kind==='ai' && state.settings" class="model-tag m-clip" @click="settings('models')">
              {{ personalModel ?? chatModelLabel(state.settings.model, '离线演示') }}
            </button>
            <span v-if="chat.archived" class="m-tag">已归档</span>
          </div>
        </div>
        <div class="actions m-row">
          <button v-if="personal" class="m-icon labeled edit-agent" title="编辑智能体" aria-label="编辑智能体"
            @click="editing=chat.agentIds[0]"><PencilLine :size="16"/><span>编辑智能体</span></button>
          <button v-if="showSubgroups" class="m-icon labeled" :class="{marked:panel==='info'}"
            :title="chat.kind==='project'?'小群与会话信息':'小群与成员'" :aria-expanded="panel==='info'" @click="toggle('info')">
            <MessagesSquare :size="16"/>小群
          </button>
          <button v-if="isProject(chat) || personal" class="m-icon labeled" :class="{marked:panel==='tasks'}" @click="toggle('tasks')">
            <ClipboardList :size="17"/>任务
          </button>
          <button class="m-icon" aria-label="查找消息" title="查找消息" :class="{marked:search}" @click="toggleSearch"><Search :size="18"/></button>
          <button v-if="installScope==='private'" class="m-icon labeled chat-settings" title="会话设置（工具和技能）" aria-label="会话设置"
            :class="{marked:panel==='info'}" :aria-expanded="panel==='info'" @click="toggle('info')">
            <Settings :size="17"/><span>会话设置</span>
          </button>
          <button v-else-if="!showSubgroups" class="m-icon" title="会话信息" aria-label="会话信息" :class="{marked:panel==='info'}"
            :aria-expanded="panel==='info'" @click="toggle('info')">
            <component :is="chat.kind==='project' ? PanelRight:MoreHorizontal" :size="19"/>
          </button>
        </div>
      </header>
      <ModelActivity v-if="personalStatus" class="private-answer" kind="private" :room-id="chat.id"
        :agent-id="chat.agentIds[0]" :request-id="personalStatus.id" :reconnecting="personalStatus.reconnecting"/>
      <ModelActivity v-if="managerStatus && chat.managerId" class="manager-answer" kind="manager" :room-id="chat.id"
        :agent-id="chat.managerId" :request-id="managerStatus.requestId ?? chat.managerId" :reconnecting="managerStatus.reconnecting"/>
      <TaskReconnect v-if="project" :chat="chat" :project="project"/>
      <div v-if="search" class="find m-row">
        <Search :size="15"/><input ref="searchBox" v-model="query" class="m-grow" placeholder="搜索已加载的消息" aria-label="消息关键词"
          @keydown.enter.prevent="!$event.isComposing && nextHit($event.shiftKey?1:-1)">
        <span v-if="query" class="m-muted">{{ matches.length ? currentHit+1 : 0 }}/{{ matches.length }}</span>
        <button v-if="query && canLoad" class="m-text before" :disabled="loadingPage" @click="loadEarlier(true)">{{ loadingPage?'查找中':'查更早' }}</button>
        <button class="m-icon" title="上一条" aria-label="上一条" :disabled="!matches.length" @click="nextHit(-1)"><ChevronUp :size="16"/></button>
        <button class="m-icon" title="下一条" aria-label="下一条" :disabled="!matches.length" @click="nextHit(1)"><ChevronDown :size="16"/></button>
        <button class="m-icon" aria-label="关闭查找" @click="toggleSearch"><X :size="16"/></button>
      </div>
      <div class="feed-wrap m-grow">
        <div class="feed m-scroll" ref="feed" role="log" aria-live="polite" :aria-busy="omitted>0" tabindex="0" :aria-label="title+' 的聊天记录'" @scroll.passive="remember">
          <div v-if="canLoad || exhausted || earlier.length" class="older m-row">
            <button v-if="canLoad" class="m-text before" :disabled="loadingPage" @click="loadEarlier()">
              <LoaderCircle v-if="loadingPage" class="m-spinner" :size="13"/><ChevronUp v-else :size="14"/>
              {{ loadingPage?'正在加载…':'加载更早消息' }}
            </button>
            <span v-else class="m-muted">已到可查看的最早消息</span>
          </div>
          <div v-if="!messages.length && !personalStatus && !managerStatus && !mcpRequests.length" class="empty m-empty">
            <Face :name="title" :kind="chat.kind" :seed="chat.id" :size="57"/>
            <h3 class="m-wrap">{{ title }}</h3>
            <p v-if="chat.historyPending" role="status">{{ state.online?'正在同步聊天记录…':'本机还没有这段记录，联网后将继续同步。' }}</p>
            <p v-else-if="project?.progressPending">调度端进度未同步，请在「任务」中查看调度状态。</p>
            <p v-else-if="project && !closed">{{ project.goal!==title?project.goal:'在群里讨论需求，点「任务」安排分工。' }}</p>
            <p v-else-if="chat.kind==='ai'">{{ !personalModel && state.settings?.model.provider==='demo'?'正在使用演示模型。在「设置 → 模型」添加连接后，到「岗位」选择日常对话模型。':'发送第一条消息，开始对话。' }}</p>
            <p v-else>这里还没有消息</p>
          </div>
          <template v-for="(m,index) in shown" :key="m.clientId??m.id"
            v-memo="[rowInputs,displayDay,showTime,m.status,highlight===m.id]">
            <div class="older m-row" v-if="gap && gap.index===index+omitted">
              <button class="m-text before" :disabled="loadingPage" @click="fillGap">
                <ChevronDown :size="14"/>中间还有 {{ gap.end-gap.first }} 条消息 · 继续加载
              </button>
            </div>
            <div v-if="isNewDay(index)" class="date">{{ dateLabel(m.createdAt) }}</div>
            <article :ref="el=>mark(el,m.id)" :class="['post',{mine:m.mine,highlight:highlight===m.id}]"
              :title="showTime ? undefined : timeOfDay(m.createdAt)">
              <Face :kind="m.agentId ? (m.manager || m.agentId===chat.managerId?'manager':'ai') : 'direct'" :name="m.senderName" :seed="m.agentId||m.senderId" :size="36"/>
              <div class="message m-col">
                <div class="by m-row">
                  <strong class="m-clip" :title="m.senderName">{{ m.senderName }}</strong>
                  <span v-if="m.role" class="m-tag m-clip" :title="m.role">{{ m.role }}</span>
                  <time :class="{'visually-hidden':!showTime}">{{ timeOfDay(m.createdAt) }}</time>
                </div>
                <div class="bubble">
                  <div v-if="m.forwarded" class="assigned m-row"><Forward :size="13"/>转发摘要 · 仅供阅读</div>
                  <div v-if="m.assigneeId" class="assigned m-clip">指派给 {{ nameFor(state,m.assigneeId) }}</div>
                  <button v-if="m.replyTo" class="quote m-clip" :disabled="!lookup.has(m.replyTo)" @click="jump(m.replyTo)">
                    {{ lookup.has(m.replyTo) ? lookup.get(m.replyTo)?.senderName+' · '+(lookup.get(m.replyTo)?.text || '附件') : canLoad?'原消息尚未加载或不可见':'原消息不可见' }}
                  </button>
                  <template v-if="m.text && m.text!==('[附件] '+m.attachment?.name)">
                    <ModelMessage v-if="m.agentId && !m.forwarded && !m.mine" :text="m.text"/>
                    <p v-else class="m-wrap">{{ m.text }}</p>
                  </template>
                  <button v-if="m.attachment" :disabled="!!downloading || (!!m.status && m.status!=='sent')" class="file m-row" @click="download(m.attachment)">
                    <FileText :size="25"/>
                    <span class="m-col m-grow">
                      <strong class="m-clip">{{ m.attachment.name }}</strong>
                      <span class="m-muted m-wrap">{{ fileSize(m.attachment.size) }}<template v-if="fileLabels.has(m.id)"> · {{ fileLabels.get(m.id) }}</template></span>
                    </span>
                    <LoaderCircle v-if="downloading===m.attachment.id" class="m-spinner" :size="16"/><Download v-else-if="!m.status || m.status==='sent'" :size="17"/>
                  </button>
                  <div v-if="questionTasks.has(m.id)" class="question-actions m-row">
                    <button class="m-btn accent m-sm" title="在群里引用这条提问" @click="composer?.replyTo(m)"><Reply :size="14"/>回复</button>
                    <button class="m-text" title="在任务详情中单独回复" @click="showTask(questionTasks.get(m.id)!)">查看任务</button>
                  </div>
                  <div class="tools m-row">
                    <button v-if="canExtract(m)" class="m-icon" title="提炼候选记忆" aria-label="提炼候选记忆" @click="selectExtraction(m)"><Brain :size="15"/></button>
                    <button v-if="canForward(m)" class="m-icon" title="转发摘要" aria-label="转发摘要" @click="forwarding=m"><Forward :size="15"/></button>
                    <button v-if="m.text" class="m-icon" title="复制正文" aria-label="复制正文" @click="copy(m)"><Copy :size="14"/></button>
                    <button v-if="(!m.status || m.status==='sent') && !questionTasks.has(m.id)" class="m-icon" title="回复" aria-label="回复" @click="composer?.replyTo(m)"><Reply :size="15"/></button>
                  </div>
                </div>
                <span class="status m-row" v-if="m.status && m.status!=='sent' && m.status!=='generating'">
                  <LoaderCircle v-if="m.status==='sending'" class="m-spinner" :size="12"/>
                  {{ deliveryStatus(m) }}
                  <button v-if="outboxItem(m)" class="m-text" @click="inbox('outbox')">待发箱</button>
                  <button v-if="(m.status==='failed'||m.status==='checking')&&draft.echoes.includes(m)" class="m-text" @click="drafts.recover(chat.id,m.id)">取回输入框</button>
                </span>
              </div>
            </article>
          </template>
          <McpRequests v-if="mcpRequests.length" :requests="mcpRequests"/>
        </div>
        <button class="latest m-row" v-if="!pinned" @click="bottom">
          <ArrowDown :size="15"/>{{ activeMcp.length ? '安装申请 '+activeMcp.length : chat.unread ? chat.unread + ' 条未读' : '回到最新' }}
        </button>
      </div>
      <Composer ref="composer" :chat="chat" :messages="messages" :question-tasks="questionTasks"
                :incoming-question="incomingQuestion?.id" :closed="closed" :runnable="runnable" @sent="bottom"/>
      <div v-if="dragging" class="drop" @dragleave.prevent="dragging=false"><FileText :size="29"/>松开以添加附件</div>
    </div>
    <button v-if="panel" class="shade" aria-label="收起侧栏" @click="panel=undefined"></button>
    <aside v-if="panel" ref="sidebar" class="right m-col" :class="{wide:panel==='tasks'}">
      <header class="panel-head m-row">
        <h3 class="m-grow">{{ panelTitle }}</h3>
        <button class="m-icon" aria-label="收起侧栏" @click="panel=undefined"><X :size="18"/></button>
      </header>
      <PrivateTasks v-if="panel==='tasks' && personal" :chat="chat"/>
      <Tasks v-else-if="panel==='tasks' && isProject(chat)" ref="tasks" :chat="chat" :history="messages" :project="project" @info="panel='info'"/>
      <RoomInfo v-else :chat="chat" :closed="closed" :history="messages" :install-scope="installScope"/>
    </aside>
    <ForwardSheet v-if="forwarding" :source="forwarding" :source-revision="chat.revision" :targets="targets" @close="forwarding=undefined"/>
    <AgentEditor v-if="editing && personal && editing===chat.agentIds[0]" :key="editing" :agent-id="editing" @close="editing=''"/>
    <Sheet v-if="extraction" title="提炼候选记忆" :busy="submitting" @close="extraction=undefined">
      <div class="m-form">
        <p class="m-wrap">将以下消息交给{{ memoryModel }}分析，范围为{{ isProject(chat)?'「'+title+'」的群记忆':'个人记忆' }}。候选内容需在设置中确认后才会生效。</p>
        <div class="source m-scroll m-wrap">{{ extraction.text }}</div>
        <p v-if="extractError" role="alert" class="m-error">{{ extractError }}</p>
        <p v-else-if="extracting" role="status" class="m-muted">{{ submitting?'正在提交…':'模型正在核对原文。关闭后仍会继续，可到设置的长期记忆中查看结果。' }}</p>
        <div class="m-end">
          <button class="m-btn" :disabled="submitting" @click="extraction=undefined">{{ extracting?'关闭窗口':'取消' }}</button>
          <button v-if="!extracting" class="m-primary" :disabled="!canExtract(extraction)" @click="extract">确认提炼</button>
        </div>
      </div>
    </Sheet>
  </section>
</template>
<style scoped>
.window { align-items: stretch; gap: 0; position: relative; overflow: hidden; }
.main { position: relative; }
.header, .panel-head { min-height: 71px; padding: 10px 19px; flex-shrink: 0; border-bottom: 1px solid var(--line); background: white; }
.header h2 { font-size: 17px; line-height: 1.5; }
.heading { width: 0; container-type:inline-size; }
.line { color: var(--muted); font-size: 12px; gap: 8px; line-height: 18px; margin-top: 3px; white-space: nowrap; }
.line i { flex: none; display:block; width: 3px; height: 3px; border-radius: 50%; background: #b1bfc3; }
.line .alert { color: #956220; }
.delivery { gap:6px; color:var(--accent-hover); }
.delivery strong { flex:none; font-weight:600; text-decoration:underline; text-underline-offset:3px; }
.delivery:hover { color:var(--accent); }
@container (max-width:260px) { .delivery .m-clip { display:none; } }
@container (max-width:180px) { .line:has(.delivery) { flex-wrap:wrap; row-gap:1px; } }
.model-tag { font-size: 11px; color: var(--accent); padding: 1px 6px; background: var(--tint); border-radius: 5px; }
.back { display:none; }
.parent { white-space:nowrap; }
.actions { gap: 3px; }
.labeled { width:auto; min-width: 52px; padding: 0 9px; font-size: 13px; }
.edit-agent { color: var(--accent); white-space: nowrap; }
.find { padding: 6px 15px; color: var(--muted); font-size: 13px; border-bottom: 1px solid var(--line); gap:4px; }
.find input { background:transparent; padding: 3px 6px; color: var(--ink); border:none; outline: none; }
.find .m-icon { width:27px; height:27px; }
.before { font-size:12px; white-space:nowrap; }
.older { justify-content:center; min-height:30px; }
.feed-wrap { position: relative; background: #f5f8f8; }
.feed { height: 100%; padding: 10px clamp(14px,2.1vw,32px) 23px; scroll-padding-block: 15px; }
.feed:focus { outline: none; }
.empty { height: 100%; justify-content: center; gap: 10px; }
.empty p { max-width: 420px; overflow-wrap:anywhere; }
.date { text-align: center; margin: 9px auto 22px; color: #819198; font-size: 12px; }
.post { display: flex; gap: 11px; align-items: flex-start; position: relative; margin-bottom: var(--chat-post-gap); }
.post:last-child { margin-bottom: 3px; }
.post.mine { flex-direction:row-reverse; }
.message { align-items: flex-start; min-width:0; max-width: min(78%,calc(100% - 89px),760px); }
.message:has(.tools button:nth-child(3)) { max-width:min(78%,calc(100% - 128px),760px); }
.message:has(.tools button:nth-child(4)) { max-width:min(78%,calc(100% - 154px),760px); }
.source { border-radius:10px; padding:12px; background:var(--soft); max-height:35dvh; }
.mine .message { align-items: flex-end; }
.by { width: 100%; flex-wrap: nowrap; line-height: 17px; gap: 7px; margin-bottom: 6px; font-size: 12px; color: #526971; }
.by .m-tag { max-width: 44%; font-size: 10px; padding:1px 5px; }
.by time { font-size: 11px; color: #7a898e; font-variant-numeric: tabular-nums; white-space: nowrap; }
.by time.visually-hidden { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
.mine .by { flex-direction:row-reverse; }
.bubble { border: 1px solid #e7ecec; border-radius: 4px 14px 14px; position:relative; max-width: 100%; padding: 10px 14px;
  font-size: var(--chat-font-size); line-height: 1.67; background:#fff; box-shadow: 0 1px 3px #1f333505; transition:box-shadow .4s; }
.mine .bubble { background:#d6f1e8; border-color:#cdebe1; color:#153933; border-radius:14px 4px 14px 14px; }
.assigned { color:var(--accent-hover); font-size:12px; margin-bottom:4px; font-weight:600; }
.question-actions { margin-top:8px; flex-wrap:wrap; }
.highlight .bubble { box-shadow:0 0 0 3px #efc36e; }
.quote { display:block; width:100%; max-width:330px; text-align:left; margin-bottom:7px; padding:3px 7px; color:#55706a; border-left:3px solid #8ab9ae; background:#327d6c0a; font-size:13px; }
.quote:hover { color:var(--accent); }
.file { color:var(--accent-hover); text-align:left; background:#ffffffd9; padding:10px; border-radius:8px; min-width:min(100%,210px); max-width:min(100%,300px); border:1px solid var(--line); }
.file strong { font-size:13px; }
.file .m-muted { font-size:11px; }
.file:hover { background:#f3fcfa; }
:is(p,.model-message) + .file { margin-top:8px; }
.tools { position:absolute; gap:1px; bottom:0; left:100%; padding-left:3px; opacity:0; }
.mine .tools { left:auto; right:100%; padding:0 3px 0 0; }
.post:hover .tools, .tools:focus-within { opacity:1; }
.tools .m-icon { width:25px; height:27px; }
.status { color:#976323; font-size:12px; margin-top:5px; max-width:100%; flex-wrap:wrap; overflow-wrap:anywhere; }
.private-answer,.manager-answer { flex:none; background:var(--tint); padding:5px 16px; }
.private-answer.reconnecting,.manager-answer.reconnecting { background:#fff7df; }
.latest { position:absolute; bottom:12px; right:16px; font-size:12px; background:white; box-shadow: var(--shadow); border:1px solid var(--line); padding:7px 12px; border-radius:20px; color:var(--accent-hover); }
.drop { position:absolute; inset:8px; border-radius:12px; display:grid; justify-items:center; align-content:center; gap:10px; color:var(--accent); background:#e8fcf5e8; border:2px dashed var(--accent); z-index:8; }
.drop svg { pointer-events:none; }
.right { width:clamp(218px,18vw,280px); flex:none; border-left:1px solid var(--line); background:white; z-index:9; }
.right.wide { width:clamp(292px,23vw,365px); }
.panel-head { padding-inline:16px 11px; }
.panel-head h3 { font-size:15px; }
.shade { display:none; }
@media (max-width:1110px) {
  .right,.right.wide { position:absolute; inset:0 0 0 auto; width:min(360px,92%); box-shadow:var(--shadow); }
  .shade { display:block; z-index:8; position:absolute; inset:0; background:#12393621; }
}
@media (max-width:760px) {
  .back { display:inline-flex; width:26px; }
  .header { padding:8px 11px; gap:5px; min-height:60px; }
  .line { gap:4px; font-size:11px; }
  .header h2 { font-size:15px; }
  .actions { gap:0; }
  .labeled { padding:0 6px; min-width:36px; }
  .labeled svg { display:none; }
  .parent { gap:2px; }
  .parent svg { display:none; }
  .post { gap:8px; }
  .message { max-width:calc(100% - 95px); }
  .bubble { padding:9px 11px; }
}
@media (max-width:480px), (min-width:761px) and (max-width:880px) {
  .edit-agent span, .chat-settings span { display:none; }
  .edit-agent svg, .chat-settings svg { display:inline; }
  .edit-agent, .chat-settings { min-width: 34px; padding:0 6px; }
}
@media (hover:none) { .tools { opacity:1; } }
</style>
