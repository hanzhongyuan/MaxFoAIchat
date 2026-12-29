<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { CheckCircle2, Circle, CircleX, Download, FileCode2, RefreshCw, Search, Upload, X } from 'lucide-vue-next'
import type { HarnessRecord, HarnessRow, HarnessSource, HarnessView } from '../../src/shared/harness-parts.ts'
import { useAction, type FeatureProps } from '../features/actions.ts'
import type { SettingLink } from '../features/setting-directory.ts'
import Sheet from '../features/Sheet.vue'
import { partFlows } from './flows.ts'
import FlowDiagram from './FlowDiagram.vue'

const props = defineProps<FeatureProps & { jump?: SettingLink }>()
const { run, busy, error } = useAction(props)
const view = shallowRef<HarnessView>()
const tabs = { setup:'替换与测试', flow:'流程图', records:'操作记录' }
const actions = { test:'测试', install:'替换', restore:'恢复内置', undo:'撤销变更', startup:'启动验证' }
const tab = ref<keyof typeof tabs>('setup')
const name = ref('AgentLoop')
const query = ref('')
const group = ref('')
const showAll = ref(false)
const chosen = shallowRef<HarnessSource>()
const source = shallowRef<HarnessSource>()
const input = ref<HTMLInputElement>()
const catalog = ref<HTMLElement>()
const resultBox = ref<HTMLElement>()
const reading = ref(false)
const testing = ref(false)
const locked = computed(() => busy.value || reading.value)
const detail = ref<HTMLElement>()
const rows = computed(() => (view.value?.rows ?? []).toSorted((a,b) =>
  Number(b.name === 'AgentLoop') - Number(a.name === 'AgentLoop') ||
  category(a.name).localeCompare(category(b.name), 'zh-CN') || a.name.localeCompare(b.name)))
const row = computed(() => rows.value.find(r => r.name === name.value))
const title = (key:string) => partFlows[key]?.[0] ?? key
const category = (key:string) => partFlows[key]?.[1] ?? '其他'
const categories = computed(() => Array.from(new Set(rows.value.map(r => category(r.name)))))
const normalize = (s:string) => s.normalize('NFKC').trim().toLowerCase()
const matches = computed(() => {
  const words = normalize(query.value).split(/\s+/)
  return rows.value.filter(r => {
    if (group.value && category(r.name) !== group.value) return false
    const text = normalize([title(r.name), category(r.name), r.name, r.active?.file, r.pending?.file,
      r.blocked ? '复测失败' : r.pending !== undefined ? '待重启' : '', r.active ? '自定义' : '内置'].join(' '))
    return words.every(word => text.includes(word))
  })
})
const records = computed(() => view.value?.history.filter(item => item.name === name.value) ?? [])
const history = computed(() => showAll.value ? view.value?.history : records.value)
const latest = computed<HarnessRecord | undefined>(() => records.value[0])
const stamp = (time:number) => new Date(time).toLocaleString('zh-CN', {hour12:false})
const status = (r:HarnessRow) => r.blocked ? '复测失败' : r.pending !== undefined ? '待重启' : r.active ? '自定义' : '内置'
watch([query, group], () => catalog.value?.scrollTo(0, 0))
watch(() => props.jump, jump => {
  tab.value = jump?.key === 'flow' || jump?.key === 'records' ? jump.key : 'setup'
  showAll.value = tab.value === 'records'
}, { immediate:true })

