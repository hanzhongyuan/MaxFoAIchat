<script setup lang="ts">
import { computed, ref, shallowRef, useId, watchEffect } from 'vue'
import { ChevronDown, Plus, RefreshCw } from 'lucide-vue-next'
import { operationId } from '../host.ts'
import { useAction, type FeatureProps } from '../features/actions.ts'
import Sheet from '../features/Sheet.vue'
import RequestForm from './RequestForm.vue'
import { filters, labels, modes, readView, type Draft, type Item, type View } from './model.ts'

const props = defineProps<FeatureProps>()
const { busy, error, success, run, notify } = useAction(props)
const body = useId()
const opened = ref(false)
const view = shallowRef<View>()
const stale = ref(false)
const dialog = ref<'compose' | 'review' | 'switch'>()
const selectedId = ref('')
const selected = computed(() => view.value?.items.find(item => item.id === selectedId.value))
const other = computed(() => view.value?.sender === 'A' ? 'B' : 'A')
const request = operationId()
const now = ref(Date.now())
const time = (ms: number) => new Date(ms).toLocaleString('zh-CN', { hour12: false })
const expired = (item: Item) => item.status === 'approved' && Number(item.approvedUntil) <= now.value
const pending = (item: Item) => item.status === 'approval' || item.status === 'approved'
const status = (item: Item) => expired(item) ? '批准已过期' : labels[item.status]

// Expire the button even if the user has left a review open. The host checks the deadline again.
watchEffect(cleanup => {
  if (!opened.value || !view.value) return
  const deadlines = view.value.items.filter(item => item.status === 'approved' && !expired(item))
    .map(item => Number(item.approvedUntil))
  if (!deadlines.length) return
  const timer = window.setTimeout(() => { now.value = Date.now() }, Math.max(1, Math.min(...deadlines) - Date.now() + 1))
  cleanup(() => window.clearTimeout(timer))
})
function update(result: unknown) {
  view.value = readView(result)
  stale.value = false
  now.value = Date.now()
}
function close() {
  request.clear()
  dialog.value = undefined
  selectedId.value = ''
  error.value = ''
}
async function load() {
  if (busy.value) return
  await run('outbound.list', {}, update)
  if (error.value) stale.value = true
  else if (dialog.value === 'review' && !selected.value) close()
}
function toggle() {
  opened.value = !opened.value
  if (opened.value) void load()
}
function compose(item?: Item) {
  selectedId.value = item?.id ?? ''
  dialog.value = 'compose'
}
function create(draft: Draft) {
  if (busy.value || stale.value) return
  const requestId = request.for(draft)
  void run('outbound.create', { ...draft, requestId }, result => {
    update(result)
    close()
    const item = view.value?.items.find(row => row.id === requestId)
    if (item) notify(item.status === 'approval' ? '已提交。请查看申请，核对内容后再批准。' : status(item))
  })
}
async function changeSender() {
  const sender = other.value
  await run('outbound.switch', { sender }, result => {
    update(result)
    close()
    notify('已切换到模拟发件账号 ' + sender)
  })
  if (error.value) stale.value = true
}
async function act(action: 'approve' | 'release' | 'cancel' | 'reconcile') {
  const item = selected.value
  if (busy.value || stale.value || !item) return
  await run('outbound.' + action, { id: item.id, digest: item.digest }, result => {
    update(result)
    // Require a separate visit to release. A double click on approval must not send.
    if (!selected.value || action === 'approve' || action === 'cancel') {
      const approved = selected.value?.status === 'approved'
      close()
      if (approved) notify('本次已批准。重新打开申请可模拟发送一次。')
    }
  })
  // A lost response may hide a completed operation. Only read the original record next.
  if (error.value) stale.value = true
}
</script>

