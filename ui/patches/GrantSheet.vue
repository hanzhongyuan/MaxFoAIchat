<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { PatchGrant } from '../../src/shared/patches.ts'
import Sheet from '../features/Sheet.vue'
import { displayDirectory } from '../directory-grant/index.ts'
import { replacementDirectoryError } from './index.ts'

const props = defineProps<{
  room: string, workspace: string, grant: PatchGrant | null, enabled: boolean, busy: boolean, error: string
}>()
const emit = defineEmits<{ close: [], revoke: [], authorize: [directory: string, type: PatchGrant['type']] }>()
const directory = ref('')
const type = ref<PatchGrant['type']>('md')
const confirmed = ref(false)
const invalid = computed(() => replacementDirectoryError(directory.value))
watch([directory, type], () => { confirmed.value = false })
function authorize() {
  if (!props.enabled || props.busy || props.grant || invalid.value || !confirmed.value) return
  confirmed.value = false
  emit('authorize', directory.value.replaceAll('\\', '/'), type.value)
}
</script>

<template>
  <Sheet title="本群目录替换授权" :busy="busy" :error="error" @close="emit('close')">
    <strong>{{ room }}</strong>
    <template v-if="grant">
      <p v-if="!grant.available" class="mf-warning">原目录不可用，已暂停按授权替换。你仍可撤销授权。</p>
      <div class="mf-preview">
        <strong>仅替换该目录下已有的 .{{ grant.type }} 文件，不含下级目录。</strong>
        <p>{{ grant.available ? displayDirectory(workspace, grant.directory) : '原工作区子目录 · ' + grant.directory }}</p>
      </div>
      <p>撤销后需逐次批准替换，已提交的文件保持不变。</p>
    </template>
    <template v-else-if="enabled">
      <p>默认逐次批准。授权后，群主可在验收合并稿时直接替换本机原文件。可随时撤销。</p>
      <label>正式成果目录下的子目录
        <input v-model="directory" maxlength="1024" autocomplete="off" spellcheck="false" :disabled="busy"
               placeholder="例如 报告/周报" @keydown.enter.prevent>
      </label>
      <label>报告文件类型
        <select v-model="type" :disabled="busy">
          <option value="md">Markdown（.md）</option>
          <option value="txt">纯文本（.txt）</option>
        </select>
      </label>
      <p v-if="invalid" class="mf-note">{{ invalid }}</p>
      <div v-else class="mf-preview">
        <strong>仅替换该目录下已有的 .{{ type }} 文件，不含下级目录。</strong>
        <p>{{ displayDirectory(workspace, directory) }}</p>
      </div>
      <label class="mf-check">
        <input type="checkbox" v-model="confirmed" :disabled="busy || !!invalid">
        我已核对群名、目录和类型，允许验收时替换原文件
      </label>
    </template>
    <p v-else>本群暂无替换授权。请先在本机取得工作区交付权限。</p>
    <template #actions>
      <button type="button" class="mf-btn" :disabled="busy" @click="emit('close')">取消</button>
      <button v-if="grant" type="button" class="mf-btn primary danger" :disabled="busy" @click="emit('revoke')">撤销替换授权</button>
      <button v-else-if="enabled" type="button" class="mf-btn primary" :disabled="busy || !confirmed || !!invalid"
              @click="authorize">确认授权替换</button>
    </template>
  </Sheet>
</template>
