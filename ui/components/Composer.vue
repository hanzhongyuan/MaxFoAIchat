<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { AtSign, ChevronDown, FileSearch, FileText, LoaderCircle, Paperclip, Reply, Send, Smile, X } from 'lucide-vue-next'
import type { Conversation, Message } from '../../src/shared/api.ts'
import { customizationOf } from '../../src/shared/customization.ts'
import { useDesk } from '../desk.ts'
import { queueNotice } from '../drafts.ts'
import { HostError } from '../host.ts'
import { activeModel } from '../model-label.ts'
import { fileSize, isProject, nameFor, titleFor } from '../view.ts'
import { localFileLine, localFileTypes, LocalSelectionError, outsideWorkspace, pickedFiles, relativeLocalFile } from './local-file-selection.ts'

const props = defineProps<{ chat:Conversation, messages: Message[], questionTasks?:ReadonlyMap<string,string>,
  incomingQuestion?:string, closed:boolean, runnable:boolean }>()
const emit = defineEmits<{ sent:[] }>()
const { drafts, command, state, me, notify } = useDesk()
const modEnter = computed(() => customizationOf(state.value.settings).sendShortcut==='mod-enter')
const draft = drafts.get(props.chat)
const editor = ref<HTMLTextAreaElement>()
const picker = ref<HTMLInputElement>()
const loading = ref(false)
const menu = ref<'agent'|'emoji'>()
const compose = ref<HTMLElement>()
const agents = computed(() => state.value.agents.filter(a => !a.manager && a.id!==props.chat.managerId && props.chat.agentIds.includes(a.id) &&
  (a.ownerId === me || state.value.collaborations.some(g => g.conversationId===props.chat.id && g.agentId===a.id && g.status==='active'))))
const agent = computed(() => agents.value.find(a => a.id === draft.agentId))
const partner = computed(() => agent.value && agent.value.ownerId !== me ? state.value.collaborations
  .find(g => g.conversationId===props.chat.id && g.agentId===agent.value?.id && g.status==='active') : undefined)
const relay = computed(() => partner.value && partner.value.payerId !== partner.value.ownerId ? partner.value : undefined)
const payer = computed(() => relay.value?.payerId === me ? '我' :
  state.value.friends.find(f => f.accountId === relay.value?.payerId)?.username ?? relay.value?.payerId)
// A refreshed roster can replace every object without changing the terms.
// Bind this one-off consent to the actual audience, terms and unedited draft.
const relayScope = computed(() => {
  const g = relay.value
  return g && JSON.stringify([props.chat.id,props.chat.revision,g.id,g.taskId,g.agentId,g.ownerId,g.payerId,
    g.materialVersion,g.modelId,g.expiresAt,state.value.online])
})
const disclose = ref(false)
watch([relayScope, () => draft.text, () => draft.replyTo, () => draft.file], () => {
  disclose.value = false
}, { flush:'sync' })
const voice = computed(() => props.chat.asAgentId || (props.chat.kind === 'agent' ? agents.value.at(0)?.id : undefined))
const reply = computed(() => props.messages.find(m => m.id === draft.replyTo))
const automatic = ref(false)
const composing = ref(false)
function releaseAutomatic() {
  if (!automatic.value) return
  automatic.value = false
  draft.replyTo = draft.questionTaskId = undefined
}
// React to the one arrival only. Clearing text or cancelling the quote cannot
// select it again, and a message already being typed keeps its original target.
watch(() => props.incomingQuestion, id => {
  if (draft.text || editor.value?.value || composing.value || draft.sending || draft.awaiting) return
  releaseAutomatic()
  const taskId = id && props.questionTasks?.get(id)
  if (!id || !taskId || props.chat.draft || draft.replyTo || draft.questionTaskId || draft.agentId ||
      draft.file || draft.echoes.length || menu.value || loading.value || pickingLocal.value || picked.value) return
  draft.replyTo = id
  draft.questionTaskId = taskId
  automatic.value = true
})
watch(() => draft.questionTaskId, id => { if (!id) automatic.value = false }, {flush:'sync'})
onBeforeUnmount(() => { if (!draft.text && !draft.sending && !draft.awaiting) releaseAutomatic() })
const questionIssue = computed(() => {
  if (!draft.questionTaskId) return ''
  if (!reply.value || props.questionTasks?.get(reply.value.id)!==draft.questionTaskId ||
      automatic.value && props.incomingQuestion!==draft.replyTo) return '提问或权限已变化，请取消引用后重新核对任务。'
  if (!state.value.online) return '联网后才能回复任务提问。'
  if (draft.file) return '回复任务提问仅支持文字，请先移除附件。'
  if (draft.text.length>8000) return '请将任务回复缩短到 8000 字以内。'
  return ''
})
const projectMember = computed(() => (!draft.questionTaskId || automatic.value) && isProject(props.chat) && !props.closed && !props.chat.asAgentId &&
  !props.chat.viewerMembershipStale && props.chat.memberIds.includes(me))