<template>
  <section class="mf-box" aria-label="本机模拟发送审批">
    <button type="button" class="mf-row mf-line toggle" :aria-expanded="opened" :aria-controls="body" @click="toggle">
      <strong>发送审批 <span class="mf-chip">本机模拟 · 不外发</span></strong>
      <ChevronDown :size="16" />
    </button>
    <div v-show="opened" :id="body" class="mf-block">
      <p class="mf-note">用虚构资料演练审批和回执核对。记录仅保存在本机，不会向任何收件人发送消息。</p>
      <div class="mf-line">
        <button class="mf-link" :disabled="busy" @click="load"><RefreshCw :size="14" />重新读取申请</button>
        <button class="mf-btn" :disabled="busy || stale || !view" @click="compose()"><Plus :size="14" />新建模拟申请</button>
      </div>
      <p v-if="success" class="mf-feedback" role="status">{{ success }}</p>
      <p v-if="!dialog && (error || stale)" class="mf-warning" role="alert">{{ error || '请重新读取申请，确认原操作的结果。' }}</p>
      <template v-if="view && !stale">
        <div class="mf-line sender">
          <strong>模拟发件账号 {{ view.sender }}</strong>
          <button class="mf-link" :disabled="busy" @click="dialog = 'switch'">{{ state.standalone===true ? '切换模拟发件人' : '切换到账号' }} {{ other }}</button>
        </div>
        <p v-if="!view.items.length" class="mf-note">暂无模拟申请。</p>
        <article v-for="item in view.items" :key="item.id" class="record">
          <div class="mf-line">
            <h4>{{ item.title }}</h4>
            <span class="mf-chip" :class="{amber: pending(item) || item.status === 'unknown' || item.status === 'blocked'}">{{ status(item) }}</span>
          </div>
          <div class="mf-line">
            <div class="mf-copy">
              <p>账号 {{ item.sender }} → {{ item.recipient }} · {{ item.version }}</p>
              <small>{{ time(item.createdAt) }}<template v-if="item.status !== 'unknown'"> · 模拟调用 {{ item.attempts }} 次</template></small>
            </div>
            <button class="mf-link" :disabled="busy" @click="selectedId = item.id; dialog = 'review'">查看申请</button>
          </div>
        </article>
      </template>
    </div>

    <RequestForm v-if="dialog === 'compose' && view" :sender="view.sender" :initial="selected"
                 :busy="busy" :error="error" @close="close" @submit="create" />
    <Sheet v-else-if="dialog === 'switch'" title="切换模拟发件账号" :busy="busy" :error="error" @close="close">
      <p>切换到账号 {{ other }} 后，原账号待批准和已批准的申请都将失效。仍可按原申请核对中断的回执。</p>
      <p class="mf-note">{{ state.standalone===true ? '仅切换本机模拟身份，不会向外发送消息。' : '仅切换本机模拟身份，不会更改登录账号。' }}</p>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="close">取消</button>
        <button class="mf-btn primary" :disabled="busy || stale" @click="changeSender">确认切换</button>
      </template>
    </Sheet>
    <Sheet v-else-if="dialog === 'review' && selected" title="模拟申请详情" :busy="busy" :error="error" @close="close">
      <div class="mf-line">
        <strong role="status">{{ stale ? '请先核对最新状态' : status(selected) }}</strong>
        <span class="mf-chip">本机模拟 · 不外发</span>
      </div>
      <div class="mf-form">
        <dl>
          <dt>发件账号</dt><dd>{{ selected.sender }}</dd>
          <dt>收件人</dt><dd>{{ selected.recipient }}</dd>
          <dt>内容版本</dt><dd>{{ selected.version }}</dd>
          <dt>标题</dt><dd>{{ selected.title }}</dd>
        </dl>
        <p class="mf-preview" aria-label="模拟正文" tabindex="0">{{ selected.text }}</p>
        <p class="mf-note">{{ modes[selected.mode] }}<template v-if="selected.mode === 'dynamic' || selected.mode === 'fixed'"> · {{ filters[selected.filter] }}{{ selected.interrupt ? ' · 模拟回执中断' : '' }}</template></p>
        <template v-if="!stale">
          <p v-if="selected.status === 'unknown'" class="mf-warning">{{ selected.reason || '结果待核对。只能查原申请，不能重复发送。' }}</p>
          <p v-else-if="selected.status === 'succeeded'" class="mf-feedback">本机模拟回执 {{ selected.receipt }}</p>
          <p v-else-if="expired(selected)" class="mf-warning">批准已过期。请重新填写并申请批准。</p>
          <p v-else-if="selected.status === 'approved' && selected.approvedUntil" class="mf-note">本次批准有效至 {{ time(selected.approvedUntil) }}。</p>
          <p v-else-if="selected.status === 'approval'" class="mf-note">请核对以上内容。批准仅限本次，批准后需另行模拟发送。</p>
          <p v-if="selected.reason && selected.status !== 'unknown'" class="mf-note">{{ selected.reason }}</p>
          <p class="mf-note"><template v-if="selected.status !== 'unknown'">模拟调用 {{ selected.attempts }} 次 · </template>{{ time(selected.createdAt) }}</p>
        </template>
        <details class="mf-note">
          <summary>申请编号与内容摘要</summary>
          <p>申请编号 {{ selected.id }}</p><p>内容摘要 {{ selected.digest }}</p>
        </details>
      </div>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="close">关闭</button>
        <button v-if="stale" class="mf-btn primary" :disabled="busy" @click="load">重新读取申请</button>
        <button v-else-if="selected.status === 'unknown'" class="mf-btn primary" :disabled="busy" @click="act('reconcile')">核对原回执</button>
        <template v-else-if="pending(selected) && !expired(selected)">
          <button class="mf-btn danger" :disabled="busy" @click="act('cancel')">取消申请</button>
          <button v-if="selected.status === 'approval'" class="mf-btn primary" :disabled="busy || selected.sender !== view?.sender" @click="act('approve')">仅批准本次</button>
          <button v-else class="mf-btn primary" :disabled="busy || selected.sender !== view?.sender" @click="act('release')">模拟发送一次</button>
        </template>
        <button v-else-if="expired(selected) || selected.status === 'blocked' || selected.status === 'cancelled'"
                class="mf-btn" :disabled="busy" @click="compose(selected)">重新填写</button>
      </template>
    </Sheet>
  </section>
</template>

<style scoped>
.toggle { width: 100%; text-align: left; border-radius: 12px }
.toggle strong { display: flex; align-items: center; gap: 9px; flex-wrap: wrap }
.toggle[aria-expanded=true] svg { transform: rotate(180deg) }
.sender { background: var(--soft); padding: 7px 12px; border-radius: 8px }
.record { padding-block: 10px 3px; border-top: 1px solid var(--line); min-width: 0 }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 7px 14px; margin: 0 }
dt { color: var(--muted) }
dd { margin: 0; overflow-wrap: anywhere; white-space: pre-wrap; user-select: text }
summary { cursor: pointer }
details p { user-select: text }
@media (max-width: 510px) { .toggle > svg { display: block } }
</style>
