<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { MonitorSmartphone } from 'lucide-vue-next'
import { maxBytes, maxRecords } from '../../src/shared/knowledge-sync.ts'
import { snapshot, useAction, type FeatureProps } from '../features/actions.ts'
import Sheet from '../features/Sheet.vue'

type View = NonNullable<FeatureProps['state']['knowledgeSync']>
const props = defineProps<FeatureProps & { view: View, disabled: boolean }>()
const emit = defineEmits<{ saved: [message: string] }>()
const { busy, error, run } = useAction(props)
const open = ref(false)
const selected = ref<string[]>([])
const copy = ref<{title: string, text: string}>()
const notice = ref('')
const reader = computed(() => props.view.role === 'reader')
const shared = computed(() => new Set(props.view.sharedIds))
const picked = computed(() => new Set(selected.value))
const available = computed(() => props.state.knowledge.filter(item => shared.value.has(item.id)).map(item => item.id))
const missing = computed(() => available.value.length < shared.value.size)
const removed = computed(() => available.value.filter(id => !picked.value.has(id)).length)
const changed = computed(() => removed.value > 0 || selected.value.some(id => !shared.value.has(id)))
const canSend = computed(() => !reader.value && !missing.value && !busy.value && (changed.value || props.view.pending)
  && selected.value.length <= maxRecords && (selected.value.length > 0 || props.view.role === 'writer'))
let revision = 0
let generation = 0

function reset(message = '') {
  ++generation
  error.value = ''
  notice.value = message
  copy.value = undefined
  revision = props.view.revision
  selected.value = [...available.value]
}
function close() {
  open.value = false
  reset()
}

// Equal polling snapshots keep a draft. A changed list invalidates both the draft and any in-flight read.
watch(() => open.value && snapshot([
  props.view.role, props.view.revision, props.view.sharedIds, props.view.received,
  reader.value ? undefined : props.state.knowledge.map(item => [item.id, item.title]),
]), (next, before) => {
  if (next && before) reset(reader.value ? '清单已更新，已撤回的副本不再显示。' : '清单已更新，请重新核对勾选。')
})

async function publish() {
  if (!canSend.value) return
  const ids = [...selected.value]
  await run('knowledge.sync.publish', { ids, revision, confirm: true }, () => {
    close()
    emit('saved', ids.length ? '已提交跨设备资料清单，其他设备下次成功同步后更新。' : '已提交全部撤回，其他设备下次成功同步后生效。')
  })
}
async function read(item: View['received'][number]) {
  if (!reader.value || busy.value) return
  const request = generation
  notice.value = ''
  await run('knowledge.sync.read', { id: item.id }, result => {
    if (request !== generation || !open.value) return
    if (!result || typeof result !== 'object' || !('title' in result) || result.title !== item.title ||
        !('text' in result) || typeof result.text !== 'string') throw new Error('资料已变化，请重新核对清单。')
    copy.value = { title: item.title, text: result.text }
  })
}
</script>

<template>
  <button type="button" class="mf-link" aria-haspopup="dialog" aria-label="跨设备资料" :disabled="disabled || busy" @click="reset(); open = true">
    <MonitorSmartphone :size="16" />跨设备资料
    <span v-if="view.pending" class="mf-chip amber">待补齐</span>
    <span v-else-if="reader && view.received.length" class="mf-chip">{{ view.received.length }}</span>
  </button>
  <Sheet v-if="open" title="跨设备资料" :busy="busy && !reader" :error="error" @close="close">
    <template v-if="reader">
      <p class="mf-note">本账号的加密个人历史副本，仅供阅读。副本不参与本机检索，也不会调用模型。</p>
      <p v-if="view.pending" class="m-tip" role="status">新一批资料尚未收齐，暂时只显示上次已核对且未撤回的副本。</p>
      <p v-if="notice" class="mf-feedback" role="status">{{ notice }}</p>
      <template v-if="copy">
        <h4><bdi>{{ copy.title }}</bdi></h4>
        <p class="mf-text sync-body" tabindex="0">{{ copy.text }}</p>
      </template>
      <div v-else-if="view.received.length" class="mf-box sync-list">
        <div v-for="item in view.received" :key="item.id" class="mf-row">
          <span class="mf-copy"><bdi>{{ item.title }}</bdi></span>
          <button class="mf-link" :aria-description="item.title" :disabled="busy" @click="read(item)">只读查看</button>
        </div>
      </div>
      <p v-else-if="!view.pending && !notice" class="mf-note">暂无可读副本。已撤回的资料不再显示。</p>
    </template>
    <template v-else>
      <p class="mf-note">勾选资料的标题和过滤后的正文（含导入的文字）将保存在本账号的加密个人归档中。不会上传工作区原件或调用模型。</p>
      <p class="mf-note">确认后仅此设备可调整清单，其他设备只读。取消勾选并确认后，其他设备下次成功同步时停用副本。撤回无法清除已另存的副本或历史归档密文。</p>
      <p v-if="missing" class="m-tip" role="status">本机部分已分享资料暂时缺失，请核对恢复后再更改清单。</p>
      <p v-else-if="view.pending" class="m-tip" role="status">上次发送尚未完成，请核对后重新确认。</p>
      <p v-if="notice" class="mf-feedback" role="status">{{ notice }}</p>
      <div v-if="state.knowledge.length" class="mf-box sync-list">
        <label v-for="item in state.knowledge" :key="item.id" class="mf-row mf-check">
          <input v-model="selected" type="checkbox" :value="item.id"
                 :disabled="busy || missing || (selected.length >= maxRecords && !picked.has(item.id))">
          <span class="mf-copy"><bdi>{{ item.title }}</bdi> <span class="mf-note">· {{ item.chapters }} 章</span></span>
          <span v-if="shared.has(item.id)" class="mf-chip" :class="{amber: !picked.has(item.id)}">
            {{ picked.has(item.id) ? '已在清单' : '将撤回' }}
          </span>
        </label>
      </div>
      <p v-else-if="!missing" class="mf-note">请先在本机添加资料。</p>
      <p v-if="state.knowledge.length && !missing" class="mf-note" role="status">
        已选 {{ selected.length }} / {{ maxRecords }} 份<template v-if="removed">，将撤回 {{ removed }} 份</template> · 编码后合计不超过 {{ maxBytes / 1024 ** 2 }} MiB
      </p>
    </template>
    <template #actions>
      <button v-if="copy" class="mf-btn" @click="copy = undefined">返回清单</button>
      <button class="mf-btn" :disabled="busy && !reader" @click="close">{{ reader ? '完成' : '取消' }}</button>
      <button v-if="!reader" class="mf-btn primary" :class="{danger: removed && !selected.length}" :disabled="!canSend" @click="publish">
        {{ busy ? '提交中…' : removed && !selected.length ? '确认撤回全部' : '确认同步' }}
      </button>
    </template>
  </Sheet>
</template>

<style scoped>
.sync-list, .sync-body { max-height: 40dvh; overflow-y: auto; overscroll-behavior: contain; }
.sync-list .mf-row { padding: 10px 12px; }
.sync-body { max-height: 52dvh; }
</style>
