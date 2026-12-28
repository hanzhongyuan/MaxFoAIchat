<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { ChevronDown, FileDiff, History } from 'lucide-vue-next'
import type { PatchGrant, PatchReview, PatchSelection, PatchSummary, TextPatch } from '../../src/shared/patches.ts'
import { useAction, type OptionProps } from '../features/actions.ts'
import { operationId } from '../host.ts'
import { displayDirectory } from '../directory-grant/index.ts'
import Sheet from '../features/Sheet.vue'
import WorkbookCandidates from '../workbook-candidates/WorkbookCandidates.vue'
import Changes from './Changes.vue'
import GrantSheet from './GrantSheet.vue'
import PatchEditor from './PatchEditor.vue'
import { asGrant, asReview, coversFile, pathError, statusLabel, type Expected } from './index.ts'

const props = defineProps<OptionProps & { workspaceChanged: boolean }>()
const { busy, error, run, success, notify } = useAction(props)
const rooms = computed(() => props.state.conversations.filter(room =>
  (room.kind === 'project' || room.kind === 'task') && !room.asAgentId && room.ownerId === props.state.session?.accountId))
const conversationId = ref(rooms.value.find(room => room.id === props.state.activeId)?.id ??
  (rooms.value.length === 1 ? rooms.value[0].id : ''))
const room = computed(() => rooms.value.find(r => r.id === conversationId.value))
const names = computed(() => {
  const counts = new Map<string, number>()
  for (const r of rooms.value) counts.set(r.title, (counts.get(r.title) ?? 0) + 1)
  return new Map(rooms.value.map(r => [r.id, r.title + (r.kind === 'task' ? ' · 任务群' : ' · 项目群') +
    (counts.get(r.title)! > 1 ? ' · ' + r.id.slice(-8) : '')]))
})
const project = computed(() => props.state.projects.find(p => p.conversationId === room.value?.id))
const blocked = computed(() => {
  if (props.workspaceChanged) return '请先保存或还原上方的正式成果目录。'
  if (!props.state.online) return '连接协作服务后才能核对交付权限。'
  if (!rooms.value.length) return '请先在本人担任群主的项目中派工，再回到这里合并文本。'
  if (!room.value) return '请选择由你担任群主的项目或任务群。'
  if (project.value?.status === 'closed') return '项目已结项。'
  if (!project.value?.control?.canRun || project.value.status !== 'active') {
    return project.value?.control?.label || '请先核对本机项目调度权限。'
  }
  if (!project.value.control.holderId) return '请先在项目中派工，取得本机调度权。'
  return ''
})
const path = ref('')
const invalid = computed(() => pathError(path.value))
const source = shallowRef<PatchSelection>()
const history = shallowRef<PatchSummary[]>()
const item = shallowRef<PatchReview>()
const reference = shallowRef<PatchReview>()
const evidence = ref('')
const confirming = ref(false)
const checked = ref(false)
const needsRefresh = ref(false)
const disabled = computed(() => busy.value || !!blocked.value)
function closeDialog() {
  confirming.value = false
  checked.value = false
}
function reset() {
  closeDialog()
  reference.value = item.value = source.value = history.value = undefined
  error.value = evidence.value = ''
  needsRefresh.value = false
}
watch(conversationId, () => { reset(); path.value = '' })
watch(room, current => { if (!current) conversationId.value = '' })
watch(blocked, reason => { if (reason) closeDialog() })

// An owner can still inspect and revoke a grant while dispatch is paused.
const canManage = computed(() => !!room.value && !!props.state.session && !props.state.session.locked &&
  props.state.online && !props.workspaceChanged)
const canAuthorize = computed(() => {
  const control = project.value?.control
  return canManage.value && !blocked.value && !!props.settings.workspace && !!control?.canCaptureWorkspace &&
    control.holderId === props.state.session?.deviceId && !control.paused && !control.pending && !control.transfer
})
const managing = ref(false)
const grant = shallowRef<PatchGrant | null>(null)
const grantRequest = operationId()
const replacement = computed(() => canAuthorize.value && !needsRefresh.value && item.value?.status === 'review' &&
  coversFile(grant.value, item.value.path) ? grant.value : null)
