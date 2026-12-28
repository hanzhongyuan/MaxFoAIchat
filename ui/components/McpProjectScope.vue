<script setup lang="ts">
import { researchNotice, weatherNotice } from '../mcp-requests.ts'
defineProps<{compact?:boolean}>()
const terms = [
  '仅在本机生效。项目运行期间，大群和所有任务小群共用此设置。',
  '开启后，工具管理员核验通过的工具和技能会跳过等待，自动安装并启用，含待确认项。可按需查询天气和调研数据，无需再次授权。',
  '仍遵守智能体能力设置和停用选择。其他项目、私聊和全局权限不变。',
]
</script>

<template>
  <div class="project-scope">
    <template v-if="!compact"><p v-for="text in terms" :key="text">{{ text }}</p></template>
    <details>
      <summary>{{ compact?'本项目及其小群核验后直接安装启用，含天气和调研。':'天气和调研的查询范围' }}</summary>
      <template v-if="compact"><p v-for="text in terms" :key="text">{{ text }}</p></template>
      <p>{{ weatherNotice }}</p>
      <p>{{ researchNotice }}</p>
    </details>
  </div>
</template>

<style scoped>
.project-scope { font-size:12px; line-height:1.45; overflow-wrap:anywhere; color:var(--muted); }
.project-scope > p:first-child,summary { color:var(--accent-hover); }
.project-scope p + p,p + details { margin-top:4px; }
summary { cursor:pointer; }
</style>
