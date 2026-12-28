<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { Bot, BotMessageSquare, Folders, MessagesSquare, Network, ShieldCheck, UsersRound } from 'lucide-vue-next'
import type { Kind } from '../../src/shared/api.ts'
import { key } from '../desk.ts'
import type { MemberIndex } from '../view.ts'
import { photoPrefix } from '../../src/shared/agent-avatars.ts'
import { defaultPortrait } from '../avatars/catalog.ts'
import { portraitUrl } from '../avatars/illustrate.ts'
const props = withDefaults(defineProps<{ name: string, kind?: Kind | 'system' | 'manager', size?: number, seed?: string, index?: MemberIndex }>(), {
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
const desk = inject(key, null)
const failed = ref(false)
const picture = computed(() => {
  if (props.kind !== 'ai' && props.kind !== 'manager') return ''
  const state = desk?.state.value
  // A direct AI conversation is keyed by the room, messages by the sender.
  const room = props.index ? props.index.rooms.get(props.seed ?? '') : state?.conversations?.find(c => c.id === props.seed && c.kind === 'ai')
  const id = (room?.kind === 'ai' ? room.agentIds[0] : undefined) ?? props.seed
  const card = props.index ? props.index.agents.get(id ?? '') : state?.agents?.find(a => a.id === id)
  if (!card) return props.kind === 'manager' ? portraitUrl('manager-01') : ''
  if (card.avatar?.startsWith(photoPrefix)) return card.avatar
  return portraitUrl(card.avatar || '') || portraitUrl(defaultPortrait(card))
})
watch(picture, () => { failed.value = false })
</script>
<template>
  <span class="face" :class="{human: kind === 'direct'}" aria-hidden="true"
    :style="{width: size + 'px',height: size + 'px',background:colors[0],color:colors[1],fontSize:Math.ceil(size*.42)+'px'}">
    <img v-if="picture && !failed" :src="picture" alt="" @error="failed=true"/>
    <template v-else-if="kind === 'direct'">{{ letter }}</template>
    <component v-else :is="icons[kind]" :size="Math.round(size*.56)" />
  </span>
</template>
<style scoped>
.face { display: inline-flex; align-items: center; justify-content: center; flex: none; border-radius: 31%; font-weight: 600; line-height: 1; user-select: none; }
.face.human { border-radius: 50%; }
.face img { display:block; width:100%; height:100%; border-radius:inherit; object-fit:cover; }
</style>