watch([conversationId, canManage, canAuthorize, () => room.value?.title, () => props.state.session?.deviceId], () => {
  grant.value = null
  managing.value = false
  success.value = ''
  grantRequest.clear()
})
watch(item, current => {
  if (current?.status === 'review' && canAuthorize.value) void loadGrant()
})
function loadGrant(open = false) {
  if (!canManage.value || busy.value) return
  const id = conversationId.value
  grant.value = null
  return run('patch.grant', { conversationId: id }, result => {
    if (id !== conversationId.value || !canManage.value) return
    grant.value = asGrant(result)
    managing.value = open
  })
}
function closeGrant() {
  managing.value = false
  if (error.value) grant.value = null
}
function saveGrant(directory?: string, type?: PatchGrant['type']) {
  const current = grant.value
  if (!managing.value || !canManage.value || (!current && (!canAuthorize.value || !directory || !type))) return
  const input = current ? { conversationId: conversationId.value, grantId: current.id }
    : { conversationId: conversationId.value, workspace: props.settings.workspace, directory, type, operation: 'replace', confirmed: true }
  const action = current ? 'patch.revoke' : 'patch.preauthorize'
  return run(action, { ...input, requestId: grantRequest.for(input) }, result => {
    if (!managing.value) return
    const next = asGrant(result)
    if (current ? next !== null : !next?.available || next.directory !== directory || next.type !== type) {
      throw new Error('尚未核实替换授权结果，请重新查看。')
    }
    grant.value = next
    managing.value = false
    grantRequest.clear()
    notify(next ? '已授权本群在验收时替换指定文本。' : '已撤销替换授权，恢复逐次批准。')
  })
}

function read() {
  if (disabled.value || !path.value || invalid.value) return
  const target = path.value.replaceAll('\\', '/')
  return run('patch.read', { conversationId: conversationId.value, path: target }, result => {
    const data = result as PatchSelection
    if (data?.path !== target || !data.selectionId || !data.version || typeof data.text !== 'string') {
      throw new Error('未读取到指定文件的原稿，请核对路径。')
    }
    const prior = item.value
    reset()
    reference.value = prior
    source.value = data
  })
}
function list() {
  if (disabled.value) return
  return run('patch.list', { conversationId: conversationId.value }, result => {
    if (!Array.isArray(result)) throw new Error('暂时无法读取候选记录。')
    history.value = result
  })
}
function show(result: unknown, expected: Expected) {
  const record = asReview(result, expected)
  const draft = record.id === item.value?.id && record.status === 'review' ? evidence.value : ''
  reset()
  evidence.value = draft
  path.value = record.path
  item.value = record
}
function merge(patches: TextPatch[]) {
  const current = source.value
  if (disabled.value || !current) return
  const { selectionId, version } = current
  return run('patch.merge', { conversationId: conversationId.value, selectionId, version, patches }, result => {
    show(result, { path: current.path, baseVersion: version })
  })
}
async function action(type: 'get' | 'accept' | 'replace' | 'approve' | 'commit' | 'reconcile', record: PatchSummary | undefined = item.value) {
  if (!record || disabled.value || (type !== 'get' && needsRefresh.value)) return
  if (type === 'commit' && (!confirming.value || !checked.value)) return
  const grantId = type === 'replace' ? replacement.value?.id : undefined
  if (type === 'replace' && (!grantId || record !== item.value || !evidence.value.trim())) return
  const command = type === 'replace' ? 'accept' : type
  const input = { conversationId: conversationId.value, id: record.id, version: record.version,
    ...(command === 'accept' ? { evidence: evidence.value.trim() } : {}), ...(grantId && { grantId }) }
  closeDialog()
  await run('patch.' + command, input, result => show(result, grantId ? { ...record, grantId } : record))
  // An unanswered mutation is never a reason to offer an immediate second write.
  if (error.value && item.value) needsRefresh.value = true
  if (grantId && (error.value || item.value?.status === 'accepted')) grant.value = null
}
</script>

