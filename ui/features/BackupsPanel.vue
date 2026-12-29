<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Archive, Download, FileCheck, RefreshCw, Search } from 'lucide-vue-next'
import { downloadAttachment, fileSize } from '../view.ts'
import { useAction, type FeatureProps } from './actions.ts'
import RestoreInventory from '../restore-inventory/RestoreInventory.vue'

interface Backup { id:string, name:string, size:number, version:string }
const props = defineProps<FeatureProps>()
const { busy, error, run } = useAction(props)
const backups = ref<Backup[]>()
const saving = ref('')
const query = ref('')
const filtered = computed(() => (backups.value ?? []).filter(item => (item.name + ' ' + item.version)
  .toLowerCase().includes(query.value.trim().toLowerCase())))
let generation = 0
async function load() {
  if (busy.value || !props.state.online) return
  const requested = ++generation
  await run('backup.list', {}, response => {
    if (requested !== generation) return
    if (!Array.isArray(response)) throw new Error('未获取备份列表，请检查服务后重试')
    backups.value = response
  })
  if (error.value) backups.value = undefined
}
watch(() => props.state.online, online => {
  generation++
  if (!online) backups.value = undefined
  else void load()
}, {immediate:true})
async function download(item: Backup) {
  if (busy.value || !props.state.online) return
  const requested = generation
  saving.value = item.id
  await run('backup.download', { id:item.id }, result => {
    if (requested !== generation) return
    if (!result || typeof result !== 'object' || !('name' in result) || typeof result.name !== 'string'
      || !('base64' in result) || typeof result.base64 !== 'string') throw new Error('未收到完整文件，无法下载')
    downloadAttachment(result.name, result.base64)
  })
  saving.value = ''
}
</script>

<template>
  <div class="mf-stack">
    <div class="mf-line">
      <p class="mf-note">{{ state.standalone===true ? '这里只列出正式成果的本机备份副本。' : '仅列出已备份的正式成果。最新交付可能还在原设备上。' }}聊天附件请到原会话中下载。</p>
      <div class="mf-buttons">
        <RestoreInventory :state="state" :command="command"/>
        <button class="mf-btn" :disabled="busy || !state.online" @click="load"><RefreshCw :size="15" />刷新</button>
      </div>
    </div>
    <p v-if="error" class="mf-warning" role="alert">{{ error }}</p>
    <p v-if="!state.online" class="mf-note">请连接协作服务后再查看备份。</p>
    <template v-else-if="backups?.length">
      <label class="mf-find"><Search :size="16" /><input v-model="query" type="search" aria-label="查找备份" placeholder="按文件名或版本查找"></label>
      <div v-if="filtered.length" class="mf-box">
        <div v-for="item of filtered" :key="item.id" class="mf-row">
          <FileCheck :size="18" />
          <div class="mf-copy"><h4>{{ item.name }}</h4><p>版本 {{ item.version }} · {{ fileSize(item.size) }}</p></div>
          <button class="mf-btn" :disabled="busy" @click="download(item)"><Download :size="15" />{{ saving === item.id ? '下载中…' : '下载副本' }}</button>
        </div>
      </div>
      <p v-else class="mf-note">没有匹配的备份。</p>
    </template>
    <p v-else-if="busy" class="mf-note" role="status">正在获取备份列表…</p>
    <div v-else-if="backups" class="mf-empty"><Archive :size="34" /><h3>暂无成果备份</h3><p>将成果保存到工作区后，可以打开任务详情，选择「单独备份」。</p></div>
  </div>
</template>
