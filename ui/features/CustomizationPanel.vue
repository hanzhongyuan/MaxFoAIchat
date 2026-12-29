<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Check, RotateCcw } from 'lucide-vue-next'
import { customizationOf, numericOptions, validOption, type Customization } from '../../src/shared/customization.ts'
import { useAction, snapshot, type OptionProps } from './actions.ts'
import { customizationMenu, type CustomGroup } from './custom-fields.ts'

const props = defineProps<OptionProps & { jump?: { key?: string } }>()
const { busy, error, success, run, notify } = useAction(props)
const root = ref<HTMLElement>()
const current = computed(() => customizationOf(props.settings))
const initial = customizationOf()
const baseline = ref({ ...current.value })
const draft = ref({ ...current.value })
const group = ref<CustomGroup>('chat')
const menu = computed(() => customizationMenu(props.state.standalone===true))
const active = computed(() => menu.value.groups.find(row => row.id === group.value)!)
const fields = computed(() => menu.value.fields.filter(row => row.group === group.value))
const invalid = computed(() => menu.value.fields.find(row => !validOption(row.key, draft.value[row.key])))
const changed = computed(() => menu.value.fields.filter(row => draft.value[row.key] !== baseline.value[row.key]))
const hasOverrides = computed(() => fields.value.some(row => draft.value[row.key] !== initial[row.key]))
const conflict = computed(() => snapshot(current.value) !== snapshot(baseline.value) && !!changed.value.length)
function reset() {
  baseline.value = { ...current.value }
  draft.value = { ...current.value }
  error.value = success.value = ''
}
function restore() {
  for (const { key } of fields.value) Object.assign(draft.value, { [key]: initial[key] })
  error.value = success.value = ''
}
watch(() => snapshot(current.value), () => { if (!busy.value && !changed.value.length) reset() })
watch(() => props.jump, async jump => {
  const found = jump && menu.value.fields.find(row => row.key === jump.key)
  if (!found) return
  group.value = found.group
  await nextTick()
  const control = root.value?.querySelector<HTMLElement>('[data-option="' + found.key + '"]')
  control?.focus({ preventScroll: true })
  control?.scrollIntoView({ block: 'center' })
}, { immediate: true })
function save() {
  if (busy.value || conflict.value || !changed.value.length || invalid.value) return
  const customization: Customization = { ...draft.value }
  void run('settings.customize', { expected: { ...baseline.value }, customization }, () => {
    baseline.value = { ...customization }
    draft.value = { ...customization }
    notify('个性化设置已保存')
  })
}
function choose(tab: CustomGroup) {
  group.value = tab
  root.value?.closest('.mf-content')?.scrollTo(0, 0)
}
function defaultText(key: keyof Customization) {
  switch (key) {
    case 'sendShortcut': return 'Enter'
    case 'messageSpacing': return '标准'
    default: return typeof initial[key] === 'boolean' ? (initial[key] ? '开启' : '关闭') : String(initial[key])
  }
}
const preview = computed(() => ({
  fontSize: (validOption('messageFontSize', draft.value.messageFontSize) ? draft.value.messageFontSize : initial.messageFontSize) + 'px',
  gap: ({ normal:24, compact:12, relaxed:36 })[draft.value.messageSpacing] + 'px',
}))
</script>

