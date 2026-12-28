<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useId, watch, type Component } from 'vue'
import { Braces, Calculator, CalendarDays, Check, ChevronRight, Copy, FileDiff, ListOrdered,
  Play, Replace, RotateCcw, Search, SearchX, Table2, TableProperties, WholeWord } from 'lucide-vue-next'
import type { FeaturedTool } from '../../src/shared/featured.ts'
import { featuredTools } from '../../src/shared/featured-tools.ts'
import { useAction, type FeatureProps } from './actions.ts'
import Sheet from './Sheet.vue'

const props = defineProps<FeatureProps & { query: string }>()
const { busy, error, success, notify, run } = useAction(props)
const icons: Record<string, Component> = {
  csv_summary: Table2, diff_text: FileDiff, calculate: Calculator, date_difference: CalendarDays,
  table_to_markdown: TableProperties, search_text: Search, read_lines: ListOrdered,
  replace_preview: Replace, json_query: Braces, text_stats: WholeWord,
}
const filtered = computed(() => {
  const terms = props.query.trim().toLowerCase().split(/\s+/)
  return featuredTools.filter(t => {
    const words = [t.name, t.id, t.description, ...t.fields.map(f => f.label)].join(' ').toLowerCase()
    return terms.every(term => words.includes(term))
  })
})
const selected = shallowRef<FeaturedTool>()
const fields = ref<FeaturedTool['example']>({})
const form = useId()
const output = shallowRef<Preview>()
const panel = ref<HTMLElement>()
const manual = ref<HTMLTextAreaElement>()
const fallback = ref(false)
const pages = ref<number[]>([])
let copyTicket = 0

type Line = {line: number, text: string}
type Row = {label: string, text: string, tone?: 'remove' | 'add' | 'match'}
interface Preview {
  title: string
  copy: string
  metrics?: [string, number][]
  value?: string
  rows?: Row[]
  nextLine?: number
  table?: string[][]
  warnings?: string[]
}