function refresh() {
  return run('harness.list', {}, result => {
    view.value = result as HarnessView
    if (!row.value && rows.value.length) name.value = rows.value[0].name
  })
}
onMounted(refresh)
function select(key:string, linked = false) {
  if (locked.value) return
  if (linked) { group.value = ''; query.value = '' }
  if (name.value !== key) {
    name.value = key
    chosen.value = undefined
    error.value = ''
  }
  showAll.value = false
  void nextTick(() => {
    if (linked) catalog.value?.querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest'})
    else detail.value?.scrollIntoView({block:'nearest'})
  })
}
async function upload(event:Event) {
  const field = event.target as HTMLInputElement
  const file = field.files?.[0]
  field.value = ''
  if (!file || locked.value) return
  chosen.value = undefined
  error.value = ''
  reading.value = true
  try {
    if (!/\.(?:ts|mts|mjs|js)$/.test(file.name)) throw new Error()
    const content = await file.text()
    if (!content.trim()) throw new Error()
    chosen.value = {file:file.name, source:content}
  } catch { error.value = '请选择非空的 .ts、.mts、.js 或 .mjs 源文件。' }
  finally { reading.value = false }
}
async function execute(action:'test'|'install'|'undo'|'restore') {
  if (locked.value || (action === 'install' && !chosen.value)) return
  const candidate = action === 'test' || action === 'install' ? chosen.value : undefined
  testing.value = true
  await run('harness.' + action, {name:name.value, ...candidate}, result => {
    view.value = result as HarnessView
    if (action !== 'test' && latest.value?.ok) chosen.value = undefined
  })
  testing.value = false
  if (!error.value) void nextTick(() => resultBox.value?.scrollIntoView({block:'nearest'}))
}
function download(file:HarnessSource) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(new Blob([file.source], {type:'text/plain;charset=utf-8'}))
  link.href = url
  link.download = file.file
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
}
function read(kind:'template'|'active'|'pending'|'dataset') {
  return run('harness.source', {name:name.value, kind}, result => {
    if (kind === 'template') download(result as HarnessSource)
    else source.value = result as HarnessSource
  })
}
</script>

