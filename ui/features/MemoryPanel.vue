<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Brain, Check, History, Pencil, Plus, Search, Trash2 } from 'lucide-vue-next'
import type { MemoryView } from '../../src/shared/api.ts'
import { useAction, type FeatureProps } from './actions.ts'
import { operationId } from '../host.ts'
import Sheet from './Sheet.vue'

const props = defineProps<FeatureProps>()
const { busy, error, success, notify, run } = useAction(props)
const request = operationId()
const ownId = computed(() => props.state.session?.accountId ?? '')
const scopes = computed(() => [
  { id: ownId.value, title: '我的记忆', writable: true, readonly:false },
  ...props.state.conversations.filter(c => c.kind === 'project' || c.kind === 'task').map(c => ({
    id: c.id,
    title: (c.parentId ? (props.state.conversations.find(p => p.id === c.parentId)?.title ?? '任务小群') + ' / ' : '') + c.title,
    writable: !c.asAgentId && c.ownerId === ownId.value, readonly: !!c.asAgentId,
  })),
])
const scopeId = ref(ownId.value)
const scope = computed(() => scopes.value.find(item => item.id === scopeId.value))
const personal = computed(() => !!ownId.value && scopeId.value === ownId.value && !props.state.session?.locked)
const canWrite = computed(() => props.state.online || (personal.value && props.state.canAskOffline === true))
const canRead = computed(() => canWrite.value || (personal.value && props.state.canAskOffline !== undefined))
const changes = computed(() => personal.value ? props.state.memoryOutbox ?? [] : [])
const waiting = computed(() => changes.value.filter(item => item.status === 'pending'))
const conflicts = computed(() => changes.value.filter(item => item.status === 'conflict'))
const discardId = ref('')
const discarded = computed(() => conflicts.value.find(item => item.id === discardId.value))
const query = ref('')
const pending = ref(false)
const memories = computed(() => props.state.memories.filter(m => m.scopeId === scopeId.value))
const candidates = computed(() => memories.value.filter(m => !m.confirmed).length)
const visible = computed(() => memories.value.filter(m => (!pending.value || !m.confirmed)
  && m.text.toLowerCase().includes(query.value.trim().toLowerCase())).sort((a,b) => Number(a.confirmed) - Number(b.confirmed)))
const selected = ref<MemoryView>()
const text = ref('')
type Mode = 'save' | 'delete' | 'confirm' | 'propose' | 'history'
const mode = ref<Mode>()
const versions = ref<MemoryView[]>([])
const title = computed(() => ({
  save: selected.value ? '编辑记忆' : '新增记忆', delete: selected.value?.confirmed ? '删除记忆' : '拒绝提议', confirm: '确认长期记忆',
  propose: '提议群记忆', history: '修订记录',
})[mode.value ?? 'save'])
const current = computed(() => memories.value.find(m => m.id === selected.value?.id))
const mismatch = computed(() => !scope.value || (scope.value.readonly && mode.value !== 'history') || (!scope.value.writable && mode.value !== 'propose' && mode.value !== 'history')
  || (selected.value && (current.value?.version !== selected.value.version || current.value?.confirmed !== selected.value.confirmed ||
    current.value?.revisionKey !== selected.value.revisionKey)))