function metrics(title: string, items: [string, number][]): Preview {
  return {title, metrics: items, copy: [title, ...items.map(([key, value]) => key + ' ' + value)].join('\n')}
}
function rows(title: string, items: Row[], nextLine?: number): Preview {
  return {title, rows: items, nextLine, copy: items.map(r => r.label + '  ' + r.text).join('\n') || title}
}
// Shorten repeating decimals only on screen. The tooltip and clipboard keep the host's value.
function average(value: string) {
  const n = Number(value)
  if (!Number.isFinite(n) || Math.abs(n) < 0.0001) return value
  const rounded = Number(n.toFixed(4))
  return rounded === n ? value : '≈ ' + rounded
}
function format(id: string, data: unknown): Preview {
  if (!data || typeof data !== 'object') throw new Error('未收到工具结果，请重试')
  switch (id) {
    case 'calculate': {
      const r = data as {result: number, rounded: boolean}
      return {title: r.rounded ? '计算结果（已四舍五入）' : '计算结果', value: String(r.result), copy: String(r.result)}
    }
    case 'text_stats': {
      const r = data as {characters: number, lines: number, bytes: number}
      return metrics('文本统计', [['字符数', r.characters], ['行数', r.lines], ['UTF-8 字节数', r.bytes]])
    }
    case 'date_difference': {
      const r = data as {start: string, end: string, days: number, inclusiveDays: number, workdays: number}
      return metrics(r.start + ' 至 ' + r.end, [['相差天数', r.days], ['含首尾天数', r.inclusiveDays], ['工作日（含首尾）', r.workdays]])
    }
    case 'csv_summary': {
      const r = data as {rows: number, skippedRows: number, warningCount: number,
        columns: {name: string, numeric: number, nonNumeric: number, missing: number, sum: number | null,
          average: number | null, min: number | null, max: number | null}[],
        warnings: {line: number, column?: number, message: string}[]}
      const title = '汇总 ' + r.rows + ' 行 · ' + r.columns.length + ' 列' + (r.skippedRows ? ' · 跳过 ' + r.skippedRows + ' 行' : '')
      const table = [['列名', '数字项', '非数字项', '缺失', '合计', '平均', '最小', '最大'],
        ...r.columns.map(c => [c.name, c.numeric, c.nonNumeric, c.missing, c.sum, c.average, c.min, c.max]
          .map(v => v === null ? '—' : String(v)))]
      const warnings = r.warnings.map(w => '第 ' + w.line + ' 行' + (w.column ? '第 ' + w.column + ' 列' : '') + ' · ' + w.message)
      if (r.warningCount > warnings.length) warnings.push('另有 ' + (r.warningCount - warnings.length) + ' 条提示未显示')
      return {title, table, warnings, copy: [title, ...table.map(row => row.join('\t')), ...warnings].join('\n')}
    }
    case 'table_to_markdown': {
      const r = data as {rows: number, columns: number, markdown: string}
      return {title: 'Markdown 表格 · ' + r.rows + ' 行 ' + r.columns + ' 列', copy: r.markdown, value: r.markdown}
    }
    case 'diff_text': {
      const r = data as {added: number, removed: number, lineEndingsOnly: boolean,
        changes: {kind: 'add' | 'remove', oldLine?: number, newLine?: number, text: string}[]}
      const title = r.changes.length ? '新增 ' + r.added + ' 行 · 删除 ' + r.removed + ' 行'
        : r.lineEndingsOnly ? '仅换行符不同' : '两个版本一致'
      return rows(title, r.changes.map(c => ({tone: c.kind, text: c.text,
        label: c.kind === 'add' ? '+ 新 ' + c.newLine + ' 行' : '− 原 ' + c.oldLine + ' 行'})))
    }
    case 'read_lines':
    case 'search_text': {
      const r = data as {totalLines: number, nextLine?: number, lines: Line[],
        matches: (Line & {column: number, before: Line[], after: Line[]})[]}
      const numbered = (v: Line) => ({label: '第 ' + v.line + ' 行', text: v.text})
      if (id === 'read_lines') return rows('正文共 ' + r.totalLines + ' 行', r.lines.map(numbered), r.nextLine)
      const title = r.matches.length ? '本页匹配 ' + r.matches.length + ' 行' : '未找到匹配文字'
      return rows(title, r.matches.flatMap(m => [...m.before.map(numbered),
        {label: '第 ' + m.line + ' 行第 ' + m.column + ' 列', text: m.text, tone: 'match' as const},
        ...m.after.map(numbered)]), r.nextLine)
    }
    case 'replace_preview': {
      const r = data as {changed: boolean, preview: string}
      return {title: r.changed ? '替换后的文本' : '原文未变化', copy: r.preview, value: r.preview}
    }
    case 'json_query': {
      const r = data as {pointer: string, value: unknown}
      const value = typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2)
      return {title: r.pointer ? '字段 ' + r.pointer : '完整 JSON', copy: value, value}
    }
    default: throw new Error('请重新选择工具')
  }
}

function clear() {
  output.value = undefined
  error.value = success.value = ''
  fallback.value = false
  pages.value = []
}
watch(fields, clear, {deep: true})
function open(tool: FeaturedTool) {
  selected.value = tool
  fields.value = Object.fromEntries(tool.fields.map(f => [f.key, tool.example[f.key] ?? (f.type === 'boolean' ? true : '')]))
}
function close() {
  selected.value = undefined
  fields.value = {}
}
async function execute(history: number[] = []) {
  const tool = selected.value
  if (!tool || busy.value) return
  const args: FeaturedTool['example'] = {}
  for (const field of tool.fields) {
    const value = fields.value[field.key]
    if (value === '' && !field.required && field.key !== 'replacement') continue
    args[field.key] = field.type === 'number' ? Number(value) : value
  }
  if (history.length) args.startLine = history[history.length - 1]
  fallback.value = false
  await run('featured.try', {name: tool.id, args}, data => {
    output.value = format(tool.id, data)
    pages.value = history
    void nextTick(() => panel.value?.scrollIntoView({block: 'nearest'}))
  })
}
async function copy() {
  const result = output.value
  if (!result) return
  const ticket = ++copyTicket
  const current = () => result === output.value && ticket === copyTicket
  success.value = ''
  fallback.value = false
  try {
    await navigator.clipboard.writeText(result.copy)
    if (current()) notify('已复制')
  } catch {
    if (!current()) return
    fallback.value = true
    await nextTick()
    if (current()) manual.value?.select()
  }
}
</script>