const canAssign = computed(() => projectMember.value && props.chat.ownerId === me && props.runnable && agents.value.length > 0)
const canAskManager = computed(() => {
  const { managerId, agentIds, ownerId } = props.chat
  return projectMember.value && !!managerId && agentIds.includes(managerId) &&
    state.value.agents.some(a => a.id===managerId && a.manager && a.ownerId===ownerId && !a.shared)
})
// Only the leading addressee is editable here. Keep quoted mentions and the rest of the message intact.
const managerPrefix = /^(?:\s*[@＠](?:AI[ \t]*)?管理员(?=$|[\s，。！？、；：,:;!?]|请|帮我|能否|在吗))+[ \t]?/iu
const askingManager = computed(() => canAskManager.value && managerPrefix.test(draft.text))
// Also clear a prior explicit assignment on a pasted address or a restored draft.
watch(askingManager, active => {
  if (active && draft.agentId) {
    draft.agentId = undefined
    draft.mention = ''
  }
}, { immediate:true, flush:'sync' })
const readOnly = computed(() => props.chat.kind === 'ai' && props.chat.ownerId !== me || props.chat.kind==='agent' && !voice.value)
const desktop = window.maxfoDesktop
const pickingLocal = ref(false)
const picked = ref(pickedFiles.get(draft))
const localModel = computed(() => {
  const id = state.value.agentProfiles?.[props.chat.agentIds[0]]?.profileId
  return id ? state.value.modelCatalog?.profiles.find(p => p.id===id) : activeModel(state.value.settings?.model,'chat')
})
const fileHint = '本机只读，不上传附件。调用时文件正文可能发给你选定的模型并产生用量。'
const localScope = computed(() => {
  const { session,online,activeId,settings,devices } = state.value
  const { chat } = props
  if (typeof desktop?.chooseFile !== 'function' || !online || session?.accountId!==me || session.locked ||
      devices?.some(d=>d.id===session.deviceId && (d.revoked || d.trusted===false)) || !settings?.workspace ||
      activeId!==chat.id || chat.kind!=='ai' || chat.ownerId!==me || chat.asAgentId || chat.viewerMembershipStale ||
      chat.archived || props.closed || !props.runnable || chat.memberIds.length!==1 || chat.memberIds[0]!==me ||
      chat.agentIds.length!==1 || chat.managerId || draft.replyTo || draft.file || draft.agentId || draft.questionTaskId) return
  const ownerAgent=state.value.agents.find(a=>a.id===chat.agentIds[0])
  if (!ownerAgent || ownerAgent.ownerId!==me || ownerAgent.manager || ownerAgent.shared ||
      state.value.collaborations?.some(g=>g.conversationId===chat.id && g.status==='active')) return
  const model = localModel.value
  return JSON.stringify([me,session.deviceId,chat.id,chat.revision,ownerAgent.id,settings.workspace,
    model && ('id' in model ? model.id : model.profileId),model?.provider,model?.model,model?.connectionId ?? model?.endpoint])
})
const localLine = computed(() => localFileLine.exec(draft.text))
const staleFile = computed(() => !!picked.value && picked.value.scope!==localScope.value)
let choice = 0
watch([localScope,() => draft.text,loading,() => draft.sending,() => draft.awaiting], () => {
  choice++
  if (picked.value && localLine.value?.[1]!==picked.value.path) {
    pickedFiles.delete(draft)
    picked.value = undefined
  }
}, {flush:'sync',immediate:true})
onBeforeUnmount(() => { choice++ })
const canSend = computed(() => !readOnly.value && !draft.sending && !loading.value && !pickingLocal.value && !staleFile.value && !questionIssue.value &&
  (draft.text.trim() || draft.file) && (!draft.agentId || canAssign.value && agent.value && draft.text.trim()) &&
  (!draft.replyTo || reply.value) && (!draft.file || !partner.value) &&
  (!partner.value || state.value.online && partner.value.expiresAt>Date.now()) &&
  (!relay.value || disclose.value && !draft.replyTo))
