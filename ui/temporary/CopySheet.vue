<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { ChevronRight, FilePlus2 } from 'lucide-vue-next'
import type { CopyPageItem, CopyRef, CopyResult, CopyRetention } from './index.ts'
import RetentionEditor from './RetentionEditor.vue'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { dateLabel, timeOfDay } from '../view.ts'
import { affectedLines, lines, pathError, sourceName, statusText, type CopyContext, type Coverage } from './index.ts'

const props = defineProps<{context:CopyContext}>()
const emit = defineEmits<{close:[]}>()
const { command, notify } = useDesk()
const { scope, account, workspace } = props.context
const op = operationId()
const mode = ref<'list'|'capture'|'read'>('list')
const busy = ref(false)
const error = ref('')
const path = ref('')
const from = ref<number|''>('')
const to = ref<number|''>('')
const confirmed = ref(false)
const page = shallowRef<{items:CopyPageItem[],next?:string,retention?:CopyRetention}>()
const savingRetention = ref(false)
const cursors = ref<string[]>([])
const detail = shallowRef<CopyResult>()
const coverage = shallowRef<Coverage>()
const original = ref('')
interface RemovalPlan { token:string, id:string, version:string, sourceId:string, from:number, to:number }
const removal = shallowRef<RemovalPlan & { deadline:number }>()
const expiredPreview = '移除预览已过期，请返回列表，重新打开这条副本并核对。'
const approveRemoval = ref(false)
const removing = ref(false)
const removable = computed(() => {
  const copy = detail.value
  const item = copy?.ref
  if (mode.value==='read' && item?.source==='tool' && item.sync==='text' && item.range?.unit==='line' &&
    (copy?.status==='local' || copy?.status==='synced') && copy.coverage==='complete' &&
    typeof copy.text==='string' && copy.text.trim()) return item
})
const range = computed(() => {
  if (from.value && to.value && Number.isSafeInteger(from.value) && Number.isSafeInteger(to.value) &&
    from.value>=1 && to.value>=from.value) return {from:from.value,to:to.value}
})
const originalRange = computed(()=>!!range.value && range.value.from===removable.value?.range?.from &&
  range.value.to===removable.value?.range?.to)
const invalid = computed(()=>pathError(path.value))
const ready = computed(()=>!!workspace && !!range.value && !!path.value && !invalid.value)
watch([path,from,to], () => { confirmed.value = false; coverage.value = undefined })