<template>
  <div v-if="!filtered.length" class="mf-empty" role="status">
    <SearchX :size="30" /><h3>未找到匹配的精选工具</h3><p>试试“表格”“日期”或“字数”</p>
  </div>
  <div v-else class="lab-list">
    <button v-for="tool in filtered" :key="tool.id" type="button" class="lab-tool" :aria-label="'试用' + tool.name"
        aria-haspopup="dialog" @click="open(tool)">
      <span class="lab-symbol"><component :is="icons[tool.id]" :size="20" /></span>
      <span class="mf-copy"><strong>{{ tool.name }}</strong><small>{{ tool.description }}</small></span>
      <ChevronRight :size="16" />
    </button>
  </div>
  <Sheet v-if="selected" class="lab-sheet" :title="selected.name" :busy="busy" :error="error" @close="close">
    <p class="mf-note">{{ selected.description }} 在本机运行。</p>
    <form :id="form" class="lab-fields" autocomplete="off" @submit.prevent="execute()">
      <label v-for="f in selected.fields" :key="f.key" :class="{
        'mf-check': f.type === 'boolean',
        wide: ['expression','pointer'].includes(f.key) || (f.key === 'text' && selected.id !== 'diff_text'),
      }">
        <input v-if="f.type === 'boolean'" v-model="fields[f.key]" type="checkbox" :disabled="busy">
        {{ f.label }}
        <textarea v-if="f.type === 'text'" v-model="fields[f.key] as string" :rows="['match','replacement'].includes(f.key) ? 2 : 4"
          :disabled="busy" :required="f.required" spellcheck="false" />
        <select v-else-if="f.type === 'format'" v-model="fields[f.key]" :disabled="busy">
          <option value="">自动识别</option><option value="csv">逗号（CSV）</option><option value="tsv">制表符（TSV）</option>
        </select>
        <input v-else-if="f.type === 'number'" v-model.number="fields[f.key]" type="number" step="1" :disabled="busy"
          :min="f.key === 'context' ? 0 : 1" :max="f.key === 'context' ? 3 : 200001" :required="f.required"
          :placeholder="f.key === 'context' ? '前后各 0–3 行' : f.key === 'startLine' ? '从首行开始' : '至末行'">
        <input v-else-if="f.type === 'line'" v-model="fields[f.key]" :type="selected.id === 'date_difference' ? 'date' : 'text'"
          :disabled="busy" :required="f.required" spellcheck="false">
      </label>
    </form>
    <section v-if="output" ref="panel" class="lab-output" aria-label="运行结果">
      <div class="mf-line">
        <h4 role="status">{{ output.title }}</h4>
        <button type="button" class="mf-link" :disabled="busy" @click="copy">
          <Check v-if="success" :size="15" /><Copy v-else :size="15" />{{ success || '复制结果' }}
        </button>
      </div>
      <div v-if="output.metrics" class="lab-metrics">
        <div v-for="[key, count] in output.metrics" :key="key"><strong>{{ count }}</strong>{{ key }}</div>
      </div>
      <div v-else-if="output.table" class="lab-scroll">
        <table>
          <thead><tr><th v-for="head in output.table[0]" :key="head" scope="col">{{ head }}</th></tr></thead>
          <tbody><tr v-for="(row, i) in output.table.slice(1)" :key="i">
            <td v-for="(cell, j) in row" :key="j" :title="cell">{{ j === 5 ? average(cell) : cell }}</td>
          </tr></tbody>
        </table>
        <p v-for="(warning, i) in output.warnings" :key="i" class="lab-warning">{{ warning }}</p>
      </div>
      <div v-else-if="output.rows?.length" class="lab-scroll">
        <div v-for="(row, i) in output.rows" :key="i" class="lab-row" :class="row.tone">
          <span>{{ row.label }}</span><span>{{ row.text }}</span>
        </div>
      </div>
      <pre v-else-if="output.value !== undefined" class="lab-scroll"
        :class="{answer:selected.id === 'calculate'}">{{ output.value || '（空文本）' }}</pre>
      <div v-if="pages.length || output.nextLine" class="mf-buttons">
        <button v-if="pages.length" class="mf-link" type="button" :disabled="busy" @click="execute(pages.slice(0, -1))">上一页</button>
        <button v-if="output.nextLine" class="mf-link" type="button" :disabled="busy"
          @click="execute([...pages, output.nextLine])">从第 {{ output.nextLine }} 行继续</button>
      </div>
      <label v-if="fallback" class="mf-note">无法自动复制，请手动复制下方结果
        <textarea ref="manual" readonly rows="2" :value="output.copy" />
      </label>
    </section>
    <template #actions>
      <button type="button" class="mf-link lab-reset" :disabled="busy" @click="open(selected)"><RotateCcw :size="14" />恢复示例</button>
      <button class="mf-btn primary" type="submit" :form="form" :disabled="busy">
        <Play :size="14" />{{ busy ? '运行中…' : '运行' }}
      </button>
    </template>
  </Sheet>
