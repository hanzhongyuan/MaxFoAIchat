<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { CircleCheck, CircleHelp, LoaderCircle, RefreshCw } from 'lucide-vue-next'
import type { Command } from '../../src/shared/api.ts'

const props=defineProps<{command:Command}>()
const messages = {
  checking: '正在检测本机 Codex…',
  ready: '已检测到本机 Codex，已登录',
  missing: '未找到受支持的 Codex',
  unavailable: '暂时无法确认 Codex 登录状态',
  unsupported: '当前仅支持 Windows 和 macOS 版 Codex',
}
const status=ref<keyof typeof messages>('checking')
const busy=ref(false)
async function check() {
  if (busy.value) return
  busy.value=true
  status.value='checking'
  try {
    const result=await props.command('model.codexStatus')
    status.value=result==='ready'||result==='missing'||result==='unsupported' ? result : 'unavailable'
  } catch { status.value='unavailable' }
  finally { busy.value=false }
}
onMounted(check)
</script>

<template>
  <div class="codex-status">
    <div class="status-line">
      <span role="status" :class="{ready:status==='ready'}">
        <LoaderCircle v-if="busy" :size="16" class="m-spinner"/>
        <CircleCheck v-else-if="status==='ready'" :size="16"/>
        <CircleHelp v-else :size="16"/>
        {{ messages[status] }}
      </span>
      <button v-if="status!=='unsupported'" type="button" :disabled="busy" @click="check">
        <RefreshCw :size="13"/>重新检测
      </button>
    </div>
    <p v-if="status==='missing'">请安装 OpenAI 官方发布的 Codex（Windows 通过 Microsoft Store，macOS 通过 Codex 应用或官方 CLI），打开并登录，再点「重新检测」。也可改用 API。</p>
    <p v-else-if="status==='unavailable'">请在这台电脑上打开 Codex，确认已登录并能正常使用，再点「重新检测」。</p>
    <p v-else-if="status==='unsupported'">请改用兼容 Chat Completions 的 API。</p>
    <p v-else>模型名留空、强度选「服务默认」即可。无需 API Key，使用本机登录账号的额度。</p>
  </div>
</template>

<style scoped>
.codex-status { font-size:13px; line-height:1.65; color:#526970; min-width:0 }
.status-line,.status-line span,.status-line button {display:flex; align-items:center; gap:6px}
.status-line {justify-content:space-between; flex-wrap:wrap; margin-bottom:4px}
.status-line span {font-weight:500; color:#84540e}
.status-line span.ready,.status-line button {color:var(--accent)}
.status-line button {font-size:12px}
.status-line button:disabled {opacity:.55}
</style>