// Capture the user's delivery choice when they press Send, before a draft save or
// reconnect can change the host snapshot. Private answers never become live requests.
const delivery = computed(() => {
  const { online, canAskOffline, autoSyncMessages } = state.value
  const { chat } = props
  if (draft.questionTaskId || partner.value || picked.value) return
  if (!online && canAskOffline && chat.kind==='ai' && chat.ownerId===me && chat.memberIds.length===1 &&
      chat.memberIds[0]===me && !draft.file) return 'privateOnly'
  if (autoSyncMessages && !chat.asAgentId && !/^请?读取本地文件「/u.test(draft.text) &&
      (!draft.agentId || agent.value?.ownerId===me)) return 'syncOnConnect'
  if (!online) return 'queueOnly'
})
const queueOnly = computed(() => delivery.value==='queueOnly')
const autoOffline = computed(() => !state.value.online && delivery.value==='syncOnConnect')
const emojis = ['😀','😊','😄','👏','👍','🤝','🙏','💡','❤️','🎉','👀','☕','🌟','✅','📌','🚀']
const placeholder = computed(() =>
  queueOnly.value ? '输入消息，保存到待发箱'
  : autoOffline.value ? '输入消息，重连后自动发送'
  : draft.questionTaskId ? '在群里回答这条提问'
  : agent.value ? '给 ' + agent.value.name + ' 说明工作要求'
  : canAskManager.value ? '输入消息，键入 @ 可询问管理员'
  : props.chat.kind==='ai' ? '给 ' + titleFor(state.value,props.chat) + ' 发消息'
  : '输入消息')
watch(() => draft.text, () => drafts.schedule(props.chat.id))
// A receipt for an earlier submission never clears a newly edited draft.
watch([() => draft.text, () => draft.replyTo, () => draft.questionTaskId, () => draft.agentId, () => draft.file], () => {
  draft.awaiting = undefined
}, { flush: 'sync' })