<template>
  <div class="harness-panel">
    <div class="filter">
      <label class="mf-find"><Search :size="16"/>
        <input v-model="query" aria-label="搜索部件" type="search" placeholder="搜索部件名称、分类或文件">
      </label>
      <select v-model="group" aria-label="部件分类">
        <option value="">全部分类（{{ rows.length }}）</option>
        <option v-for="key in categories" :key="key">{{ key }}</option>
      </select>
      <button class="mf-icon" type="button" aria-label="刷新部件" :disabled="locked" @click="refresh"><RefreshCw :size="16"/></button>
    </div>
    <p v-if="!view && busy" class="mf-note" role="status">正在读取本机部件…</p>
    <p v-if="error" class="mf-warning" role="alert">{{ error }}</p>
    <div v-if="view" class="layout">
      <section ref="catalog" class="catalog mf-box" aria-label="部件列表">
        <p v-if="!matches.length" class="mf-empty">没有匹配的部件</p>
        <button v-for="item in matches" :key="item.name" type="button" :data-part="item.name"
                :disabled="locked" :aria-pressed="item.name === name" @click="select(item.name)">
          <span class="mf-copy"><strong>{{ title(item.name) }}</strong><small>{{ item.name }}</small></span>
          <span :class="{ muted: status(item) === '内置', pending: item.pending !== undefined, blocked: item.blocked }">{{ status(item) }}</span>
        </button>
      </section>
      <section ref="detail" v-if="row" class="part" aria-label="部件详情">
        <div class="mf-line">
          <div class="mf-copy"><h3>{{ title(name) }}</h3><small>{{ name }} · {{ category(name) }} · {{ row.kind === 'class' ? '类' : '函数' }}</small></div>
          <span v-if="row.pending !== undefined" class="mf-chip amber" :class="{blocked:row.blocked}">{{ status(row) }}</span>
        </div>
        <div class="tabs" role="group" aria-label="部件信息">
          <button v-for="(label, key) in tabs" :key="key" type="button" :aria-pressed="tab === key" @click="tab = key">{{ label }}</button>
        </div>

        <FlowDiagram v-if="tab === 'flow'" :name="name" @select="select($event, true)" />
        <template v-else-if="tab === 'records'">
          <label class="mf-check"><input type="checkbox" v-model="showAll">显示所有部件的记录</label>
          <p v-if="!history?.length" class="mf-note">暂无本机操作记录。</p>
          <div v-for="(record,i) in history" :key="i" class="mf-box mf-block">
            <div class="mf-line">
              <strong>{{ title(record.name) }} · {{ actions[record.action] }}</strong>
              <span class="mf-note">{{ stamp(record.at) }}</span>
            </div>
            <div>
              <p class="mf-note">{{ record.file ?? '内置实现' }} {{ record.revision?.slice(0,12) }}</p>
              <p :class="record.ok ? 'passed' : 'failed'">{{ record.message }}</p>
              <details v-if="record.passed.length || record.failed">
                <summary>通过 {{ record.passed.length }} 项{{ record.failed ? '，有未通过项' : '' }}</summary>
                <p v-for="test in record.passed" :key="test" class="mf-note">✓ {{ test }}</p>
                <p v-if="record.failed" class="failed">× {{ record.failed }}</p>
              </details>
            </div>
          </div>
        </template>
        <template v-else>
          <div class="mf-box">
            <div class="mf-row">
              <div class="mf-copy"><strong>当前生效</strong><small>{{ row.active?.file ?? '内置实现' }} {{ row.active?.revision.slice(0,12) }}</small></div>
              <button class="mf-link" type="button" :disabled="locked" @click="read('active')">查看源码</button>
              <button v-if="row.active && row.pending !== null" class="mf-link" type="button" :disabled="locked" @click="execute('restore')">恢复内置</button>
            </div>
            <div v-if="row.pending !== undefined" class="mf-row queued" :class="{blocked:row.blocked}">
              <div class="mf-copy">
                <strong>{{ row.blocked ? '上次启动未启用，请重新提交或撤销' : '重启后生效' }}</strong>
                <small>{{ row.pending?.file ?? '内置实现' }} {{ row.pending?.revision.slice(0,12) }}</small>
              </div>
              <button v-if="row.pending" class="mf-link" type="button" :disabled="locked" @click="read('pending')">查看待启用源码</button>
              <button class="mf-link" type="button" :disabled="locked" @click="execute('undo')">撤销变更</button>
            </div>
          </div>
          <div class="mf-box mf-block">
            <div class="mf-line">
              <h4>替换源文件</h4>
              <button class="mf-link" type="button" :disabled="locked" @click="read('template')"><Download :size="14"/>下载模板</button>
            </div>
            <p class="mf-note">替换影响本机所有账号。通过测试后，完全退出并重新打开程序即可切换。{{ view.external ? '当前已配置外部部件目录。' : '' }}</p>
            <div class="pick">
              <input ref="input" aria-label="选择源码文件" type="file" accept=".mts,.ts,.mjs,.js" :disabled="locked" @change="upload">
              <button class="mf-btn" type="button" :disabled="locked" @click="input?.click()"><Upload :size="14"/>选择文件</button>
              <span class="mf-copy mf-note">{{ chosen?.file ?? '.ts · .mts · .js · .mjs' }}</span>
              <button v-if="chosen" class="mf-icon" type="button" aria-label="移除所选文件" :disabled="locked" @click="chosen=undefined"><X :size="15"/></button>
            </div>
            <div class="mf-buttons">
              <span class="mf-copy mf-note">{{ chosen ? '测试所选文件' : '测试当前实现' }}</span>
              <button class="mf-btn" type="button" :disabled="locked" @click="execute('test')">运行测试</button>
              <button class="mf-btn primary" type="button" :disabled="locked || !chosen" @click="execute('install')">测试并启用</button>
            </div>
          </div>
          <div ref="resultBox" class="mf-box mf-block">
            <div class="mf-line">
              <h4>测试用例 · {{ row.tests.length }}</h4>
              <button class="mf-link" type="button" :disabled="locked" @click="read('dataset')"><FileCode2 :size="14"/>查看测试数据</button>
            </div>
            <p v-if="testing" class="mf-feedback" role="status">正在运行本机测试…</p>
            <div v-else-if="latest" :class="latest.ok ? 'mf-feedback' : 'mf-warning'" role="status">
              <strong>{{ latest.ok ? '最近测试' : '测试失败' }}</strong> · {{ stamp(latest.at) }}
              <p>{{ latest.file ?? '内置实现' }} · {{ latest.message }}</p>
              <p v-if="latest.failed && !latest.message.includes(latest.failed)">{{ latest.failed }}</p>
            </div>
            <p v-else class="mf-note">尚无测试记录。</p>
            <div class="checks">
              <p v-for="test in row.tests" :key="test">
                <CheckCircle2 v-if="latest?.passed.includes(test)" class="passed" :size="15" aria-label="通过"/>
                <CircleX v-else-if="latest?.failed === test" class="failed" :size="15" aria-label="未通过"/>
                <Circle v-else :size="15" aria-label="未测试"/>
                {{ test }}
              </p>
            </div>
          </div>
        </template>
      </section>
    </div>
    <Sheet v-if="source" :title="source.file" class="source" @close="source=undefined">
      <pre>{{ source.source }}</pre>
      <template #actions><button class="mf-btn" type="button" @click="download(source)"><Download :size="15"/>下载文件</button></template>
    </Sheet>
  </div>