<template>
  <details class="mf-box patch-panel">
    <summary class="mf-row">
      <FileDiff :size="18" />
      <strong class="mf-copy">文本合并与正式提交 · 工作簿候选</strong>
      <ChevronDown :size="16" class="expand" />
    </summary>
    <div class="mf-block">
      <div class="mf-line">
        <select v-model="conversationId" aria-label="所属项目或任务群" :disabled="busy || !!source || !!item || !rooms.length">
          <option value="" disabled>选择项目或任务群</option>
          <option v-for="r in rooms" :key="r.id" :value="r.id">{{ names.get(r.id) }}</option>
        </select>
        <button v-if="!source && !item" type="button" class="mf-btn" :disabled="disabled" @click="history ? history = undefined : list()">
          <History :size="15" />{{ history ? '返回文件' : '候选记录' }}
        </button>
        <button v-else-if="item" type="button" class="mf-btn" :disabled="busy" @click="reset">返回文件</button>
        <WorkbookCandidates v-if="canAuthorize && !source && !item" :key="conversationId" :state :settings :command
                            :conversation-id="conversationId" :room="names.get(conversationId) ?? ''" :disabled="busy" />
      </div>
      <p v-if="blocked" class="mf-note" role="status">{{ blocked }}</p>
      <div v-if="canManage" class="mf-line">
        <p v-if="grant" class="mf-note mf-copy">
          {{ grant.available && canAuthorize ? '本群已授权' : '授权暂停' }} · {{ grant.directory }} 下的 .{{ grant.type }} 文件
        </p>
        <p v-else class="mf-note mf-copy">默认逐次批准，可为本群预先授权。</p>
        <button type="button" class="mf-link" aria-haspopup="dialog" :disabled="busy" @click="loadGrant(true)">本群目录替换授权</button>
      </div>
      <GrantSheet v-if="managing" :room="names.get(conversationId) ?? ''" :workspace="settings.workspace"
                  :enabled="canAuthorize" :grant="grant" :busy="busy" :error="error"
                  @close="closeGrant" @authorize="saveGrant" @revoke="saveGrant()" />
      <p v-if="success" class="mf-feedback" role="status">{{ success }}</p>
      <p v-if="source && workspaceChanged" class="mf-warning">保存新目录将丢弃尚未合并的修改。还原目录后可继续编辑。</p>
      <div v-if="source" class="mf-form">
        <details v-if="reference">
          <summary>对照上次修改</summary>
          <Changes :item="reference" />
        </details>
        <PatchEditor :source="source" :busy="busy" :blocked="!!blocked" @merge="merge" @cancel="reset" />
      </div>
      <template v-else-if="item">
        <div class="mf-line">
          <strong>{{ item.path }}</strong>
          <span class="mf-chip" :class="{amber:['conflict','pending','stale'].includes(item.status)}" role="status">{{ statusLabel[item.status] }}</span>
        </div>
        <p v-if="item.message" class="mf-note">{{ item.message }}</p>
        <Changes :key="item.id" :item="item" />
        <p v-if="item.evidence" class="mf-note mf-text">验收依据　{{ item.evidence }}</p>
        <p v-if="item.status === 'delivered'" class="mf-feedback">本机交付回执{{ item.grantId ? '（目录授权）' : '' }}　{{ item.deliveryId }}</p>
        <p v-else-if="needsRefresh" class="mf-note">请先刷新状态，核对上次操作结果。</p>
        <template v-else-if="item.status === 'review'">
          <label>验收依据
            <textarea v-model="evidence" maxlength="2000" rows="2" autocomplete="off" spellcheck="false" :disabled="disabled"
                      placeholder="请写明如何核对合稿内容、数据口径和验收要求"></textarea>
          </label>
          <p v-if="replacement" class="mf-note mf-text">选择“验收并替换原文件”将立即写入本机文件。<br>{{ displayDirectory(settings.workspace, item.path) }}</p>
          <p v-else-if="grant" class="mf-note">本稿无法使用目录授权，验收后需逐次批准。</p>
        </template>
        <p v-else-if="item.status === 'accepted'" class="mf-note">还需单独批准本次替换。正式提交前不会改动原文件。</p>
        <p v-else-if="item.status === 'pending'" class="mf-note">上一次提交结果待核对。请勿重复写入。</p>
        <p v-else-if="item.status === 'conflict' || item.status === 'stale'" class="mf-note">请重新选取修改范围并验收新候选稿。提交时会再次核对授权。</p>
        <div class="mf-buttons">
          <button type="button" class="mf-link" :disabled="disabled" @click="action('get')">刷新状态</button>
          <template v-if="!needsRefresh">
            <template v-if="item.status === 'review'">
              <button type="button" class="mf-btn" :class="{ primary: !replacement }" :disabled="disabled || !evidence.trim()"
                      @click="action('accept')">{{ replacement ? '仅验收' : '验收通过' }}</button>
              <button v-if="replacement" type="button" class="mf-btn primary danger" :disabled="disabled || !evidence.trim()"
                      @click="action('replace')">验收并替换原文件</button>
            </template>
            <button v-else-if="item.status === 'accepted'" type="button" class="mf-btn primary" :disabled="disabled" @click="action('approve')">授权本次替换</button>
            <button v-else-if="item.status === 'approved'" type="button" class="mf-btn primary" :disabled="disabled" @click="confirming = true">正式提交</button>
            <button v-else-if="item.status === 'pending'" type="button" class="mf-btn" :disabled="disabled" @click="action('reconcile')">核对原回执</button>
            <button v-else-if="item.status !== 'delivered'" type="button" class="mf-btn" :disabled="disabled" @click="read">读取最新原稿</button>
          </template>
        </div>
        <Sheet v-if="confirming && item.status === 'approved'" title="确认正式提交" @close="closeDialog">
          <p>将用候选稿替换本机文件。若原稿已经变化，需重新核对和验收。</p>
          <div class="mf-preview">
            <p>{{ names.get(conversationId) }} · {{ item.version.slice(0, 10) }}</p>
            <p>{{ settings.workspace }}</p>
            <strong>{{ item.path }}</strong>
          </div>
          <label class="mf-check"><input v-model="checked" type="checkbox">我已核对目录、文件名和候选稿内容</label>
          <template #actions>
            <button type="button" class="mf-btn" @click="closeDialog">取消</button>
            <button type="button" class="mf-btn primary danger" :disabled="disabled || !checked" @click="action('commit')">确认替换原文件</button>
          </template>
        </Sheet>
      </template>
      <template v-else-if="history">
        <p v-if="!history.length" class="mf-note">这个项目暂无候选记录。</p>
        <div v-for="row in history" :key="row.id" class="mf-line">
          <div class="mf-copy">
            <strong>{{ row.path }}</strong>
            <p>{{ new Date(row.createdAt).toLocaleString('zh-CN') }} · {{ statusLabel[row.status] }} · {{ row.version.slice(0, 10) }}</p>
          </div>
          <button type="button" class="mf-btn" :disabled="disabled" @click="action('get', row)">查看差异</button>
        </div>
      </template>
      <template v-else-if="!blocked">
        <div class="mf-controls">
          <input v-model="path" aria-label="工作区相对路径" autocomplete="off" spellcheck="false" maxlength="4096"
                 placeholder="相对路径，例如 周报/进展.md" :disabled="busy" @keydown.enter.prevent="read">
          <button type="button" class="mf-btn" :disabled="busy || !path || !!invalid" @click="read">读取原稿</button>
        </div>
        <p class="mf-note">{{ invalid || '从上方目录读取已有文件。支持 512 KiB 以内的 UTF-8 文本（.md、.txt）。' }}</p>
      </template>
      <p v-if="busy" role="status" class="mf-note">处理中…</p>
      <p v-if="error && !managing" role="alert" class="mf-warning">{{ error }}</p>
    </div>
  </details>
</template>

<style scoped>
.patch-panel { margin-top: 13px; }
.patch-panel > summary { padding-block: 11px; }
.patch-panel > summary .expand { display: block; }
.patch-panel[open] .expand { transform: rotate(180deg); }
.patch-panel select { flex: 1; }
.patch-panel .mf-line > button { flex-shrink: 0; }
</style>