function focus() { editor.value?.focus() }
function replyTo(message?: Message) {
  if (draft.sending) return
  automatic.value = false
  draft.replyTo = message?.id
  draft.questionTaskId = message && props.questionTasks?.get(message.id)
  if (draft.questionTaskId) selectTarget()
  else focus()
}
function selectTarget(id?: string) {
  draft.mention = ''
  draft.typedAt = false
  draft.agentId = id
  menu.value = undefined
  focus()
}
function assign(id?: string) {
  if (id && (!canAssign.value || !agents.value.some(a => a.id===id))) return
  releaseAutomatic()
  if (askingManager.value) draft.text = draft.text.replace(managerPrefix, '')
  if (id && /^[@＠]$/.test(draft.text.trim())) draft.text = ''
  selectTarget(id)
}
function askManager() {
  if (!canAskManager.value || draft.sending) return
  releaseAutomatic()
  const body = draft.mention && draft.text.startsWith(draft.mention) ? draft.text.slice(draft.mention.length) : draft.text
  const text = '@管理员 ' + (/^[@＠]$/.test(body.trim()) ? '' : body.replace(managerPrefix, ''))
  if (editor.value && text.length > editor.value.maxLength) {
    notify('加入管理员前缀后消息过长，请缩短正文', 'error')
    return
  }
  selectTarget()
  draft.text = text
  void nextTick(() => editor.value?.setSelectionRange(text.length, text.length))
}
function checkMention(value:string, replaced=false) {
  if (draft.mention && (replaced || !value.startsWith(draft.mention))) {
    draft.agentId = undefined
    draft.mention = ''
  }
  if (replaced || !/^[@＠]/.test(value)) draft.typedAt = false
}
const replacementInput=/^(insertFromPaste|insertFromDrop|insertReplacementText)/
let pendingPaste:{ event:Event, type:string, start:number } | undefined
watch(editor, (el, _, onCleanup) => {
  if (!el) return
  const remember = (event:Event) => {
    pendingPaste=undefined
    const type=event.type==='paste' ? 'insertFromPaste' : event instanceof InputEvent ? event.inputType : ''
    if (!replacementInput.test(type)) return
    const saved={ event, type, start:el.selectionStart }
    pendingPaste=saved
    setTimeout(() => { if (pendingPaste===saved) pendingPaste=undefined }, 0)
  }
  el.addEventListener('paste', remember)
  el.addEventListener('beforeinput', remember)
  onCleanup(() => {
    el.removeEventListener('paste', remember)
    el.removeEventListener('beforeinput', remember)
    pendingPaste=undefined
  })
})
function detectMention(event:Event) {
  const e=event.target as HTMLTextAreaElement
  const value=e.value
  if (!composing.value && /^\s*[@＠]/u.test(value)) releaseAutomatic()
  const saved=pendingPaste
  pendingPaste=undefined
  const pasted=event instanceof InputEvent && replacementInput.test(event.inputType)
  const start=pasted && saved && saved.event.target===e && !saved.event.defaultPrevented && saved.type===event.inputType
    ? saved.start : pasted && event.data!=null ? e.selectionStart-event.data.length : -1
  const replaced=pasted && (!draft.mention || start < draft.mention.length)
  checkMention(value, replaced)
  if(!(event instanceof InputEvent) || event.isComposing || event.inputType !== 'insertText') return
  if((canAssign.value || canAskManager.value) && /^[@＠]$/.test(value)) {
    draft.typedAt=canAssign.value && !draft.agentId
    menu.value='agent'
    return
  }
  if(menu.value==='agent') menu.value=undefined
  if(!canAssign.value || !draft.typedAt || draft.agentId || !/\s$/u.test(value) ||
      (event.data!=null && !/^\s+$/u.test(event.data)) || canAskManager.value && managerPrefix.test(value)) return
  const matching=agents.value.filter(a=>['@','＠'].some(sign=>value.trimEnd()===sign+nameFor(state.value,a.id)))
  if(matching.length!==1) return
  draft.agentId=matching[0].id
  draft.mention=value
  draft.typedAt=false
}
function emoji(char: string) {
  const e = editor.value
  if (!e) return
  const pos = e.selectionStart
  const text = draft.text.slice(0,pos) + char + draft.text.slice(e.selectionEnd)
  menu.value = undefined
  if (text.length > e.maxLength) {
    notify('插入表情后消息过长，请缩短正文后再试', 'error')
    focus()
    return
  }
  draft.text = text
  checkMention(text)
  void nextTick(() => { e.focus(); e.setSelectionRange(pos + char.length, pos + char.length) })
}
async function chooseLocal() {
  const scope = localScope.value
  const workspace = state.value.settings?.workspace
  if (!desktop || !scope || !workspace || loading.value || pickingLocal.value || draft.sending || draft.awaiting) return
  if (!localModel.value || localModel.value.provider==='demo') {
    notify('本地文件处理需要可用的对话模型，请先为智能体选择模型，或在设置中配置日常对话。','error')
    return
  }
  const current = ++choice
  pickingLocal.value = true
  menu.value = undefined
  try {
    const selected = await desktop.chooseFile()
    if (!selected || current!==choice || localScope.value!==scope) return
    const path = relativeLocalFile(workspace,selected)
    const body = draft.text.slice(localLine.value?.[0].length ?? 0)
    if (body.includes('读取本地文件')) {
      notify('草稿中已有其他本地文件说明，请先核对。一次只能选择一个文件。','error')
      return
    }
    const text = '读取本地文件「' + path + '」\n' + body
    if (!editor.value || text.length>editor.value.maxLength) {
      notify('加入文件路径后消息过长，请缩短正文后重选。','error')
      return
    }
    draft.text = text
    picked.value = {scope,path}
    pickedFiles.set(draft,picked.value)
    await nextTick()
    focus()
    editor.value?.setSelectionRange(text.length,text.length)
  } catch (error) {
    if (current===choice) notify(error instanceof LocalSelectionError ? error.message : '未能选择文件。'+outsideWorkspace,'error')
  } finally { pickingLocal.value = false }
}
function paste(event:ClipboardEvent) {
  const files = event.clipboardData?.files
  if (!files?.length) return
  if (files.length > 1) {
    event.preventDefault()
    notify('每次请添加一个附件', 'error')
    return
  }
  choose(files[0])
}
function choose(file?: File) {
  if (!file || loading.value || draft.sending || pickingLocal.value) return
  if (picked.value) { notify('请先移除本地文件，再添加附件。','error'); return }
  if (draft.questionTaskId && !automatic.value) { notify('回复任务提问仅支持文字', 'error'); return }
  if (file.size > 12*1024*1024) { notify('单个附件不能超过 12 MiB', 'error'); return }
  if (file.name.length > 180) { notify('文件名过长，请缩短后再添加', 'error'); return }
  releaseAutomatic()
  const reader = new FileReader()
  loading.value = true
  reader.addEventListener('load', () => {
    if (typeof reader.result === 'string') draft.file = { name:file.name,size:file.size,base64:reader.result.slice(reader.result.indexOf(',')+1) }
  })
  reader.addEventListener('error', () => notify('无法读取附件，请检查原文件', 'error'))
  reader.addEventListener('loadend', () => { loading.value = false; if (picker.value) picker.value.value='' })
  reader.readAsDataURL(file)
}
async function send() {
  if (!canSend.value) return
  const policy = delivery.value
  const waiting = autoOffline.value
  const approvedScope = relayScope.value
  menu.value = undefined
  const fast=!!props.chat.viewKey&&props.chat.revision!==undefined
  draft.sending = !fast
  let requestId: string | undefined
  try {
    // Legacy hosts without a membership-bound view still use the original contract.
    if(!fast)await drafts.flush(props.chat.id, true)
    if (staleFile.value) { notify('会话、模型或正式成果目录已变化，请重新选择本地文件。','error'); return }
    if (questionIssue.value) { notify(questionIssue.value,'error'); return }
    const g = relay.value
    if (approvedScope !== relayScope.value ||
        (g && (!disclose.value || g.expiresAt <= Date.now() || !state.value.online || draft.file || draft.replyTo))) {
      disclose.value = false
      notify('请重新核对本次摘录、付款方与协作授权', 'error')
      return
    }
    const attachment = draft.file ? { name:draft.file.name, base64:draft.file.base64 } : undefined
    const input = { conversationId:props.chat.id, text:draft.text, agentId:draft.agentId, replyTo:draft.replyTo, attachment,
      ...(draft.questionTaskId && {questionTaskId:draft.questionTaskId}),
      ...(g && { relayDisclosure:{ grantId:g.id, materialVersion:g.materialVersion, payerId:g.payerId,
        modelId:g.modelId, text:draft.text } }) }
    // Connectivity can change after the host has accepted a message. Keep
    // delivery policy separate from its identity on an explicit retry.
    requestId=draft.op.for(input)
    const submission = { ...input, requestId, ...(policy && {[policy]:true}) }
    if(fast){
      const chat=props.chat
      const voiceId=voice.value
      const actor=voiceId&&state.value.agents.find(a=>a.id===voiceId)
      const selection=picked.value
      drafts.submit(chat,{ ...submission,background:true,viewKey:chat.viewKey,revision:chat.revision },{
        id:requestId,clientId:requestId,conversationId:chat.id,senderId:me,
        senderName:actor?actor.name:state.value.session!.username,agentId:voiceId,assigneeId:draft.agentId,
        mine:!voiceId,text:draft.text,replyTo:draft.replyTo,seq:0,createdAt:Date.now(),
        status:waiting?'syncing':policy==='queueOnly'?'pending':'sending',
        ...(draft.file&&{attachment:{id:requestId,name:draft.file.name,size:draft.file.size}}),
      },notify,()=>{
        if(selection){ pickedFiles.set(draft,selection); picked.value=selection }
      },()=>state.value)
      emit('sent')
      return
    }
    draft.awaiting=requestId
    await command('send', submission)
    if (draft.awaiting===requestId) drafts.sent(props.chat.id)
    const row=state.value.outbox.find(item=>item.conversationId===props.chat.id && item.id===requestId)
    if (row) queueNotice(row,notify)
    emit('sent')
  } catch (error) {
    if (requestId && !(error instanceof HostError)) draft.awaiting = undefined
    drafts.schedule(props.chat.id)
  } finally {
    draft.sending = false
    if (draft.awaiting) drafts.reconcile(state.value)
    void nextTick(focus)
  }
}
function onKey(e: KeyboardEvent) {
  if (e.key!=='Enter' || e.isComposing || e.keyCode===229 || e.shiftKey || e.altKey) return
  if (modEnter.value && !e.ctrlKey && !e.metaKey) return
  e.preventDefault()
  if (!e.repeat) void send()
}
function outside(e: Event) {
  if (!compose.value?.contains(e.target as Node)) menu.value=undefined
}
function toggle(which: 'agent'|'emoji') { menu.value=menu.value===which?undefined:which }
document.addEventListener('pointerdown',outside)
onBeforeUnmount(() => document.removeEventListener('pointerdown',outside))
defineExpose({ focus, replyTo, choose })
</script>
<template>
  <p v-if="readOnly" class="readonly">此会话仅供查看</p>
  <div v-else class="compose" ref="compose" @keydown.esc.prevent.stop="menu=undefined">
    <div class="toolbar m-row">
      <div class="anchor">
        <button class="m-icon" title="表情" aria-label="表情" :class="{marked:menu==='emoji'}" :disabled="draft.sending" @click="toggle('emoji')">
          <Smile :size="20"/>
        </button>
        <div v-if="menu==='emoji'" class="popover emoji">
          <button v-for="item in emojis" :key="item" @click="emoji(item)">{{ item }}</button>
        </div>
      </div>
      <button class="m-icon" :disabled="draft.sending||loading||pickingLocal||!!picked||!!partner||!!draft.questionTaskId&&!automatic" :title="'添加附件，最大 12 MiB'" aria-label="添加附件" @click="picker?.click()">
        <LoaderCircle v-if="loading" :size="19" class="m-spinner"/><Paperclip v-else :size="19"/>
      </button>
      <input ref="picker" type="file" hidden @change="choose(($event.target as HTMLInputElement).files?.[0])">
      <button v-if="localScope" type="button" class="m-text local-file" aria-label="选择本地文件处理"
              :title="'选择本地文件处理。'+localFileTypes+fileHint" :disabled="draft.sending||!!draft.awaiting||loading||pickingLocal" @click="chooseLocal">
        <LoaderCircle v-if="pickingLocal" class="m-spinner" :size="16"/><FileSearch v-else :size="16"/>本地文件处理
      </button>
      <div v-if="canAssign || canAskManager" class="anchor">
        <button class="m-text assign" :class="{selected:agent}" :disabled="draft.sending"
          :aria-expanded="menu==='agent'" :title="canAssign && canAskManager ? '提及管理员或指派智能体' : undefined" @click="toggle('agent')">
          <AtSign :size="17"/><span class="m-clip">{{ canAssign ? (agent ? nameFor(state,agent.id) : '指派') : '提及管理员' }}</span><ChevronDown :size="13"/>
        </button>
        <div class="popover people m-scroll" v-if="menu==='agent'">
          <button v-if="canAssign || askingManager" @click="assign()">只发消息</button>
          <button v-if="canAskManager" aria-label="询问 AI 管理员（不派工）" :class="{selected:askingManager}" @click="askManager">
            <b>AI 管理员</b><span class="m-muted">询问，不派工</span>
          </button>
          <template v-if="canAssign">
            <button v-for="a in agents" :key="a.id" @click="assign(a.id)" :class="{selected:a.id===draft.agentId}">
              <b class="m-clip">{{ nameFor(state,a.id) }}</b><span class="m-clip m-muted">{{ a.role }}</span>
            </button>
          </template>
        </div>
      </div>
      <button v-if="draft.agentId" class="m-icon" aria-label="取消指派" :disabled="draft.sending" @click="assign()"><X :size="15"/></button>
      <span v-if="voice" class="m-muted voice m-clip">以 {{ nameFor(state,voice) }} 的身份发言</span>
      <span v-else-if="draft.agentId" class="m-muted voice m-clip">{{ canAssign && agent ? '发送时同时派工' : '请取消失效的指派' }}</span>
      <span v-else-if="askingManager" class="m-muted voice m-clip">询问管理员，不派工</span>
    </div>
    <div v-if="relay" class="m-tip relay m-scroll">
      <p class="m-wrap">付款方 {{ payer }} · 资料 {{ relay.materialVersion }} · 模型 {{ relay.modelId }}</p>
      <p>付款方批准的设备可读下方全部文字和回信，仅向指定的对话模型代发一次。回信由受托方提交到本群，代发不开放群历史或附件。</p>
      <p v-if="draft.file || draft.replyTo">请先移除附件和引用。</p>
      <label class="m-check">
        <input type="checkbox" v-model="disclose" :disabled="draft.sending || !draft.text.trim() || !!draft.file || !!draft.replyTo || !state.online">
        同意披露本次摘录和回信
      </label>
    </div>
    <p v-else-if="partner" class="m-tip m-wrap">仅发送本次授权的文字。资料 {{ partner.materialVersion }} · 模型 {{ partner.modelId }}。{{ draft.file?'请先移除附件。':'' }}</p>
    <div class="reference m-row" v-if="draft.replyTo">
      <Reply :size="15"/><span class="m-clip m-grow"><strong v-if="automatic">正在回复 </strong>{{ reply ? reply.senderName+' · '+(reply.text || reply.attachment?.name) : '原消息不可用，请取消引用' }}</span>
      <button class="m-icon" aria-label="取消回复" :disabled="draft.sending" @click="replyTo()"><X :size="15"/></button>
    </div>
    <p v-if="draft.questionTaskId" :class="questionIssue?'m-tip':'m-muted'" role="status">{{ questionIssue || '回复和处理结果在群内可见。' }}</p>
    <div v-if="localLine && (localScope || picked)" class="reference local-info m-row" role="status">
      <span class="m-grow">{{ staleFile ? '处理条件已变化，请重新选择文件或移除首行。' : fileHint }}</span>
      <button type="button" class="m-icon" aria-label="移除本地文件" :disabled="draft.sending || pickingLocal"
              @click="draft.text=draft.text.slice(localLine[0].length); focus()"><X :size="15"/></button>
    </div>
    <div v-if="draft.file" class="reference m-row">
      <FileText :size="16"/><span class="m-clip">{{ draft.file.name }}</span>
      <span class="m-muted m-grow">{{ fileSize(draft.file.size) }} {{ state.online?'':autoOffline?' · 重连后自动上传':' · 重连后选中才上传' }}</span>
      <button class="m-icon" aria-label="移除附件" :disabled="draft.sending" @click="draft.file=undefined"><X :size="15"/></button>
    </div>
    <textarea ref="editor" v-model="draft.text" :disabled="draft.sending" :placeholder="placeholder" aria-label="输入消息"
      @compositionstart="composing=true" @compositionend="composing=false"
      :maxlength="draft.questionTaskId?8000:100000" @input="detectMention" @keydown="onKey" @focus="menu=undefined" @paste="paste"></textarea>
    <div class="send-row m-row">
      <span v-if="draft.sending" class="m-muted">{{ queueOnly||autoOffline?'正在保存…':'正在发送…' }}</span>
      <span v-else-if="draft.awaiting" class="m-muted" role="status">尚未收到回执，请先核对发送结果</span>
      <span v-else-if="autoOffline" class="m-muted" role="status">重连后自动发送</span>
      <span class="hint" v-else-if="modEnter">Ctrl + Enter 或 ⌘ + Enter 发送 <i></i> Enter 换行</span>
      <span class="hint" v-else>Enter 发送 <i></i> Shift + Enter 换行</span>
      <button class="m-primary" :aria-keyshortcuts="modEnter ? 'Control+Enter Meta+Enter' : 'Enter'" :disabled="!canSend" @click="send">
        {{ queueOnly?'存入待发箱':agent?'发送并派工':'发送' }}
        <LoaderCircle v-if="draft.sending" class="m-spinner" :size="15"/><Send v-else :size="15"/>
      </button>
    </div>
  </div>