function close() {
  discardId.value = ''
  mode.value = undefined
  selected.value = undefined
  versions.value = []
  text.value = ''
  error.value = ''
}
watch(() => scope.value?.writable, (value, old) => {
  if (value === undefined) scopeId.value = ownId.value
  if (value !== old) close()
})
watch(current, value => { if (!value && selected.value) close() })
watch(scopeId, () => { query.value = ''; pending.value = false; close() })
watch(candidates, n => { if (n === 0) pending.value = false })
function edit(which: Mode, memory?: MemoryView) {
  if (!scope.value || (scope.value.readonly && which !== 'history') || (!scope.value.writable && which !== 'propose' && which !== 'history')) return
  selected.value = memory && { ...memory }
  text.value = memory?.text ?? ''
  mode.value = which
  error.value = ''
  if (which === 'history' && memory) {
    void run('memory.history', {id:memory.id}, response => {
      if (mode.value !== 'history' || selected.value?.id !== memory.id) return
      if (!Array.isArray(response)) throw new Error('未能读取修订记录，请重试')
      versions.value = response.filter(item => item.scopeId === scopeId.value).sort((a,b) => b.version - a.version)
    })
  }
}
async function submit() {
  const action = mode.value
  if (!canWrite.value || !action || action === 'history' || mismatch.value || !text.value.trim()) return
  if (selected.value?.warning && (action === 'confirm' || action === 'save' && selected.value.text.trim() === text.value.trim())) return
  const identity = selected.value ? { id: selected.value.id, version: selected.value.version,
    ...(selected.value.revisionKey && { revisionKey:selected.value.revisionKey }) } : {}
  const input = action === 'save' || action === 'propose' ? { ...identity, scopeId: scopeId.value, text: text.value.trim() } : identity
  const removed = selected.value?.confirmed ? '记忆已删除' : '提议已拒绝'
  const offline = !props.state.online
  await run('memory.' + action, { ...input, requestId:request.for([action, scopeId.value, input]) }, () => {
    request.clear()
    close()
    notify(offline ? '已在本机生效，联网后自动核对并同步' :
      action === 'delete' ? removed : action === 'propose' ? '提议已提交，等待真人群主确认' : '记忆已确认，将用于下一次上下文构建')
  })
}
async function discard() {
  if (!canWrite.value || !discarded.value) return
  await run('memory.discard', { id:discarded.value.id }, () => {
    close()
    notify('已放弃本机稿，已同步的记忆保持不变')
  })
}
</script>

