<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { AtSign, ChevronDown, FileText, LoaderCircle, Paperclip, Reply, Send, Smile, X } from 'lucide-vue-next'
import type { Conversation, Message } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { HostError } from '../host.ts'
import { fileSize, isProject, nameFor, titleFor } from '../view.ts'

const props = defineProps<{ chat:Conversation, messages: Message[], closed:boolean, runnable:boolean }>()
const emit = defineEmits<{ sent:[] }>()
const { drafts, command, state, me, notify } = useDesk()
const draft = drafts.get(props.chat)
const editor = ref<HTMLTextAreaElement>()
const picker = ref<HTMLInputElement>()
const loading = ref(false)
const menu = ref<'agent'|'emoji'>()
const compose = ref<HTMLElement>()
const agents = computed(() => state.value.agents.filter(a => !a.manager && props.chat.agentIds.includes(a.id) &&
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
const canAssign = computed(() => isProject(props.chat) && props.chat.ownerId === me && !props.closed && props.runnable)
const readOnly = computed(() => props.chat.kind === 'ai' && props.chat.ownerId !== me || props.chat.kind==='agent' && !voice.value)
const canSend = computed(() => !readOnly.value && !draft.sending && !loading.value &&
  (draft.text.trim() || draft.file) && (!draft.agentId || canAssign.value && agent.value && draft.text.trim()) &&
  (!draft.replyTo || reply.value) && (!draft.file || !partner.value) &&
  (!partner.value || state.value.online && partner.value.expiresAt>Date.now()) &&
  (!relay.value || disclose.value && !draft.replyTo))
const queueOnly = computed(() => !state.value.online && (state.value.canAskOffline !== true || props.chat.kind!=='ai' ||
  props.chat.ownerId!==me || props.chat.memberIds.length!==1 || props.chat.memberIds[0]!==me || !!draft.file))
const emojis = ['😀','😊','😄','👏','👍','🤝','🙏','💡','❤️','🎉','👀','☕','🌟','✅','📌','🚀']
const placeholder = computed(() =>
  queueOnly.value ? '输入消息，保存到待发箱'
  : agent.value ? '给 ' + agent.value.name + ' 说明工作要求'
  : props.chat.kind==='ai' ? '给 ' + titleFor(state.value,props.chat) + ' 发消息'
  : '输入消息')
watch(() => draft.text, () => drafts.schedule(props.chat.id))
// A receipt for an earlier submission never clears a newly edited draft.
watch([() => draft.text, () => draft.replyTo, () => draft.agentId, () => draft.file], () => {
  draft.awaiting = undefined
}, { flush: 'sync' })

function focus() { editor.value?.focus() }
function replyTo(message: Message) { draft.replyTo = message.id; focus() }
function assign(id?: string) {
  if (id && /^[@＠]$/.test(draft.text.trim())) draft.text = ''
  draft.mention = ''
  draft.typedAt = false
  draft.agentId = id
  menu.value = undefined
  focus()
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
  const saved=pendingPaste
  pendingPaste=undefined
  const pasted=event instanceof InputEvent && replacementInput.test(event.inputType)
  const start=pasted && saved && saved.event.target===e && !saved.event.defaultPrevented && saved.type===event.inputType
    ? saved.start : pasted && event.data!=null ? e.selectionStart-event.data.length : -1
  const replaced=pasted && (!draft.mention || start < draft.mention.length)
  checkMention(value, replaced)
  if(!canAssign.value || !(event instanceof InputEvent) || event.isComposing || event.inputType !== 'insertText') return
  if(/^[@＠]$/.test(value)) { draft.typedAt=!draft.agentId; menu.value='agent'; return }
  if(menu.value==='agent') menu.value=undefined
  if(!draft.typedAt || draft.agentId || !/\s$/u.test(value) || (event.data!=null && !/^\s+$/u.test(event.data))) return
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
  draft.text = draft.text.slice(0,pos) + char + draft.text.slice(e.selectionEnd)
  checkMention(draft.text)
  menu.value = undefined
  void nextTick(() => { e.focus(); e.setSelectionRange(pos + char.length, pos + char.length) })
}
function choose(file?: File) {
  if (!file || loading.value || draft.sending) return
  if (file.size > 12*1024*1024) { notify('单个附件不能超过 12 MiB', 'error'); return }
  if (file.name.length > 180) { notify('文件名过长，请缩短后再添加', 'error'); return }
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
  const onlyQueue = queueOnly.value
  const approvedScope = relayScope.value
  menu.value = undefined
  draft.sending = true
  let requestId: string | undefined
  try {
    // Wait for earlier draft writes, so no late autosave can reinstate a sent message.
    await drafts.flush(props.chat.id, true)
    const g = relay.value
    if (approvedScope !== relayScope.value ||
        (g && (!disclose.value || g.expiresAt <= Date.now() || !state.value.online || draft.file || draft.replyTo))) {
      disclose.value = false
      notify('请重新核对本次摘录、付款方与协作授权', 'error')
      return
    }
    const attachment = draft.file ? { name:draft.file.name, base64:draft.file.base64 } : undefined
    const input = { conversationId:props.chat.id, text:draft.text, agentId:draft.agentId, replyTo:draft.replyTo, attachment,
      ...(g && { relayDisclosure:{ grantId:g.id, materialVersion:g.materialVersion, payerId:g.payerId,
        modelId:g.modelId, text:draft.text } }) }
    // Connectivity can change after the host has accepted a message. Keep
    // delivery policy separate from its identity on an explicit retry.
    requestId=draft.op.for(input)
    draft.awaiting=requestId
    await command('send', { ...input, requestId, ...(onlyQueue ? {queueOnly:true} : {}) })
    if (draft.awaiting===requestId) drafts.sent(props.chat.id)
    const row=state.value.outbox.find(item=>item.conversationId===props.chat.id && item.id===requestId)
    if (row?.status==='checking') notify('正在核对发送结果，请勿重复发送')
    else if (row) notify('已放入待发箱，请在重连后手动发送')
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
  if (e.key==='Enter' && !e.isComposing && e.keyCode!==229 && !e.shiftKey) {
    e.preventDefault()
    if (!e.repeat) void send()
  }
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
      <button class="m-icon" :disabled="draft.sending||loading||!!partner" :title="'添加附件，最大 12 MiB'" aria-label="添加附件" @click="picker?.click()">
        <LoaderCircle v-if="loading" :size="19" class="m-spinner"/><Paperclip v-else :size="19"/>
      </button>
      <input ref="picker" type="file" hidden @change="choose(($event.target as HTMLInputElement).files?.[0])">
      <div v-if="canAssign && agents.length" class="anchor">
        <button class="m-text assign" :class="{selected:agent}" :disabled="draft.sending" @click="toggle('agent')">
          <AtSign :size="17"/><span class="m-clip">{{ agent ? nameFor(state,agent.id) : '指派' }}</span><ChevronDown :size="13"/>
        </button>
        <div class="popover people m-scroll" v-if="menu==='agent'">
          <button @click="assign()">只发消息</button>
          <button v-for="a in agents" :key="a.id" @click="assign(a.id)" :class="{selected:a.id===draft.agentId}">
            <b class="m-clip">{{ nameFor(state,a.id) }}</b><span class="m-clip m-muted">{{ a.role }}</span>
          </button>
        </div>
      </div>
      <button v-if="draft.agentId" class="m-icon" aria-label="取消指派" :disabled="draft.sending" @click="assign()"><X :size="15"/></button>
      <span v-if="voice" class="m-muted voice m-clip">以 {{ nameFor(state,voice) }} 的身份发言</span>
      <span v-else-if="draft.agentId" class="m-muted voice m-clip">{{ canAssign && agent ? '发送时同时派工' : '请取消失效的指派' }}</span>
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
      <Reply :size="15"/><span class="m-clip m-grow">{{ reply ? reply.senderName+' · '+(reply.text || reply.attachment?.name) : '原消息不可用，请取消引用' }}</span>
      <button class="m-icon" aria-label="取消回复" :disabled="draft.sending" @click="draft.replyTo=undefined"><X :size="15"/></button>
    </div>
    <div v-if="draft.file" class="reference m-row">
      <FileText :size="16"/><span class="m-clip">{{ draft.file.name }}</span>
      <span class="m-muted m-grow">{{ fileSize(draft.file.size) }} {{ state.online?'':' · 重连后选中才上传' }}</span>
      <button class="m-icon" aria-label="移除附件" :disabled="draft.sending" @click="draft.file=undefined"><X :size="15"/></button>
    </div>
    <textarea ref="editor" v-model="draft.text" :disabled="draft.sending" :placeholder="placeholder" aria-label="输入消息"
      maxlength="100000" @input="detectMention" @keydown="onKey" @focus="menu=undefined" @paste="choose($event.clipboardData?.files[0])"></textarea>
    <div class="send-row m-row">
      <span v-if="draft.sending" class="m-muted">{{ queueOnly?'正在保存…':chat.kind==='ai'?'正在等待智能体回复…':'处理中…' }}</span>
      <span v-else-if="draft.awaiting" class="m-muted" role="status">尚未收到回执，请先核对发送结果</span>
      <span class="hint" v-else>Enter 发送 <i></i> Shift + Enter 换行</span>
      <button class="m-primary" :disabled="!canSend" @click="send">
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
.people { min-width: 174px; width: min(245px,50vw); max-height: 230px; }
.people button { display: flex; gap: 8px; padding: 9px; width: 100%; font-size: 13px; align-items: center; }
.people b { flex-shrink: 0; max-width: 58%; }
.reference { margin-top: 5px; padding: 4px 6px 4px 10px; background: var(--soft); color: #48635f; font-size: 13px; border-radius: 6px; }
.reference .m-icon { width: 24px; height: 24px; }
textarea { display: block; width: 100%; height: clamp(60px, 10vh, 130px); margin-block: 6px; padding: 0; border: none; outline: none; resize: none; font-size: 15px; line-height: 1.65; background: white; }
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