let live = true
let timer: number | undefined
function cancelRemoval() {
  removal.value = undefined
  approveRemoval.value = false
}
function clear() {
  window.clearTimeout(timer)
  cancelRemoval()
  page.value = detail.value = coverage.value = undefined
  error.value = original.value = path.value = ''
  from.value = to.value = ''
  confirmed.value = false
  op.clear()
}
function close() { live = false; clear(); emit('close') }
function hide() { if (document.hidden) close() }
function onWindowBlur() { if (mode.value==='read') close() }
onMounted(() => {
  window.addEventListener('offline',close)
  window.addEventListener('blur',onWindowBlur)
  document.addEventListener('visibilitychange',hide)
  watch(removal,(plan,_,onCleanup) => {
    if (!plan) return
    const timeout = window.setTimeout(() => {
      if (!live || removal.value!==plan) return
      clear()
      error.value = expiredPreview
    },Math.max(0,plan.deadline-Date.now()))
    onCleanup(()=>window.clearTimeout(timeout))
  })
  void list()
})
onBeforeUnmount(() => {
  live = false
  clear()
  window.removeEventListener('offline',close)
  window.removeEventListener('blur',onWindowBlur)
  document.removeEventListener('visibilitychange',hide)
})
function checkRef(item:CopyRef, expected?:CopyRef) {
  if (!item?.id || !item.taskId || !item.sourceId || !item.version || item.accountId!==account ||
    item.actorId!==scope.actorId || (expected && (item.id!==expected.id || item.taskId!==expected.taskId ||
    item.version!==expected.version || item.sourceId!==expected.sourceId || item.range?.unit!==expected.range?.unit ||
    item.range?.from!==expected.range?.from || item.range?.to!==expected.range?.to))) throw new Error('副本与当前任务或版本不符')
  if (item.expiresAt!==undefined && item.expiresAt<=Date.now()) throw new Error(statusText.expired)
}
function expireAt(at:number) {
  if (!Number.isFinite(at)) return
  if (at<=Date.now()) return close()
  timer = window.setTimeout(()=>expireAt(at),Math.min(at-Date.now(),2_147_483_647))
}
async function run(action:()=>Promise<void>) {
  if (busy.value || !live) return
  busy.value = true
  error.value = ''
  try { await action() }
  catch (e) {
    if (mode.value!=='capture') clear()
    error.value = errorText(e)
  } finally { busy.value = false }
}
function list(after:string[] = []) {
  return run(async () => {
    clear()
    mode.value = 'list'
    const result = await command('temporary.page',{...scope,limit:6,after:after.at(-1),withRetention:true}) as typeof page.value
    if (!live) return
    if (!Array.isArray(result?.items)) throw new Error('未取得副本列表')
    for (const item of result.items) checkRef(item)
    page.value = result
    cursors.value = after
    expireAt(Math.min(...result.items.map(row=>row.expiresAt ?? Infinity)))
  })
}
async function saveRetention(days:number|null) {
  const policy = page.value?.retention
  if (!policy || mode.value!=='list' || busy.value || !live) return
  let saved = false
  await run(async () => {
    const input = {...scope,days,expected:policy.expected,confirmed:true}
    clear()
    savingRetention.value = true
    try {
      const receipt = await command('temporary.retention',input) as typeof scope & {days:number|null,expiresAt?:number}
      if (!live) return
      const expiresAt = policy.endedAt === undefined || days === null ? undefined : policy.endedAt+days*86_400_000
      if (receipt?.conversationId!==scope.conversationId || receipt.taskId!==scope.taskId ||
        receipt.actorId!==scope.actorId || receipt.days!==days || receipt.expiresAt!==expiresAt) {
        throw new Error('未收到匹配的保留期回执')
      }
      saved = true
    } catch (e) {
      throw new Error(errorText(e)+'。请刷新副本列表核对结果。')
    } finally { savingRetention.value = false }
  })
  if (live && saved) {
    notify('已在本机更新本任务的副本保留期，离线设备待同步。')
    await list()
  }
}
async function read(item:CopyRef) {
  clear()
  mode.value = 'read'
  checkRef(item)
  const result = await command('temporary.read',{...scope,id:item.id,version:item.version}) as CopyResult
  if (!live) return
  if (!result?.ref) throw new Error(statusText[result?.status] || statusText.unavailable)
  checkRef(result.ref,item)
  if (result.ref.range?.unit==='line') {
    from.value = result.ref.range.from
    to.value = result.ref.range.to
  }
  detail.value = result
  expireAt(result.ref.expiresAt ?? Infinity)
}
function capture() {
  if (mode.value!=='capture' || !ready.value || !confirmed.value || !range.value) return
  const input = {...scope,path:path.value.replaceAll('\\','/'),...range.value,confirmed:true}
  return run(async () => {
    const item = await command('temporary.capture',{...input,requestId:op.for(input)}) as CopyRef
    if (!live) return
    if (item?.range?.unit!=='line' || item.range.from!==input.from || item.range.to!==input.to) {
      throw new Error('未收到所选行的副本引用，请先核对列表')
    }
    if (!document.hasFocus()) return close()
    cursors.value = []
    await read(item)
  })
}
function checkCoverage() {
  const item = detail.value?.ref
  if (item?.range?.unit!=='line' || !range.value) return
  const input = {...scope,sourceId:item.sourceId,version:item.version,...range.value}
  return run(async () => {
    coverage.value = undefined
    const result = await command('temporary.coverage',input) as Coverage
    if (!live) return
    checkRef(item)
    if (result?.sourceId!==item.sourceId || result.version!==item.version || result.requested?.unit!=='line' ||
      result.requested.from!==input.from || result.requested.to!==input.to || !Array.isArray(result.missing) ||
      result.complete!==(result.missing.length===0)) throw new Error('无法核实该版本的文字范围')
    coverage.value = result
  })
}
function checkOriginal() {
  const item = detail.value?.ref
  if (!item) return
  return run(async () => {
    const result = await command('temporary.read',{...scope,id:item.id,version:item.version,needOriginal:true}) as CopyResult
    if (!live) return
    if (!result?.ref || !['needs-original','original'].includes(result.status)) throw new Error(statusText[result?.status] || statusText.unavailable)
    checkRef(result.ref,item)
    original.value = statusText[result.status]
  })
}
function checkRemoval(item:CopyRef, plan:RemovalPlan) {
  checkRef(item)
  if (removable.value!==item || !originalRange.value || typeof plan?.token!=='string' || !plan.token.trim() ||
      plan.id!==item.id || plan.version!==item.version || plan.sourceId!==item.sourceId ||
      plan.from!==item.range?.from || plan.to!==item.range?.to) throw new Error('临时副本或范围已变化，请重新核对')
}
function previewRemoval() {
  const item = removable.value
  if (!item || !originalRange.value || removal.value) return
  return run(async () => {
    checkRef(item)
    // The host issues a five-minute token without a timestamp. Include request latency in our limit.
    const deadline = Math.min(Date.now()+300_000,item.expiresAt ?? Infinity)
    const plan = await command('control.previewTemporaryRemoval',{...scope,id:item.id,version:item.version}) as RemovalPlan
    if (!live) return
    checkRemoval(item,plan)
    if (Date.now()>=deadline) throw new Error(expiredPreview)
    approveRemoval.value = false
    removal.value = {...plan,deadline}
  })
}
async function removeCopy() {
  const item = removable.value
  const plan = removal.value
  if (!item || !plan || !approveRemoval.value || busy.value || !live) return
  let removed = false
  await run(async () => {
    checkRemoval(item,plan)
    if (Date.now()>=plan.deadline) throw new Error(expiredPreview)
    const input = {...scope,id:item.id,version:item.version,token:plan.token,confirmed:true}
    const requestId = op.for(input)
    // An unanswered removal can already have committed. Never redisplay the old excerpt or retry it.
    clear()
    mode.value = 'list'
    cursors.value = []
    removing.value = true
    try {
      const receipt = await command('control.removeTemporary',{...input,requestId}) as {
        removed:boolean, id:string, version:string
      }
      if (!live) return
      if (receipt?.removed!==true || receipt.id!==item.id || receipt.version!==item.version) {
        throw new Error('未收到匹配的移除回执')
      }
      removed = true
    } catch (e) {
      throw new Error(errorText(e)+'。请刷新副本列表核对结果。')
    } finally { removing.value = false }
  })
  if (live && removed) {
    notify('本机已移除这条临时副本，离线设备待同步。')
    await list()
  }
}
</script>

