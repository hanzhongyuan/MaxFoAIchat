<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ArrowUpRight, Search } from 'lucide-vue-next'
import Sheet from './Sheet.vue'
import { searchSettings, type SettingLink, type SettingsTab } from './setting-directory.ts'

const props = defineProps<{ tabs: readonly {id: SettingsTab, name: string}[], standalone?:boolean }>()
const emit = defineEmits<{ close: [], choose: [target: SettingLink] }>()
const query = ref('')
const list = ref<HTMLElement>()
const cursor = ref(0)
const results = computed(() => searchSettings(query.value, props.tabs, props.standalone))
watch(query, () => { cursor.value = 0; list.value?.scrollTo(0,0) })
function move(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || !results.value.length) return
  if (event.key === 'Enter') {
    event.preventDefault()
    emit('choose', results.value[cursor.value])
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const count = results.value.length
    cursor.value = (count + cursor.value + (event.key === 'ArrowDown' ? 1 : -1)) % count
    list.value?.children[cursor.value]?.scrollIntoView({block:'nearest'})
  }
}
</script>

<template>
  <Sheet title="搜索设置" @close="emit('close')">
    <div class="mf-find">
      <Search :size="17"/>
      <input v-model="query" type="search" aria-label="查找设置项" autofocus autocomplete="off" maxlength="80"
             placeholder="搜索名称或功能，例如 续写、工具安装、字号" @keydown="move">
    </div>
    <p class="mf-note" role="status">{{ results.length ? '找到 ' + results.length + ' 项' : '没有匹配的设置，请尝试其他关键词。' }}</p>
    <div v-if="results.length" ref="list" class="finder">
      <button v-for="(row,index) in results" :key="row.tab+row.title" type="button" :class="{current:index===cursor}"
              @click="emit('choose', row)" @focus="cursor = index">
        <span class="mf-copy"><strong>{{ row.title }}</strong><small>{{ row.category }} · {{ row.detail }}</small></span>
        <ArrowUpRight :size="16" aria-hidden="true"/>
      </button>
    </div>
  </Sheet>
</template>

<style scoped>
.finder { display: grid; gap: 3px; overflow-y: auto; min-width: 0; max-height: min(48vh,460px); overscroll-behavior: contain; }
.finder button { display: flex; gap: 12px; align-items: center; text-align: left; padding: 10px 14px; border-radius: 9px; }
.finder button:hover { background: var(--soft); }
.finder .current, .finder button:focus-visible { background: var(--tint); color: var(--accent-hover); }
</style>