<template>
  <form ref="root" class="mf-stack custom" @submit.prevent="save">
    <div>
      <div class="switcher" role="group" aria-label="个性化分类">
        <button v-for="tab in menu.groups" :key="tab.id" type="button" :aria-pressed="tab.id === group"
                :disabled="busy" @click="choose(tab.id)">
          {{ tab.name }}<span v-if="changed.some(row => row.group === tab.id)" class="mf-dot" aria-hidden="true"></span>
        </button>
      </div>
      <p class="mf-caption">{{ state.standalone===true ? '本机' : '本机 · 当前账号' }}　{{ active.effect }}</p>
    </div>
    <div v-if="group === 'chat'" class="preview" aria-label="聊天样式预览" :style="preview">
      <div><small>小满 <span v-if="draft.showMessageTime">10:18</span></small><span>三份报告都核对好了。</span></div>
      <div><small>我 <span v-if="draft.showMessageTime">10:19</span></small><span>把差异列成表格。</span></div>
    </div>
    <div>
      <div class="mf-line mf-heading">
        <h3>{{ active.name }}</h3>
        <button class="mf-link" type="button" :disabled="busy || !hasOverrides" @click="restore">
          <RotateCcw :size="14" />恢复本组默认值
        </button>
      </div>
      <div class="mf-box">
        <div v-for="item in fields" :key="item.key" class="mf-row setting-row">
          <div class="mf-copy">
            <label :for="'mf-option-' + item.key"><strong>{{ item.name }}</strong></label>
            <small :id="'mf-hint-' + item.key">{{ item.detail }}</small>
            <small class="range">默认 {{ defaultText(item.key) }}<template v-if="'unit' in item"> {{ item.unit }} · 范围 {{ numericOptions[item.key].min }}–{{ numericOptions[item.key].max }}</template></small>
          </div>
          <div v-if="'unit' in item" class="mf-controls">
            <input :id="'mf-option-' + item.key" v-model.number="draft[item.key]" :data-option="item.key" :disabled="busy"
                   type="number" :min="numericOptions[item.key].min" :max="numericOptions[item.key].max" step="1" required
                   :aria-describedby="'mf-hint-' + item.key" :aria-invalid="!validOption(item.key, draft[item.key])">
            <span>{{ item.unit }}</span>
          </div>
          <select v-else-if="item.key === 'sendShortcut'" :id="'mf-option-' + item.key" v-model="draft.sendShortcut" :data-option="item.key" :disabled="busy">
            <option value="enter">Enter 发送</option>
            <option value="mod-enter">Ctrl / ⌘ + Enter 发送</option>
          </select>
          <select v-else-if="item.key === 'messageSpacing'" :id="'mf-option-' + item.key" v-model="draft.messageSpacing" :data-option="item.key" :disabled="busy">
            <option value="compact">紧凑</option>
            <option value="normal">标准</option>
            <option value="relaxed">宽松</option>
          </select>
          <input v-else :id="'mf-option-' + item.key" v-model="draft[item.key]" :data-option="item.key" :disabled="busy"
                 class="mf-toggle" type="checkbox" role="switch">
        </div>
      </div>
      <p v-if="group === 'group' && !invalid" class="mf-caption">按当前设置，累计到第 {{ draft.duplicateThreshold + 1 }} 项相似任务时才请模型核查。</p>
    </div>
    <div class="mf-save">
      <p v-if="conflict" class="mf-warning" role="alert">设置已在其他位置更新，请先还原后再修改。</p>
      <p v-else-if="invalid" class="mf-warning" role="alert">请在「{{ menu.groups.find(row => row.id === invalid?.group)?.name }}」中为“{{ invalid.name }}”填写范围内的整数。</p>
      <p v-else-if="error" class="mf-warning" role="alert">{{ error }}</p>
      <p v-else-if="changed.length" class="mf-note" role="status">有 {{ changed.length }} 项更改尚未保存</p>
      <p v-else-if="success" class="mf-feedback" role="status"><Check :size="15"/> {{ success }}</p>
      <div class="mf-buttons">
        <button class="mf-btn" type="button" :disabled="busy || !changed.length" @click="reset">还原</button>
        <button class="mf-btn primary" :disabled="busy || !changed.length || !!invalid || conflict">{{ busy ? '保存中…' : '保存设置' }}</button>
      </div>
    </div>
  </form>
</template>

<style scoped>
.custom { gap: 17px; }
.switcher { display: grid; grid-template-columns: repeat(4,minmax(0,1fr)); padding: 4px; border-radius: 10px; background: var(--soft); }
.switcher button { min-height: 34px; padding: 5px 2px; color: var(--muted); border-radius: 8px; }
.switcher button[aria-pressed=true] { color: var(--accent-hover); background: white; box-shadow: 0 1px 4px #193f3b18; }
.switcher .mf-dot { display: inline-block; margin-left: 5px; vertical-align: middle; }
.preview { display: grid; grid-template-columns: minmax(0,1fr); padding: 15px 22px 18px; border-radius: 12px; background: var(--soft); }
.preview > div { display: grid; gap: 4px; justify-items: start; }
.preview > div:last-child { justify-items: end; }
.preview small { font-size: 11px; color: var(--muted); }
.preview > div > span { background: white; padding: 8px 12px; border-radius: 4px 12px 12px; line-height: 1.6; }
.preview > div:last-child > span { background: #d8f2ea; border-radius: 12px 4px 12px 12px; }
.custom .mf-row select { width: auto; max-width: 100%; }
.custom .mf-controls span { color: var(--muted); font-size: 13px; }
.custom .mf-controls { flex-shrink: 0; }
.custom .mf-row input[type=number] { width: 99px; }
.custom .mf-copy label { display: block; cursor: pointer; }
.custom .mf-copy .range { font-size: 12px; }
.mf-feedback, .mf-link { display: inline-flex; align-items: center; gap: 5px; }
@media (max-width: 820px) {
  .switcher { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .custom .setting-row { align-items: flex-start; flex-direction: column; gap: 9px; }
  .custom .mf-row select { width: 100%; }
}
</style>
