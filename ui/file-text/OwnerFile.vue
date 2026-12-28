<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import type { Message } from '../../src/shared/api.ts'
import type { FileTextOptions, FileTextReview, FileTextSelection } from '../../src/shared/file-text.ts'
import { useDesk } from '../desk.ts'
import { asReview, type Run } from './index.ts'

const props = defineProps<{
  file: FileTextSelection, options: FileTextOptions, history: Message[], busy: boolean,
  run: Run, name: (id: string) => string
}>()
const emit = defineEmits<{ back: [] }>()
const { state } = useDesk()
const devices = computed(() => state.value.devices.filter(d => !d.current && d.trusted && !d.revoked))
const readers = computed(() => props.options.applications.filter(a => a.right === 'read'))
const entries = computed(() => props.options.submissions.filter(s => s.fileCode === props.file.fileCode))
const tabs = { grant: '委托提交', share: '仅分享此版', preview: '验收候选' }
const tab = ref<keyof typeof tabs>(entries.value.length ? 'preview' : 'grant')
const target = ref('')
const reader = computed(() => readers.value.find(r => r.applicationId === target.value))
const entry = computed(() => entries.value.find(s => s.replyId === target.value))
const review = shallowRef<FileTextReview>()
const evidence = ref('')
const confirmed = ref(false)

function resetReview() {
  review.value = undefined
  evidence.value = ''
  confirmed.value = false
}
watch(tab, () => { target.value = ''; resetReview() })
watch(target, resetReview)
function proceed() {
  const { file, run } = props
  const { selectionId, version } = file
  const selected = entry.value
  if (tab.value === 'preview' && selected) {
    return run('preview', { selectionId, version, replyId: selected.replyId }, result => {
      review.value = asReview(result, file, selected)
      confirmed.value = false
    })
  }
  if (!confirmed.value) return
  if (tab.value === 'share' && reader.value) {
    return run('share', { selectionId, version, applicationId: reader.value.applicationId, confirmed: true })
  }
  if (tab.value === 'grant' && devices.value.some(d => d.id === target.value)) {
    return run('grant', { selectionId, version, deviceId: target.value, confirmed: true })
  }
}
function decide() {
  const original = review.value
  const selected = entry.value
  const reason = evidence.value.trim()
  if (!original || !selected) return
  const { id, version } = original
  if (original.evidence) {
    if (!props.options.pending.length && confirmed.value) return props.run('commit', { id, version, confirmed: true })
  } else if (reason && reason.length <= 2000) {
    return props.run('accept', { id, version, evidence: reason }, result => {
      review.value = asReview(result, props.file, selected, original, reason)
      confirmed.value = false
    })
  }
}
</script>

