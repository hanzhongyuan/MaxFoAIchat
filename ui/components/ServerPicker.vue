<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ChevronDown, Globe2, LoaderCircle, Trash2 } from 'lucide-vue-next'
import type { ServerList } from '../../desktop/bridge'
import Sheet from './Sheet.vue'

const props = defineProps<{ disabled: boolean }>()
const emit = defineEmits<{ switching: [value: boolean] }>()
const desktop = window.maxfoDesktop
const servers = ref<ServerList>()
const dialog = ref<'add' | 'manage'>()
const address = ref('')
const busy = ref(false)
const error = ref('')
const choices = computed(() => servers.value ? [servers.value.primary, ...servers.value.saved] : [])
const removable = computed(() => servers.value?.saved.filter(entry => entry !== servers.value?.current) ?? [])
const host = (origin: string) => new URL(origin).host
const alreadyCurrent = '当前已在使用这台服务器。'

onMounted(async () => {
  if (!desktop?.getServers) return
  try { servers.value = await desktop.getServers() ?? undefined }
  catch { error.value = '读取服务器列表失败，请重启客户端。' }
})

function close() {
  if (busy.value) return
  address.value = error.value = ''
  dialog.value = undefined
}

async function switchTo(value: string) {
  const target = value.trim()
  if (!desktop || busy.value || props.disabled || !target) return
  if (target === servers.value?.current) {
    error.value = alreadyCurrent
    return
  }
  error.value = ''
  busy.value = true
  emit('switching', true)
  try {
    const result = await desktop.switchServer(target)
    if ('restarting' in result) return
    if ('error' in result) error.value = result.error
    else error.value = alreadyCurrent
  } catch { error.value = '切换失败，请重试。' }
  busy.value = false
  emit('switching', false)
}

function choose(event: Event) {
  const field = event.currentTarget as HTMLSelectElement
  const value = field.value
  // The host still belongs to the old service until the new client starts.
  field.value = servers.value!.current
  if (props.disabled || busy.value) return
  error.value = ''
  if (value === 'add' || value === 'manage') dialog.value = value
  else void switchTo(value)
}

async function forget(origin: string) {
  if (busy.value || !desktop) return
  busy.value = true
  error.value = ''
  try { servers.value = await desktop.forgetServer(origin) }
  catch { error.value = '未能移除服务器地址，请稍后重试。' }
  finally { busy.value = false }
}
</script>

<template>
  <label v-if="servers" class="server-picker" :title="servers.current">
    <Globe2 :size="15" aria-hidden="true" />
    <span>服务器</span>
    <select aria-label="服务器" :value="servers.current" :disabled="disabled || busy" @change="choose">
      <option v-for="entry in choices" :key="entry" :value="entry">{{ host(entry) }}</option>
      <option value="add">＋ 添加服务器…</option>
      <option v-if="removable.length" value="manage">管理服务器列表…</option>
    </select>
    <ChevronDown :size="15" aria-hidden="true" />
  </label>
  <p v-if="error && !dialog" class="m-error" role="alert">{{ error }}</p>
  <Teleport to="body">
    <Sheet v-if="dialog" :title="dialog === 'add' ? '添加服务器' : '管理服务器列表'" :width="370" :busy="busy" @close="close">
      <form v-if="dialog === 'add'" class="m-form" @submit.prevent="switchTo(address)">
        <label class="m-label">服务器地址
          <input v-model="address" @input="error = ''" class="m-input" data-focus maxlength="300" required :disabled="busy" autocomplete="off"
            spellcheck="false" inputmode="url" placeholder="chat.example.com">
        </label>
        <p class="m-muted">请填写可信的 HTTPS 地址，可以带端口。切换后客户端会自动重启，各服务器的账号和消息分开保存。</p>
        <p v-if="error" class="m-error" role="alert">{{ error }}</p>
        <div class="m-row actions">
          <button type="button" class="m-btn" :disabled="busy" @click="close">取消</button>
          <button type="submit" class="m-primary" :disabled="busy || !address.trim()">
            <LoaderCircle v-if="busy" class="m-spinner" :size="15" />{{ busy ? '正在连接…' : '添加并切换' }}
          </button>
        </div>
      </form>
      <div v-else class="m-form">
        <p class="m-muted">仅移除列表里的地址，保留本地资料。默认服务器和当前使用的服务器会保留。</p>
        <p v-if="error" class="m-error" role="alert">{{ error }}</p>
        <div v-for="entry in removable" :key="entry" class="m-row">
          <span class="m-grow m-clip" :title="entry">{{ host(entry) }}</span>
          <button type="button" class="m-icon" :aria-label="'移除 '+host(entry)" :disabled="busy" @click="forget(entry)"><Trash2 :size="16"/></button>
        </div>
        <div class="m-row actions"><button type="button" class="m-btn" :disabled="busy" @click="close">完成</button></div>
      </div>
    </Sheet>
  </Teleport>
</template>

<style scoped>
.server-picker {
  display: flex; align-items: center; position: relative; gap: 6px; height: 32px; min-width: 0;
  padding: 0 10px; border-radius: 9px; font-size: 13px; color: #536e74; cursor: pointer;
}
.server-picker:hover, .server-picker:focus-within { background: #e6f4f1; color: #116d66; }
.server-picker svg, .server-picker span { flex: none; pointer-events: none; }
.server-picker svg:last-child { margin-left: auto; }
.server-picker select {
  position: absolute; inset: 0; width: 100%; height: 100%; padding: 0 32px 0 79px; border: 0; outline: 0; background: transparent;
  cursor: pointer; text-overflow: ellipsis; appearance: none; color: #204c50; font-weight: 500;
}
.server-picker select:disabled { cursor: default; }
.server-picker select:focus-visible { outline: 2px solid var(--accent); border-radius: 4px; }
.actions { justify-content: flex-end; }
</style>
