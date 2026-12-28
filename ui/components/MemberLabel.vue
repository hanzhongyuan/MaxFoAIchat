<script setup lang="ts">
import { computed } from 'vue'
import { useDesk } from '../desk.ts'
import { memberLabel, type MemberIndex } from '../view.ts'

const props = defineProps<{ ids:string[], index?:MemberIndex }>()
const { state } = useDesk()
const labels = computed(() => props.ids.map(id => memberLabel(state.value,id,props.index)))
const full = computed(() => labels.value.map(p => p.name + p.owner + p.tag).join(' ⇄ '))
</script>
<template>
  <span class="member-label" :title="full">
    <template v-for="(p,i) in labels" :key="ids[i]">
      <span v-if="i" class="pair"> ⇄ </span>
      <span class="identity">
        <span class="words"><bdi class="m-clip">{{ p.name }}</bdi><bdi v-if="p.owner" class="m-clip owner">{{ p.owner }}</bdi></span>
        <bdi v-if="p.tag" class="tag">{{ p.tag }}</bdi>
      </span>
    </template>
  </span>
</template>
<style scoped>
.member-label, .identity, .words { display: flex; align-items: center; min-width: 0; max-width: 100%; }
.pair { white-space: pre; }
.identity { flex-wrap: wrap; }
.owner { flex: none; max-width: min(100%, max(4.5em, 60%)); }
.tag { font-size: 0.86em; overflow-wrap: anywhere; white-space: normal; color: var(--muted); }
</style>
