<script setup lang="ts">
import { computed } from 'vue'
import { Bot, BotMessageSquare, Folders, MessagesSquare, Network, ShieldCheck, UsersRound } from 'lucide-vue-next'
import type { Kind } from '../../src/shared/api.ts'
const props = withDefaults(defineProps<{ name: string, kind?: Kind | 'system' | 'manager', size?: number, seed?: string }>(), {
  kind: 'direct', size: 40
})
const palette = [
  ['#dcefe8', '#217965'], ['#e3e9f8', '#4464a8'], ['#fae7da', '#a35a31'], ['#eee5fa', '#7851a1'],
  ['#dceef6', '#277292'], ['#f7e2e6', '#a75067'], ['#e7efd8', '#627b32']
]
const colors = computed(() => {
  let hash = 0
  for (const char of props.seed || props.name) hash = (31 * hash + char.charCodeAt(0)) >>> 0
  return props.kind === 'manager' ? ['#1b8075', 'white'] : palette[hash % palette.length]
})
const icons = { ai: Bot, project: Folders, task: MessagesSquare, agent: Network, group: UsersRound, system: ShieldCheck, manager: BotMessageSquare }
const letter = computed(() => Array.from(props.name.trim())[0]?.toUpperCase() || '人')
</script>
<template>
  <span class="face" :class="{human: kind === 'direct'}" aria-hidden="true"
    :style="{width: size + 'px',height: size + 'px',background:colors[0],color:colors[1],fontSize:Math.ceil(size*.42)+'px'}">
    <template v-if="kind === 'direct'">{{ letter }}</template>
    <component v-else :is="icons[kind]" :size="Math.round(size*.56)" />
  </span>
</template>
<style scoped>
.face { display: inline-flex; align-items: center; justify-content: center; flex: none; border-radius: 31%; font-weight: 600; line-height: 1; user-select: none; }
.face.human { border-radius: 50%; }
</style>
