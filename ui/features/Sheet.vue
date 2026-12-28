<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { X } from 'lucide-vue-next'

defineProps<{ title: string, busy?: boolean, error?: string }>()
const emit = defineEmits<{ close: [] }>()
const heading = useId()
const el = ref<HTMLDialogElement>()
onMounted(() => el.value?.showModal())
onBeforeUnmount(() => el.value?.close())
</script>

<template>
  <dialog ref="el" class="mf-sheet" :aria-labelledby="heading" @cancel.prevent="!busy && emit('close')">
    <header class="mf-line">
      <h3 :id="heading">{{ title }}</h3>
      <button class="mf-icon" type="button" aria-label="关闭弹窗" :disabled="busy" @click="emit('close')">
        <X :size="18" />
      </button>
    </header>
    <slot />
    <p v-if="error" class="mf-warning" role="alert">{{ error }}</p>
    <div class="mf-buttons"><slot name="actions" /></div>
  </dialog>
</template>