</template>

<style scoped>
.lab-list { display: grid; gap: 10px; grid-template-columns: repeat(auto-fill,minmax(min(100%,290px),1fr)); }
.lab-tool {
  display: flex; align-items: center; text-align: left; gap: 12px; padding: 15px 13px;
  min-width: 0; min-height: 92px; border-radius: 12px; border: 1px solid var(--line);
}
.lab-tool > svg { color: var(--muted); }
.lab-tool small { text-wrap: balance; }
.lab-tool:hover { background: var(--soft); border-color: #bddbd4; }
.lab-tool:hover > svg { color: var(--accent); }
.lab-symbol {
  flex: none; display: grid; place-items: center; height: 38px; width: 38px;
  border-radius: 11px; background: var(--tint); color: var(--accent-hover);
}
.lab-sheet { width: min(605px,calc(100vw - 32px)); }
.lab-fields { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 12px; align-items: end; }
.lab-fields .wide { grid-column: 1 / -1; }
.lab-fields .mf-check { min-height: 40px; }
.lab-fields textarea[rows="2"] { min-height: 64px; }
.lab-reset { margin-right: auto; }
.lab-output { min-width: 0; display: grid; grid-template-columns: minmax(0,1fr); gap: 9px; border-top: 1px solid var(--line); padding-top: 12px; }
.lab-scroll { max-height: 32vh; overflow: auto; border-radius: 8px; background: var(--soft); user-select: text; }
.lab-scroll, .lab-metrics { font-size: 13px; font-variant-numeric: tabular-nums; }
pre.lab-scroll { padding: 12px; margin: 0; font-family: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.lab-scroll.answer { font-size: 24px; color: var(--accent-hover); font-weight: 600; }
.lab-metrics { display: grid; gap: 8px; grid-template-columns: repeat(3,minmax(0,1fr)); color: var(--muted); }
.lab-metrics div { background: var(--soft); border-radius: 8px; padding: 10px; overflow-wrap: anywhere; }
.lab-metrics strong { display: block; font-size: 20px; color: var(--ink); }
.lab-scroll table { width: 100%; text-align: right; white-space: nowrap; border-collapse: collapse; }
.lab-scroll :is(th,td) { padding: 6px 8px; border-bottom: 1px solid var(--line); }
.lab-scroll th { position: sticky; top: 0; background: var(--tint); }
.lab-scroll :is(th,td):first-child { text-align: left; }
.lab-warning { color: #825208; padding: 6px 9px; }
.lab-row { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 12px; padding: 7px 10px; }
.lab-row span:first-child { opacity: .8; min-width: 60px; }
.lab-row span + span { overflow-wrap: anywhere; white-space: pre-wrap; }
.lab-row.add, .lab-row.match { color: #0a6755; background: #dcf5e9; }
.lab-row.remove { color: #983441; background: #fce9eb; }
@media (max-width: 500px) {
  .lab-fields { grid-template-columns: minmax(0,1fr); }
  .lab-fields .mf-check { min-height: 24px; }
  .lab-metrics div { padding: 8px; font-size: 12px; }
}
</style>
