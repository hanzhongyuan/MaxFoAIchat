<script setup lang="ts" generic="T">
import { computed, onBeforeUnmount, reactive, ref, type ObjectDirective } from 'vue'

const props = defineProps<{ items: readonly T[], rowHeight: number }>()
defineSlots<{ default(props: { items: readonly T[] }): unknown }>()
// Keep the first screen and the last button mounted for Tab / Shift+Tab entry.
// A focused block stays mounted when the pointer scrolls it out of view.
const size = 16
const enabled = typeof IntersectionObserver !== 'undefined'
const blocks = computed(() => {
  const rows = props.items
  const result = []
  for (let i = size; i < rows.length - 1; i += size) {
    result.push({ start: i, items: rows.slice(i, Math.min(i + size, rows.length - 1)) })
  }
  return result
})
const focused = ref(-1)
const visible = reactive(new Set<number>())
const heights = reactive(new Map<number, number>())
let observer: IntersectionObserver | undefined
const vObserve: ObjectDirective<HTMLElement> = {
  mounted(el) {
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.target.isConnected) continue
        const start = Number((entry.target as HTMLElement).dataset.start)
        if (entry.isIntersecting) visible.add(start)
        else if (visible.delete(start) && entry.boundingClientRect.height) {
          // Unread counts and duplicate-name labels can make a row taller.
          heights.set(start, entry.boundingClientRect.height)
        }
      }
    }, { root: el.closest('.m-scroll'), rootMargin: '640px 0px' })
    observer.observe(el)
  },
  unmounted(el) {
    observer?.unobserve(el)
    const start = Number(el.dataset.start)
    visible.delete(start)
    heights.delete(start)
    if (focused.value === start) focused.value = -1
  }
}
onBeforeUnmount(() => observer?.disconnect())
</script>
<template>
  <slot v-if="!enabled || items.length <= size * 2" :items="items"/>
  <template v-else>
    <slot :items="items.slice(0,size)"/>
    <div v-for="block in blocks" :key="block.start" v-observe :data-start="block.start"
      class="list-block" @focusin="focused=block.start" @focusout="focused=-1">
      <slot v-if="visible.has(block.start) || focused===block.start" :items="block.items"/>
      <div v-else :style="{ height:(heights.get(block.start) ?? rowHeight*block.items.length)+'px' }" aria-hidden="true"/>
    </div>
    <slot :items="items.slice(-1)"/>
  </template>
</template>
<style scoped>
.list-block { display: flow-root; }
</style>