<template>
  <Sheet :title="removal?'核对移除范围':'临时副本'" :width="540" :busy="removing || savingRetention || (mode==='capture' && busy)" @close="close">
    <div class="m-form">
      <p class="m-wrap"><strong>{{ context.title }}</strong> · {{ context.actor }}</p>
      <template v-if="mode==='list'">
        <RetentionEditor v-if="page?.retention" :key="page.retention.expected" :policy="page.retention"
          :busy="busy" @save="saveRetention"/>
        <div v-if="page" class="copies">
          <p v-if="!page.items.length" class="m-muted">当前任务暂无可查看的临时副本。</p>
          <button v-for="item in page.items" :key="item.id" type="button" class="copy m-row" :disabled="busy" @click="run(()=>read(item))">
            <span class="m-grow">
              <strong class="m-wrap">{{ sourceName(item) }}</strong>
              <small v-if="item.range?.unit==='line'" class="m-muted m-wrap">副本短号 {{ item.id.slice(0,12) }}</small>
              <small class="m-muted m-wrap">{{ dateLabel(item.createdAt) }} {{ timeOfDay(item.createdAt) }} · 版本 {{ item.version.slice(0,12) }}</small>
            </span>
            <span class="m-tag">{{ item.coverage==='partial'?'部分受限':statusText[item.status] }}</span>
            <ChevronRight :size="15"/>
          </button>
          <div v-if="page.next || cursors.length" class="m-row pager">
            <button class="m-text" :disabled="busy || !cursors.length" @click="list(cursors.slice(0,-1))">上一页</button>
            <span class="m-muted">第 {{ cursors.length+1 }} 页</span>
            <button class="m-text" :disabled="busy || !page.next" @click="page.next && list([...cursors,page.next])">下一页</button>
          </div>
        </div>
        <p class="m-muted">工作区原文件不会随副本上传。</p>
      </template>
      <template v-if="mode==='capture'">
        <label class="m-label">工作区相对路径
          <span class="m-muted m-wrap">{{ workspace }}</span>
          <input v-model="path" class="m-input" :disabled="busy" autocomplete="off" spellcheck="false" maxlength="4096"
            placeholder="例如 月报/统计表.csv" aria-label="工作区相对路径">
        </label>
        <p v-if="invalid" class="m-error">{{ invalid }}</p>
        <p v-else class="m-muted">仅支持 UTF-8 的 TXT、Markdown 或 CSV 文件，最大 512 KiB，不能使用链接。</p>
      </template>
      <template v-if="mode==='read' && detail?.ref">
        <div class="m-wrap">
          <strong>{{ sourceName(detail.ref) }}</strong> · {{ statusText[detail.status] }}
          <p v-if="detail.ref.range?.unit==='line'" class="m-muted">副本短号 {{ detail.ref.id.slice(0,12) }}</p>
          <p class="m-muted">版本 {{ detail.ref.version }}</p>
          <p v-if="detail.ref.expiresAt" class="m-muted">{{ new Date(detail.ref.expiresAt).toLocaleString('zh-CN') }} 到期</p>
        </div>
        <p v-if="detail.coverage==='partial'" class="m-tip">{{ affectedLines(detail) }}部分内容已隐去，无法确认所选文字完整。</p>
        <p v-if="['local','synced'].includes(detail.status) && (detail.coverage==='complete' || detail.coverage==='partial') && typeof detail.text==='string'"
          tabindex="0" class="excerpt m-wrap" aria-label="副本文字">{{ detail.text }}</p>
        <p v-else class="m-tip">此引用没有可读取的正文。</p>
      </template>
      <template v-if="removal">
        <p class="m-muted">请在 {{ new Date(removal.deadline).toLocaleString('zh-CN') }} 前确认（最长 5 分钟）。过期后请从列表重新打开这条副本。</p>
        <p class="m-tip">移除后，本任务将停止访问和同步这条摘录。离线设备下次同步时才会处理，无法保证所有存储介质上的数据都已擦除。</p>
        <p class="m-muted">工作区原文件、其他独立副本、聊天记录、正式成果和长期记忆均保留。</p>
        <label class="m-check">
          <input type="checkbox" v-model="approveRemoval" :disabled="busy">
          <span class="m-wrap">我已核对上方版本和正文，确认只移除本任务中{{ lines(removal) }}的这条临时副本（短号 {{ removal.id.slice(0,12) }}）。</span>
        </label>
      </template>
      <template v-else-if="mode==='capture' || detail?.ref?.range?.unit==='line'">
        <div class="m-row">
          <label class="m-label m-grow">起始行<input class="m-input" type="number" inputmode="numeric" min="1" v-model.number="from" :disabled="busy"></label>
          <label class="m-label m-grow">结束行<input class="m-input" type="number" inputmode="numeric" min="1" v-model.number="to" :disabled="busy"></label>
        </div>
        <p v-if="!range" class="m-muted">行号从 1 开始，包含首尾两行，结束行不能小于起始行。</p>
        <template v-if="mode==='capture'">
          <p class="m-tip">本机会检查整份文件中的敏感内容。仅同步所选范围内获准的文字、行号和版本引用，原文件不上传。</p>
          <label class="m-check">
            <input type="checkbox" v-model="confirmed" :disabled="busy || !ready">
            <span class="m-wrap">确认将{{ ready && range?'「'+path+'」'+lines(range):'所选文字' }}保存为本任务的临时副本</span>
          </label>
        </template>
        <template v-else>
          <div class="m-end">
            <button class="m-text" :disabled="busy" @click="checkOriginal">核对原件</button>
            <button class="m-btn" :disabled="!range || busy" @click="checkCoverage">核对文字范围</button>
          </div>
          <p v-if="coverage" :class="coverage.complete?'m-muted':'m-tip'" role="status">{{ coverage.complete?'该版本已覆盖'+lines(coverage.requested):'该版本缺失或受限的范围为'+coverage.missing.map(lines).join('、') }}。</p>
          <p v-if="original" class="m-tip" role="status">{{ original }}。</p>
          <p v-if="removable && !originalRange" class="m-muted">移除仅适用于整条摘录，请先将行号改回{{ lines(removable.range!) }}。</p>
        </template>
      </template>
      <p v-if="busy" class="m-muted" role="status">{{ removing?'正在移除临时副本…':'正在核对…' }}</p>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
    </div>
    <template #footer>
      <div v-if="removal" class="m-end">
        <button type="button" class="m-btn" :disabled="busy" @click="cancelRemoval">取消移除</button>
        <button type="button" class="m-danger" :disabled="busy || !approveRemoval || !originalRange" @click="removeCopy">确认移除</button>
      </div>
      <div v-else class="m-end">
        <button v-if="removable" type="button" class="m-text danger" :disabled="busy || !originalRange" @click="previewRemoval">移除这条临时副本</button>
        <button class="m-btn" :disabled="busy" @click="list(mode==='read'?cursors:[])">{{ mode==='list'?'刷新':'返回列表' }}</button>
        <button v-if="mode==='list' && workspace && page" class="m-primary" :disabled="busy" @click="clear(); mode='capture'">
          <FilePlus2 :size="16"/>从工作区添加
        </button>
        <button v-if="mode==='capture'" class="m-primary" :disabled="busy || !confirmed || !ready" @click="capture">保存副本</button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.copy { width:100%; text-align:left; padding:10px 4px; border-bottom:1px solid var(--line); }
.copy:hover { background:var(--soft); }
.copy small { display:block; margin-top:4px; }
.pager { justify-content:space-between; margin-top:10px; }
.excerpt { max-height:34vh; overflow:auto; padding:12px; background:var(--soft); border-radius:8px; }
.m-check { align-items:flex-start; }
.m-check input { margin-top:2px; }
</style>
