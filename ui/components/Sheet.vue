<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, useId } from 'vue'
import { X } from 'lucide-vue-next'
const props = withDefaults(defineProps<{ title: string, width?: number, busy?: boolean, required?: boolean }>(), { width: 460 })
const emit = defineEmits<{ close: [] }>()
const panel = ref<HTMLDialogElement>()
const label = useId()
function close() {
  if (!props.required && !props.busy) emit('close')
}
onMounted(() => {
  panel.value?.showModal()
  panel.value?.querySelector<HTMLElement>('[data-focus]')?.focus()
})
onBeforeUnmount(() => panel.value?.close())
</script>
<template>
  <dialog ref="panel" :aria-labelledby="label" :style="{width: width + 'px'}" @cancel.prevent="close" @click.self="close">
    <section class="sheet">
      <div class="sheet-title m-row">
        <h2 :id="label" class="m-grow m-clip">{{ title }}</h2>
        <button v-if="!required" class="m-icon" aria-label="关闭" :disabled="busy" type="button" @click="close"><X :size="19"/></button>
      </div>
      <div class="sheet-body m-scroll"><slot /></div>
      <div v-if="$slots.footer" class="sheet-footer"><slot name="footer" /></div>
    </section>
  </dialog>
</template>
<style scoped>
dialog { max-width: calc(100vw - 26px); max-height: calc(100dvh - 26px); padding: 0; color: var(--ink); border: none; border-radius: 17px; box-shadow: var(--shadow); overflow: hidden; }
dialog[open] { animation: m-in .17s ease-out; }
dialog::backdrop { background: #092e364d; backdrop-filter: blur(3px); }
.sheet { display: flex; flex-direction: column; max-height: calc(100dvh - 26px); }
.sheet-title { padding: 17px 16px 14px 24px; min-height: 64px; }
.sheet-title h2 { font-size: 18px; }
.sheet-body { padding: 6px 24px 24px; }
.sheet-footer { padding: 16px 24px; border-top: 1px solid var(--line); }
@media (max-width: 460px) {
  .sheet-title { padding: 12px 10px 6px 17px; }
  .sheet-body, .sheet-footer { padding-inline: 17px; }
}
</style>
