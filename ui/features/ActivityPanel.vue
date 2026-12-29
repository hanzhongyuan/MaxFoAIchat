<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { key } from '../desk.ts'
import AgentTasks from './AgentTasks.vue'
import { ChevronDown, ChevronLeft, ChevronRight, ClipboardList, Download, RefreshCw, Search } from 'lucide-vue-next'
import type { AppState } from '../../src/shared/api.ts'
import { useAction, type FeatureProps } from './actions.ts'

const props = defineProps<FeatureProps>()
const desk = inject(key, null)
const showTasks = ref(false)
const { busy, error, run } = useAction(props)
const query = ref('')
const expanded = ref(false)
const fields = [
  ['project','项目'], ['task','任务'], ['actor','执行者'], ['action','操作'], ['status','状态'],
] as const
const emptyFilters = { project:'', task:'', actor:'', action:'', status:'' }
const filters = ref({ ...emptyFilters })
const times = [['from','开始时间（UTC）'], ['to','结束时间（UTC）']] as const
type TimeField = typeof times[number][0]
const bounds = ref<Partial<Record<TimeField,number>>>({})
const timeReset = ref(0)
function readTime(key:TimeField, event:Event) {
  const input = event.target as HTMLInputElement
  // datetime-local uses UTC for valueAsNumber. A partially typed date also has an empty value.
  if (!input.value && !input.validity.badInput) delete bounds.value[key]
  else bounds.value[key] = input.valueAsNumber
}
function clearExact() {
  filters.value = { ...emptyFilters }
  bounds.value = {}
  timeReset.value++
}
const exact = computed(() => {
  const input: Partial<typeof emptyFilters> = {}
  for (const [key] of fields) {
    const value = filters.value[key].trim()
    if (value) input[key] = value
  }
  return { ...input, ...bounds.value }
})
const activeCount = computed(() => Object.keys(exact.value).length)
const criteria = computed(() => ({ query:query.value.trim(), ...exact.value }))
const rangeError = computed(() => {
  const { from, to } = exact.value
  if ([from,to].some(value => value !== undefined && !Number.isSafeInteger(value))) return '请输入有效的 UTC 时间'
  if ((from ?? 0) < 0 || (to ?? 0) < 0) return '时间不能早于 1970 年 1 月 1 日（UTC）'
  return from !== undefined && to !== undefined && from > to ? '开始时间不能晚于结束时间' : ''
})
const offset = ref(0)
const total = ref(0)
const records = ref<AppState['records']>([])
const loading = ref(false)
const limit = 50
const rows = computed(() => records.value.map(item => ({...item,time:new Date(item.at).toISOString()})))
const canDownload = computed(() => !rangeError.value && !loading.value && !busy.value && rows.value.length > 0)
let revision = 0
let timer: number | undefined
function request(next: number, delay=0) {
  const generation = ++revision
  const input = { ...criteria.value, offset:Math.max(0,next), limit }
  window.clearTimeout(timer)
  error.value = ''
  if (rangeError.value) { loading.value = false; return }
  loading.value = true
  timer = window.setTimeout(async () => {
    try {
      const value = await props.command('records.list',input)
      if (generation !== revision) return
      if (!value || typeof value !== 'object' || !('rows' in value) || !Array.isArray(value.rows)
        || !('total' in value) || typeof value.total !== 'number' || !Number.isSafeInteger(value.total) || value.total < 0) {
        throw new Error('未收到可用的工作记录')
      }
      if (input.offset > 0 && value.total <= input.offset) { request(0); return }
      records.value = value.rows
      total.value = value.total
      offset.value = input.offset
    } catch (e) {
      if (generation !== revision) return
      records.value = []
      total.value = 0
      error.value = e instanceof Error ? e.message : '加载失败，请刷新重试'
    } finally {
      if (generation === revision) loading.value = false
    }
  }, delay)
}
watch(criteria, () => {
  offset.value = 0
  total.value = 0
  records.value = []
  request(0,230)
})
request(0)
onBeforeUnmount(() => {
  window.clearTimeout(timer)
  revision++
})
async function download() {
  if (!canDownload.value) return
  await run('records.export', criteria.value, response => {
    if (typeof response !== 'string') throw new Error('没有收到可导出的 CSV 文件')
    const blob = new Blob([response], {type:'text/csv;charset=utf-8'})
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = '工作记录-' + new Date().toISOString().slice(0,10) + '.csv'
    document.body.append(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
  })
}
</script>

<template>
  <div class="mf-stack">
    <section v-if="desk">
      <button type="button" class="mf-btn" data-setting="agent-tasks" :aria-expanded="showTasks" @click="showTasks = !showTasks">
        <ChevronDown v-if="showTasks" :size="16"/><ChevronRight v-else :size="16"/>按智能体查看任务与上下文
      </button>
      <AgentTasks v-if="showTasks" v-bind="props"/>
    </section>
    <p class="mf-note">导出时重新核对权限，保留全部匹配的摘要。CSV 仅含时间、项目、任务、操作和状态，不包含聊天正文、工具参数或凭据。</p>
    <form class="mf-form" @submit.prevent="request(0)">
      <div class="mf-controls">
        <label class="mf-find"><Search :size="16" /><input v-model="query" type="search" :disabled="busy" maxlength="256" placeholder="按日期、项目、任务、执行者、操作或状态筛选" aria-label="筛选工作记录"></label>
        <button class="mf-icon" type="submit" aria-label="刷新工作记录" :disabled="busy || loading || !!rangeError" title="刷新工作记录"><RefreshCw :size="16" /></button>
        <button class="mf-btn" type="button" :disabled="!canDownload" @click="download"><Download :size="15" />{{ busy ? '导出中…' : '导出 CSV' }}</button>
      </div>
      <div class="mf-line">
        <div class="mf-controls">
          <button class="mf-link" type="button" :aria-expanded="expanded" aria-controls="record-filters" @click="expanded = !expanded">
            <ChevronDown v-if="expanded" :size="15" /><ChevronRight v-else :size="15" />精确筛选
          </button>
          <span v-if="activeCount" class="mf-chip">已选 {{ activeCount }} 项</span>
        </div>
        <button v-if="activeCount" class="mf-link" type="button" :disabled="busy" @click="clearExact">清除精确筛选</button>
      </div>
      <div v-show="expanded" id="record-filters" class="mf-block record-filters">
        <p class="mf-note">各项与搜索词同时生效。文字需完整匹配，时间范围包含起止时刻。</p>
        <div class="mf-columns record-fields">
          <label v-for="[key,label] in fields" :key="key">{{ label }}
            <input v-model="filters[key]" type="text" maxlength="256" :disabled="busy">
          </label>
        </div>
        <div :key="timeReset" class="mf-columns record-dates">
          <label v-for="[key,label] in times" :key="key">{{ label }}
            <input type="datetime-local" min="1970-01-01T00:00" step="0.001" :disabled="busy"
                   @input="readTime(key,$event)" @keyup="readTime(key,$event)" @blur="readTime(key,$event)">
          </label>
        </div>
      </div>
    </form>
    <p v-if="rangeError || error" class="mf-warning" role="alert">{{ rangeError || error }}</p>
    <p v-if="loading" class="mf-note" role="status">正在读取工作记录…</p>
    <template v-else-if="rows.length">
      <div class="mf-line">
        <span class="mf-note">第 {{ offset + 1 }}–{{ offset + rows.length }} 条，共 {{ total }} 条</span>
        <div v-if="total > limit" class="mf-buttons">
          <button class="mf-icon" aria-label="上一页" :disabled="busy || offset === 0" @click="request(offset-limit)"><ChevronLeft :size="18" /></button>
          <button class="mf-icon" aria-label="下一页" :disabled="busy || offset + rows.length >= total" @click="request(offset+limit)"><ChevronRight :size="18" /></button>
        </div>
      </div>
      <div class="mf-records">
        <table aria-label="操作摘要">
          <thead><tr><th>时间（UTC）</th><th>项目</th><th>任务</th><th>执行者</th><th>操作</th><th>状态</th></tr></thead>
          <tbody>
            <tr v-for="(row,i) of rows" :key="i">
              <td><time :datetime="row.time">{{ row.time.slice(0,10) }}<br>{{ row.time.slice(11,23) }}</time></td>
              <td>{{ row.project || '—' }}</td><td>{{ row.task || '—' }}</td><td>{{ row.actor || '—' }}</td><td>{{ row.action }}</td><td>{{ row.status }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <div v-else-if="!rangeError && !error" class="mf-empty">
      <ClipboardList :size="33" />
      <h3>{{ criteria.query || activeCount ? '没有匹配的记录' : '还没有工作记录' }}</h3>
    </div>
  </div>
</template>

<style scoped>
.record-filters { border-radius: 12px; background: var(--soft); }
.record-fields { grid-template-columns: repeat(auto-fit,minmax(min(100%,8.5rem),1fr)); }
.record-dates { grid-template-columns: repeat(auto-fit,minmax(min(100%,18rem),1fr)); }
</style>
