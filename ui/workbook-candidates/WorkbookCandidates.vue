<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { FileSpreadsheet } from 'lucide-vue-next'
import type { WorkbookCopy, WorkbookPair } from '../../src/shared/workbook-candidates.ts'
import { displayDirectory } from '../directory-grant/index.ts'
import { useAction, type OptionProps } from '../features/actions.ts'
import Sheet from '../features/Sheet.vue'
import { operationId } from '../host.ts'
import { asCopy, asPair, pathsOf, relativePath, workbookError } from './index.ts'

const props = defineProps<OptionProps & { conversationId: string, room: string, disabled: boolean }>()
const { busy, error, run } = useAction(props)
const mode = ref<'import' | 'history' | 'compare'>()
const fields = ['原件', '候选 1', '候选 2']
const examples = ['销量.xlsx', '东区/销量.xlsx', '西区/销量.xlsx']
const paths = ref(['', '', ''])
const invalid = computed(() => workbookError(paths.value))
const history = shallowRef<WorkbookPair[]>([])
const pair = shallowRef<WorkbookPair>()
const selected = ref(0)
const candidate = computed(() => selected.value ? pair.value?.candidates[selected.value - 1] : undefined)
const destination = ref('')
const copyError = computed(() => pair.value && workbookError([...pathsOf(pair.value), destination.value]))
const request = operationId()
const receipt = shallowRef<WorkbookCopy>()
const versions = computed(() => pair.value ? [
  { source: pair.value.path, version: pair.value.baseVersion, bytes: pair.value.baseBytes },
  ...pair.value.candidates,
] : [])

function choose(index = 0) {
  selected.value = index
  destination.value = error.value = ''
  receipt.value = undefined
}
function close() {
  mode.value = undefined
  paths.value = ['', '', '']
  history.value = []
  pair.value = undefined
  choose()
  request.clear()
}
function compare(record: WorkbookPair) {
  pair.value = record
  choose()
  mode.value = 'compare'
}
function importPair() {
  if (busy.value || invalid.value || !paths.value.every(Boolean)) return
  const expected = paths.value.map(relativePath)
  const [path, ...sources] = expected
  return run('workbook.import', { conversationId: props.conversationId, path, sources, confirmed: true },
    result => compare(asPair(result, expected)))
}
function list() {
  return run('workbook.list', { conversationId: props.conversationId }, result => {
    if (!Array.isArray(result)) throw new Error('暂时无法读取工作簿记录。')
    history.value = result.map(row => asPair(row))
    mode.value = 'history'
  })
}
function review(record: WorkbookPair) {
  return run('workbook.get', { conversationId: props.conversationId, id: record.id },
    result => compare(asPair(result, pathsOf(record), record)))
}
function saveAs() {
  const current = candidate.value
  if (!current || !pair.value || busy.value || !destination.value || copyError.value) return
  const path = relativePath(destination.value)
  const input = { conversationId: props.conversationId, id: pair.value.id,
    candidateId: current.id, version: current.version, path, confirmed: true }
  return run('workbook.saveAs', { ...input, requestId: request.for(input) }, result => {
    const saved = asCopy(result, path, current)
    choose()
    receipt.value = saved
    request.clear()
  })
}
</script>