<template>
  <div class="mf-stack">
    <div class="mf-line">
      <select v-model="scopeId" aria-label="记忆作用范围">
        <option v-for="item of scopes" :key="item.id" :value="item.id">{{ item.title }}</option>
      </select>
      <button v-if="scope?.writable" class="mf-btn primary" :disabled="!canWrite" @click="edit('save')"><Plus :size="16" />新增记忆</button>
      <button v-else-if="scope && !scope.readonly" class="mf-btn primary" :disabled="!state.online" @click="edit('propose')"><Plus :size="16" />提议群记忆</button>
    </div>
    <p v-if="!state.online && personal && canWrite" class="mf-note">离线修改立即在本机生效。联网后自动同步，遇到冲突时保留本机稿供你核对。</p>
    <p v-else-if="!state.online && personal && canRead" class="mf-note">可查阅本机记忆和修订记录。离线修改授权已过期，请联网后再修改。</p>
    <p v-else-if="!state.online" class="mf-note">离线时可查找已同步的记忆。连接协作服务后才能修改或查看修订记录。</p>
    <p v-else class="mf-note">
      {{ scopeId === ownId ? '个人记忆需由你确认。编辑后，下一次生成回复时使用新版。'
        : scope?.readonly ? '当前以智能体身份参与，只能查阅已获准的群记忆。'
        : scope?.writable ? '修改仅在本群生效。新成员可以查阅群记忆及其历次修订。' : '群记忆由真人群主确认。提议生效后，新成员也可以查阅历次修订。' }}
    </p>
    <div class="mf-controls">
      <label class="mf-find"><Search :size="16" /><input v-model="query" type="search" placeholder="查找记忆" aria-label="查找记忆"></label>
      <button v-if="candidates" class="mf-btn" :aria-pressed="pending" @click="pending = !pending">待确认 {{ candidates }}</button>
    </div>
    <p v-if="success" class="mf-feedback" role="status">{{ success }}</p>
    <p v-if="waiting.length" class="mf-note" role="status">本机有 {{ waiting.length }} 项变更待同步，核对通过后自动发送。</p>
    <div v-if="conflicts.length" class="mf-box">
      <div v-for="item in conflicts" :key="item.id" class="mf-block">
        <p class="mf-warning" role="alert">{{ item.action === 'delete' ? '删除未同步' : item.action === 'reject' ? '拒绝未同步' : '本机修改未同步' }} · {{ item.reason }}</p>
        <p v-if="item.text" class="mf-text">{{ item.text }}</p>
        <div class="mf-line">
          <span class="mf-note">本机稿不用于后续回复。{{ item.text ? '可复制需要的内容后手动核对。' : '' }}</span>
          <button class="mf-link danger" :disabled="!canWrite || busy" @click="discardId = item.id">放弃本机稿</button>
        </div>
      </div>
    </div>
    <div v-if="visible.length" class="mf-box">
      <div v-for="item of visible" :key="item.id" class="mf-block">
        <p class="mf-text">{{ item.text }}</p>
        <p v-if="item.warning" class="mf-warning">{{ item.warning }}</p>
        <div class="mf-line">
          <span class="mf-note">第 {{ item.version }} 版
            <span v-if="!item.confirmed" class="mf-chip amber">待确认</span>
            <span v-if="waiting.some(change => change.recordId === item.id)" class="mf-chip amber">待同步</span>
          </span>
          <div v-if="canRead" class="mf-buttons">
            <button v-if="item.confirmed" class="mf-link" @click="edit('history', item)"><History :size="15" />修订记录</button>
            <button v-if="item.confirmed && scope && !scope.writable && !scope.readonly" class="mf-link" @click="edit('propose', item)">建议修改</button>
            <template v-if="scope?.writable && canWrite">
              <button v-if="!item.confirmed && !item.warning" class="mf-link" @click="edit('confirm', item)"><Check :size="15" />确认</button>
              <button class="mf-link" @click="edit('save', item)"><Pencil :size="14" />编辑</button>
              <button class="mf-link danger" @click="edit('delete', item)"><Trash2 :size="14" />{{ item.confirmed ? '删除' : '拒绝' }}</button>
            </template>
          </div>
        </div>
      </div>
    </div>
    <div v-else class="mf-empty">
      <Brain :size="32" />
      <h3>{{ query || pending ? '没有符合条件的记忆' : '这里还没有记忆' }}</h3>
      <p v-if="scope?.writable && !query && !pending">可记录常用格式、工作习惯或项目约定。</p>
    </div>

    <Sheet v-if="discarded" title="放弃本机稿" :busy="busy" :error="error" @close="close">
      <p class="mf-note">仅移除这条未同步的本机变更，其他设备的记忆保持不变。放弃后无法恢复。</p>
      <p v-if="discarded.text" class="mf-preview">{{ discarded.text }}</p>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="close">取消</button>
        <button class="mf-btn primary danger" :disabled="busy || !canWrite" @click="discard">确认放弃</button>
      </template>
    </Sheet>
    <Sheet v-else-if="mode" :title="title" :busy="busy" :error="error" @close="close">
      <p class="mf-note">作用范围 · {{ scope?.title }}</p>
      <template v-if="mode === 'history'">
        <p v-if="busy" class="mf-note">正在读取修订记录…</p>
        <p v-else-if="!versions.length && !error" class="mf-note">暂无可查阅的修订记录。</p>
        <div v-for="version in versions" :key="version.version" class="mf-form">
          <span class="mf-note">第 {{ version.version }} 版 · {{ version.confirmed ? '已确认' : '待确认' }}</span>
          <p class="mf-preview">{{ version.text }}</p>
        </div>
      </template>
      <label v-else-if="mode === 'save' || mode === 'propose'" class="mf-field">
        记忆内容
        <textarea v-model="text" autofocus rows="6" :disabled="busy" maxlength="16000" placeholder="例如，周报先列本周结论，再列跟进事项。"></textarea>
      </label>
      <p v-else class="mf-preview">{{ text }}</p>
      <p v-if="!canWrite && mode !== 'history'" class="mf-warning">协作服务已断开。请连接后再提交。</p>
      <p v-else-if="mismatch" class="mf-warning">记忆版本或权限已变化。请取消后重新核对。</p>
      <p v-else-if="mode === 'delete' && !selected?.confirmed" class="mf-note">仅拒绝这次提议，原有的长期记忆保持不变。</p>
      <p v-else-if="mode === 'delete'" class="mf-note">确认后删除这条长期记忆，保留源聊天。以后不再从原出处自动提炼这条记忆。</p>
      <p v-else-if="selected?.warning" class="mf-warning">{{ selected.warning }}</p>
      <p v-else-if="mode === 'propose'" class="mf-note">提议仅适用于本群，提交后由真人群主确认。</p>
      <p v-else-if="mode !== 'history'" class="mf-note">确认后，允许读取此范围内记忆的智能体会在下次构建上下文时使用它。正在执行的调用继续完成。</p>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="close">{{ mode === 'history' ? '完成' : '取消' }}</button>
        <button v-if="mode !== 'history'" class="mf-btn primary" :class="{danger: mode === 'delete'}"
                :disabled="busy || !canWrite || !text.trim() || mismatch || (mode !== 'delete' && (selected?.confirmed || !!selected?.warning) && text.trim() === selected?.text.trim())"
                @click="submit">
          {{ busy ? '处理中…' : mode === 'delete' ? (selected?.confirmed ? '确认删除' : '确认拒绝') : mode === 'propose' ? '提交提议' : '确认生效' }}
        </button>
      </template>
    </Sheet>
  </div>
</template>
