<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { Plus } from 'lucide-vue-next'
import type { PatchSelection, TextPatch } from '../../src/shared/patches.ts'
import { editorText, location, newlines, preparePatch, selectPatch } from './index.ts'

const props = defineProps<{ source: PatchSelection, busy: boolean, blocked: boolean }>()
const emit = defineEmits<{ merge: [patches: TextPatch[]], cancel: [] }>()
const original = ref<HTMLTextAreaElement>()
const edits = ref<TextPatch[]>([])
const editors = ref<HTMLTextAreaElement[]>([])
const warning = ref('')
const text = computed(() => editorText(props.source.text))
const positions = computed(() => edits.value.map(p => location(props.source.text, p.start)))
const ready = computed(() => edits.value.length >= 2 &&
  edits.value.every(p => newlines(p.before) !== p.replacement))
async function add() {
  const area = original.value
  if (!area || props.busy || edits.value.length >= 8) return
  warning.value = ''
  try {
    edits.value.push(selectPatch(props.source.text, area.selectionStart, area.selectionEnd))
    await nextTick()
    editors.value.at(-1)?.focus()
    editors.value.at(-1)?.select()
  } catch { warning.value = '选区不完整，请重新选择文字。' }
}
function merge() {
  if (ready.value && !props.busy) emit('merge', edits.value.map(p => preparePatch(props.source.text, p)))
}
</script>

<template>
  <div class="mf-form">
    <div class="mf-line">
      <strong>{{ source.path }}</strong>
      <button class="mf-link" type="button" :disabled="busy" @click="emit('cancel')">{{ edits.length ? '放弃本次编辑' : '更换文件' }}</button>
    </div>
    <div>
      <p class="mf-note">在原稿中选中文字后添加修改。只放置光标可插入文字。每次合并 2 至 8 处。</p>
      <textarea ref="original" :value="text" aria-label="文件原稿" readonly rows="7" spellcheck="false"></textarea>
      <div class="mf-line">
        <span class="mf-note" role="status">已添加 {{ edits.length }} 处</span>
        <button type="button" class="mf-btn" :disabled="busy || edits.length >= 8" @click="add"><Plus :size="14" />添加修改</button>
      </div>
      <p v-if="warning" role="alert" class="mf-warning">{{ warning }}</p>
    </div>
    <div v-for="(patch, i) in edits" :key="i" class="change">
      <div class="mf-line">
        <strong>修改 {{ i + 1 }} · {{ positions[i] }}</strong>
        <button class="mf-link danger" type="button" :aria-label="'移除修改 ' + (i + 1)" :disabled="busy" @click="edits.splice(i, 1)">移除</button>
      </div>
      <div class="mf-columns">
        <p v-if="patch.before" class="mf-preview" :aria-label="'原文 ' + (i + 1)">{{ patch.before }}</p>
        <p v-else class="mf-note">在光标处插入</p>
        <textarea ref="editors" v-model="patch.replacement" rows="2" spellcheck="false" autocomplete="off" :disabled="busy"
                  :aria-label="'替换文本 ' + (i + 1)" :placeholder="patch.before ? '留空将删除选中的文字' : '插入内容'"></textarea>
      </div>
      <p v-if="!patch.replacement && patch.before" class="mf-note removal">将删除这段原文</p>
      <p v-else-if="patch.replacement === newlines(patch.before)" class="mf-note">请填写修改后的文字。</p>
    </div>
    <div class="mf-line">
      <p class="mf-note">合并只生成候选稿，原文件保持不变。</p>
      <button type="button" class="mf-btn primary" :disabled="busy || blocked || !ready" @click="merge">合并为候选稿</button>
    </div>
  </div>
</template>

<style scoped>
textarea[readonly] { margin: 9px 0; }
.change { display: grid; grid-template-columns: minmax(0,1fr); gap: 6px; }
.change .mf-preview { white-space: break-spaces; }
.change textarea { min-height: 64px; }
.change .removal { color: var(--danger); }
</style>