<template>
  <button type="button" class="mf-btn" aria-haspopup="dialog" :disabled="disabled" @click="mode = 'import'">
    <FileSpreadsheet :size="15" />工作簿候选
  </button>
  <Sheet v-if="mode" title="工作簿候选" :busy="busy" :error="error" @close="close">
    <div>
      <strong>{{ room }}</strong>
      <p class="mf-note mf-text">{{ settings.workspace }}</p>
    </div>
    <template v-if="mode === 'import'">
      <p>填写上方目录内三个已有文件的相对路径。两份候选将独立保存在本机，不上传、不合并、不修改原件。</p>
      <label v-for="(label, i) in fields" :key="label">{{ label }}
        <input v-model="paths[i]" :placeholder="examples[i]" maxlength="4096" autocomplete="off" spellcheck="false"
               :disabled="busy" @keydown.enter.prevent @input="error = ''">
      </label>
      <p class="mf-note">{{ invalid || '仅支持未加密的 .xlsx 工作簿，每份不超过 32 MiB。' }}</p>
    </template>
    <template v-else-if="mode === 'history'">
      <p v-if="!history.length" class="mf-note">本群尚未保存工作簿候选。</p>
      <div v-for="row in history" :key="row.id" class="mf-line">
        <div class="mf-copy">
          <strong>{{ row.path }}</strong>
          <p>{{ new Date(row.createdAt).toLocaleString('zh-CN') }}</p>
          <p v-for="c in row.candidates" :key="c.id">{{ c.source }} · {{ c.version.slice(0, 12) }}</p>
        </div>
        <button type="button" class="mf-btn" :disabled="busy" @click="review(row)">核对两版</button>
      </div>
    </template>
    <template v-else-if="pair && candidate">
      <div class="mf-preview">
        <strong>另存候选 {{ selected }}</strong>
        <p>{{ candidate.source }}</p>
        <p>版本 {{ candidate.version.slice(0, 12) }} · {{ candidate.bytes }} 字节</p>
      </div>
      <label>新副本相对路径
        <input v-model="destination" placeholder="例如 复核/销量副本.xlsx" maxlength="4096" autocomplete="off"
               spellcheck="false" :disabled="busy" @keydown.enter.prevent @input="error = ''">
      </label>
      <p class="mf-note">{{ copyError || '请在已有目录中使用新文件名。仅另存所选版本，不覆盖任何文件。' }}</p>
      <p v-if="destination && !copyError" class="mf-text">将新建 {{ displayDirectory(settings.workspace, destination) }}</p>
    </template>
    <template v-else-if="pair">
      <p class="mf-note">本机保存于 {{ new Date(pair.createdAt).toLocaleString('zh-CN') }}。仅核对文件信息，不解析单元格或执行公式。</p>
      <div class="mf-columns versions">
        <article v-for="(file, i) in versions" :key="file.source" class="mf-box" :aria-label="fields[i]">
          <div class="mf-block">
            <strong>{{ fields[i] }}{{ !i ? '（保存时）' : '' }}</strong>
            <p class="mf-text">{{ file.source }}</p>
            <details class="mf-note">
              <summary>版本 {{ file.version.slice(0, 12) }}</summary>
              <p class="mf-text">SHA-256　{{ file.version }}</p>
            </details>
            <p class="mf-note">{{ file.bytes }} 字节</p>
            <button v-if="i" type="button" class="mf-btn" :disabled="busy" @click="choose(i)">另存候选 {{ i }}</button>
          </div>
        </article>
      </div>
      <div v-if="receipt" role="status" class="mf-feedback mf-text">
        <strong>已另存 {{ receipt.path }}</strong>
        <p>版本 {{ receipt.version.slice(0, 12) }} · 本机回执 {{ receipt.deliveryId }}</p>
      </div>
    </template>
    <p v-if="busy" class="mf-note" role="status">处理中…</p>
    <template #actions>
      <template v-if="candidate && mode === 'compare'">
        <button type="button" class="mf-btn" :disabled="busy" @click="choose()">取消</button>
        <button type="button" class="mf-btn primary" :disabled="busy || !destination || !!copyError" @click="saveAs">确认另存副本</button>
      </template>
      <template v-else>
        <button v-if="mode !== 'history'" type="button" class="mf-link" :disabled="busy" @click="list">工作簿记录</button>
        <button v-if="mode === 'import'" type="button" class="mf-btn primary" :disabled="busy || !paths.every(Boolean) || !!invalid"
                @click="importPair">保存两份候选</button>
        <button v-else type="button" class="mf-btn" :disabled="busy" @click="mode = 'import'; error = ''">返回导入</button>
      </template>
    </template>
  </Sheet>
</template>

<style scoped>
.versions article:first-child { grid-column: 1 / -1; }
.versions .mf-block { gap: 5px; padding: 12px; }
.versions summary { cursor: pointer; color: var(--accent-hover); overflow-wrap: anywhere; }
.versions button { margin-top: 5px; }
</style>
