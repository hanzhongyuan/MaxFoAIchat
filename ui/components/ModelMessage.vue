<script setup lang="ts">
import { computed, h, type VNodeChild } from 'vue'
import { modelBlocks, modelSpans } from './model-message.ts'

const props = defineProps<{ text: string }>()
const blocks = computed(() => modelBlocks(props.text))

// Chromium can spend seconds wrapping a single very long run. Inline chunks
// keep the exact source text and allow wrapping without splitting surrogate pairs.
function plainText(text: string) {
  if (text.length <= 8192) return text
  return Array.from(text.matchAll(/[\s\S]{1,4096}/gu), ([part]) => h('span',part))
}
function renderSpan(span: ReturnType<typeof modelSpans>[number]): VNodeChild {
  if (typeof span === 'string') return plainText(span)
  return span.kind === 'code' ? h('code',plainText(span.text)) : h('strong',span.content.map(renderSpan))
}
function Inline({text,literal}: {text:string,literal?:boolean}) {
  return literal ? plainText(text) : modelSpans(text).map(renderSpan)
}
</script>

<template>
  <div class="model-message">
    <template v-for="(block, i) in blocks" :key="i">
      <p v-if="block.kind === 'literal' || block.kind === 'paragraph'">
        <Inline :text="block.text" :literal="block.kind === 'literal'"/>
      </p>
      <component v-else-if="block.kind === 'heading'" :is="'h' + block.level">
        <Inline :text="block.text"/>
      </component>
      <component v-else-if="block.kind === 'list'" :is="block.start == null ? 'ul' : 'ol'" :start="block.start">
        <li v-for="(text, n) in block.items" :key="n"><Inline :text="text"/></li>
      </component>
      <div v-else-if="block.kind === 'code'" class="code-block">
        <div v-if="block.language" class="language">{{ block.language }}</div>
        <pre tabindex="0" aria-label="代码"><code>{{ block.text }}</code></pre>
      </div>
      <div v-else-if="block.kind === 'table'" class="table-scroll" tabindex="0" role="group" aria-label="表格">
        <table>
          <thead><tr>
            <th v-for="(cell, c) in block.header" :key="c" :style="{textAlign:block.align[c]}" scope="col">
              <Inline :text="cell"/>
            </th>
          </tr></thead>
          <tbody><tr v-for="(row, r) in block.rows" :key="r">
            <td v-for="(cell, c) in row" :key="c" :style="{textAlign:block.align[c]}"><Inline :text="cell"/></td>
          </tr></tbody>
        </table>
      </div>
    </template>
  </div>
</template>

<style scoped>
.model-message {
  min-width:0; max-width:100%; overflow-wrap:anywhere; word-break:normal; white-space:normal;
}
.model-message > * {margin:0}
.model-message > * + * {margin-top:.7em}
.model-message p, .model-message li {white-space:pre-wrap}
.model-message :is(h1,h2,h3,h4,h5,h6) {line-height:1.5; font-size:1em; font-weight:600}
.model-message :is(h1,h2) {font-size:1.12em}
.model-message > * + :is(h1,h2,h3,h4,h5,h6) {margin-top:1em}
.model-message :is(ol,ul) {padding-inline-start:1.6em}
.model-message li + li {margin-top:.25em}
.model-message li::marker {color:#506469}
.model-message :deep(code) {font: .92em/1.6 Consolas, 'Cascadia Mono', monospace}
.model-message :deep(:not(pre) > code) {padding:.08em .3em; border-radius:4px; background:#193c4410; white-space:pre-wrap}
.code-block, .table-scroll {max-width:100%; min-width:0; border:1px solid var(--line); border-radius:8px}
.code-block {background:var(--soft)}
.language {padding:6px 12px 0; color:#536970; font-size:12px}
.table-scroll, pre {overflow:auto; overscroll-behavior-inline:contain}
/* Draft previews already have a vertical scroll area. */
.model-message:not(.preview) :is(.table-scroll, pre) {max-height:min(56vh,34rem)}
.table-scroll:focus-visible, pre:focus-visible {outline:2px solid var(--accent); outline-offset:1px}
pre {margin:0; padding:10px 12px; font:inherit; white-space:pre; tab-size:4; overflow-wrap:normal}
table {width:max-content; min-width:100%; border-spacing:0; font-size:.94em; line-height:1.55; font-variant-numeric:tabular-nums}
th,td {padding:7px 10px; max-width:22em; vertical-align:top}
th {position:sticky; top:0; background:var(--soft); color:#354f55; font-weight:600}
td {border-top:1px solid var(--line)}
tbody tr:hover {background:#167e7307}
</style>