<template>
  <div class="m-form">
    <div>
      <strong>{{ file.path }}</strong>
      <p class="m-muted">文件编号 {{ file.fileCode }}</p>
    </div>
    <div :class="{ compare: review }">
      <div>
        <strong>原稿</strong>
        <p class="m-muted">版本 {{ file.version }}</p>
        <pre class="m-wrap" tabindex="0">{{ file.text || '（空文件）' }}</pre>
      </div>
      <div v-if="review">
        <strong>候选全文</strong>
        <p class="m-muted">版本 {{ review.version }}</p>
        <pre class="m-wrap" tabindex="0">{{ review.text }}</pre>
      </div>
    </div>
    <template v-if="review">
      <div>
        <strong>{{ name(review.accountId) }}</strong> · 设备 {{ review.deviceId }}
        <p class="m-muted">原消息 {{ review.taskId }} · 回复 {{ review.replyId }}</p>
      </div>
      <template v-if="review.evidence">
        <p>已验收 · {{ review.evidence }}</p>
        <p v-if="options.pending.length" class="m-tip">请先返回清单核对上次写入结果。</p>
        <label v-else class="m-check m-tip">
          <input v-model="confirmed" :disabled="busy" type="checkbox">
          我确认用这份候选全文覆盖 {{ file.path }}，仅限本次写入。
        </label>
      </template>
      <label v-else class="m-label">验收依据
        <textarea class="m-input" v-model="evidence" rows="2" autocomplete="off" maxlength="2000" :disabled="busy"
          placeholder="说明已核对的内容。验收后仍需单独确认写入。"/>
      </label>
      <div class="m-end">
        <button class="m-btn" :disabled="busy" @click="resetReview">返回候选</button>
        <button :class="review.evidence ? 'm-danger' : 'm-primary'" :disabled="busy || (review.evidence ? !confirmed || !!options.pending.length : !evidence.trim())"
          @click="decide">{{ review.evidence ? '确认写入' : '确认验收' }}</button>
      </div>
    </template>
    <template v-else>
      <div class="m-tabs">
        <button v-for="(label, key) in tabs" :key="key" :class="{ active: tab === key }" :aria-pressed="tab === key"
          :disabled="busy" @click="tab = key">{{ label }}</button>
      </div>
      <template v-if="tab === 'grant'">
        <p class="m-muted">由你的另一台受信设备指定一台已登记的成员设备提交候选。两台设备均不能凭此授权读取或覆盖原稿。</p>
        <label v-if="devices.length" class="m-label">我的受信设备
          <select class="m-input" v-model="target" :disabled="busy">
            <option value="">请选择设备</option>
            <option v-for="d in devices" :key="d.id" :value="d.id">{{ d.name }} · {{ d.id }}</option>
          </select>
        </label>
        <p v-else class="m-muted">当前账号暂无其他受信设备。</p>
        <label v-if="target" class="m-check"><input type="checkbox" v-model="confirmed" :disabled="busy">
          仅授权设备 {{ target }} 为该文件指定提交人。</label>
      </template>
      <template v-else-if="tab === 'share'">
        <p class="m-muted">只发送上方这一版全文。后续更新需重新选择、确认分享。撤销后无法收回已读内容。</p>
        <label v-if="readers.length" class="m-label">已登记的只读设备
          <select v-model="target" class="m-input" :disabled="busy">
            <option value="">请选择接收设备</option>
            <option v-for="r in readers" :key="r.applicationId" :value="r.applicationId">{{ name(r.accountId) }} · {{ r.deviceId }}</option>
          </select>
        </label>
        <p v-else class="m-muted">请让接收人在本群登记只读设备，再刷新并选择文件。</p>
        <label v-if="reader" class="m-check"><input type="checkbox" v-model="confirmed" :disabled="busy">
          同意将此版全文发给 {{ name(reader.accountId) }} 的设备 {{ reader.deviceId }}。</label>
      </template>
      <label v-else-if="entries.length" class="m-label">该文件的候选回复
        <select class="m-input" v-model="target" :disabled="busy">
          <option value="">请选择候选</option>
          <option v-for="s in entries" :key="s.replyId" :value="s.replyId">
            {{ name(s.accountId) }} · {{ history.find(m => m.id === s.replyId)?.text.slice(0, 40) || s.replyId }}
          </option>
        </select>
      </label>
      <p v-else class="m-muted">该文件尚无候选。成员提交后，请刷新并重新选择文件。</p>
      <div class="m-end">
        <button class="m-btn" :disabled="busy" @click="emit('back')">返回清单</button>
        <button v-if="target" class="m-primary" :disabled="busy || (tab !== 'preview' && !confirmed)" @click="proceed">
          {{ tab === 'grant' ? '确认授权' : tab === 'share' ? '确认分享此版' : '预览候选' }}
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.compare { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 230px), 1fr)); gap:12px }
.compare > div { min-width:0 }
pre { max-height:30dvh; overflow:auto; margin:6px 0 0; padding:10px; border-radius:8px; background:var(--soft); font-size:13px }
.m-tabs button { padding-inline:3px }
</style>