</template>
<style scoped>
.compose { flex: none; padding: 7px 17px 14px; border-top: 1px solid var(--line); background: white; }
.compose:focus-within { border-top-color: #b5dbd5; }
.toolbar { gap: 3px; margin-left: -5px; }
.local-file {color:#48635f; gap:5px; font-size:13px; padding-inline:7px}
.local-info {font-size:12px}
.relay { display: grid; gap: 5px; max-height: 24vh; overflow-y: auto; }
.relay .m-check { font-weight: 500; }
.anchor { position: relative; }
.assign { color: #55676d; padding: 6px 9px; max-width: 144px; }
.selected { color: var(--accent); background: var(--tint); }
.voice { margin-left: auto; font-size: 12px; }
.popover { position: absolute; bottom: calc(100% + 8px); z-index: 7; box-shadow: var(--shadow); background: white; padding: 7px; border-radius: 12px; border: 1px solid var(--line); }
.popover button { border-radius: 7px; }
.popover button:hover { background: var(--soft); }
.emoji { display: grid; grid-template-columns: repeat(4,39px); }
.emoji button { font-size: 20px; padding: 4px; }
.people { min-width: 188px; width: min(245px,50vw); max-height: 230px; }
.people button { display: flex; gap: 8px; padding: 9px; width: 100%; font-size: 13px; align-items: center; }
.people b { flex-shrink: 0; max-width: 58%; }
.reference { margin-top: 5px; padding: 4px 6px 4px 10px; background: var(--soft); color: #48635f; font-size: 13px; border-radius: 6px; }
.reference .m-icon { width: 24px; height: 24px; }
textarea { display: block; width: 100%; height: clamp(60px, 10vh, 130px); margin-block: 6px; padding: 0; border: none; outline: none; resize: none; font-size: min(22px,calc(var(--chat-font-size,14px) + 1px)); line-height: 1.65; background: white; }
textarea:disabled { color:var(--muted); }
.send-row { justify-content: flex-end; gap: 14px; margin-top: 4px; }
.hint { display: flex; align-items: center; gap: 9px; color: #809096; font-size: 12px; }
.hint i { height: 3px; width: 3px; border-radius: 50%; background: #adbcbe; }
.send-row .m-primary { padding: 8px 18px; min-height: 34px; gap: 8px; }
.readonly { color: var(--muted); padding: 20px; text-align: center; }
@media (max-width: 760px), (max-height: 590px) {
  .compose { padding: 5px 12px 9px; }
  textarea { height: 49px; }
  .hint { display:none; }
}
</style>
