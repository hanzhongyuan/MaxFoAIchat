<script setup lang="ts">
import type { PatchReview } from '../../src/shared/patches.ts'
import { location } from './index.ts'

defineProps<{ item: PatchReview }>()
</script>

<template>
  <div class="mf-form">
    <article v-for="(patch, i) in item.patches" :key="i" class="difference" :aria-label="'修改 ' + (i + 1)">
      <p class="mf-note">修改 {{ i + 1 }} · {{ location(item.baseText, patch.start) }}</p>
      <p v-if="patch.before" class="before"><span>原文</span><code>{{ patch.before }}</code></p>
      <p v-if="patch.replacement" class="after"><span>{{ patch.before ? '改为' : '插入' }}</span><code>{{ patch.replacement }}</code></p>
      <p v-else class="mf-note">删除这段原文</p>
      <details v-if="item.variants?.[i]">
        <summary>查看第 {{ i + 1 }} 份独立稿</summary>
        <p class="mf-preview">{{ item.variants[i].text }}</p>
      </details>
    </article>
    <details>
      <summary>合并前的原稿 · {{ item.baseVersion.slice(0, 10) }}</summary>
      <p class="mf-preview">{{ item.baseText }}</p>
    </details>
    <details v-if="item.status !== 'conflict' && !item.variants?.length" open>
      <summary>候选稿全文 · {{ item.version.slice(0, 10) }}</summary>
      <p class="mf-preview">{{ item.text }}</p>
      <p v-if="!item.text" class="mf-warning">候选稿为空，提交将清空文件。</p>
    </details>
  </div>
</template>

<style scoped>
.difference { display: grid; grid-template-columns: minmax(0, 1fr); gap: 3px; }
.difference .mf-note { margin-bottom: 2px; }
.before, .after { display: flex; gap: 9px; padding: 7px 10px; border-radius: 6px; }
.difference span { flex: none; font-size: 13px; }
.before { background: #fef0ef; color: #8f2d36; }
.after { background: #e7f7ef; color: #125e44; }
code { white-space: break-spaces; overflow-wrap: anywhere; user-select: text; max-height: 22vh; overflow: auto; }
summary { color: var(--accent-hover); font-size: 13px; }
.mf-preview { margin-top: 7px; }
</style>