</template>

<style scoped>
.harness-panel { container-type:inline-size; display:grid; grid-template-columns:minmax(0,1fr); gap:16px; max-width:1060px; margin:auto }
.filter { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,30%) auto; gap:10px; align-items:center }
.layout { display:grid; grid-template-columns:minmax(190px,29%) minmax(0,1fr); gap:22px; align-items:start }
.catalog { min-width:0; max-height:calc(100dvh - 192px); overflow:auto; overscroll-behavior:contain; position:sticky; top:0 }
.catalog button { display:flex; text-align:left; width:100%; gap:7px; padding:11px 12px; align-items:center }
.catalog button:hover { background:var(--soft) }
.catalog button[aria-pressed=true] { background:var(--tint); color:var(--accent-hover) }
.catalog button > span:last-child { font-size:12px; color:var(--accent-hover) }
.catalog button > span.muted { color:var(--muted) }
.catalog button > span.pending { color:#8e5618 }
.catalog button > span.blocked, .mf-chip.blocked, .queued.blocked { color:var(--danger); background:#fff1f2 }
.catalog small { font-size:12px }
.part { min-width:0; display:grid; grid-template-columns:minmax(0,1fr); gap:14px }
.part .mf-block > * + * { border-top:none }
.tabs,.pick,.checks p { display:flex; align-items:center; gap:9px; min-width:0 }
.tabs { border-bottom:1px solid var(--line); gap:15px; flex-wrap:wrap }
.tabs button { color:var(--muted); padding:5px 0 9px; border-bottom:2px solid transparent }
.tabs button[aria-pressed=true] { color:var(--accent-hover); border-color:currentColor }
.pick input[type=file] { display:none }
.queued { background:#fffaf0; border-radius:0 0 12px 12px }
.part :is(.mf-line,.mf-row,.pick) { flex-wrap:wrap }
.part .mf-row .mf-copy { flex-basis:120px }
.checks,.checks p,details { color:var(--muted); font-size:13px; line-height:1.6 }
.checks p + p,details { margin-top:6px }
.checks svg { flex:none }
.passed { color:var(--accent-hover) }
.failed { color:var(--danger) }
summary { cursor:pointer }
.source { width:min(820px,calc(100vw - 32px)) }
.source pre { flex:1 1 auto; min-height:0; padding:12px; background:var(--soft); overflow:auto; font:13px/1.6 Consolas,monospace; user-select:text; border-radius:8px }
@container (max-width:640px) {
  .layout { grid-template-columns:minmax(0,1fr); gap:16px }
  .catalog { position:static; max-height:150px }
  .catalog button { padding:7px 12px }
  .filter { gap:6px; grid-template-columns:minmax(0,1fr) minmax(0,39%) auto }
}
@container (max-width:390px) {
  .filter { grid-template-columns:minmax(0,1fr) auto }
  .filter .mf-find { grid-column:1/-1 }
  .part .mf-buttons .mf-copy { flex-basis:100% }
}
</style>
