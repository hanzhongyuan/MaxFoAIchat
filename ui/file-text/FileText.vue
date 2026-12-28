<script setup lang="ts">
import { FileText as FileIcon, RefreshCw } from 'lucide-vue-next'
import type { Conversation, Message } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { useFilePanel } from './useFilePanel.ts'
import GrantPanel from './GrantPanel.vue'
import OwnerFile from './OwnerFile.vue'

const props = defineProps<{ chat: Conversation, history: Message[] }>()
const desk = useDesk()
const { state } = desk
const { owner, scope, visible, busy, error, status, options, closed, restore, confirmed, path, invalid, file, name, close, run, refresh, select } =
  useFilePanel(props, desk)
</script>

<template>
  <button v-if="scope" type="button" class="m-text entry" aria-haspopup="dialog" @click="refresh">
    <FileIcon :size="15"/>{{ closed ? '核对单文件写入' : '单文件协作' }}
  </button>
  <Sheet v-if="visible && scope" :title="closed ? '核对单文件写入' : '单文件协作'" :width="620" :busy="busy" @close="close">
    <div class="m-form panel">
      <div class="m-row">
        <strong class="m-grow">{{ chat.title }}</strong>
        <button type="button" class="m-text" :disabled="busy" @click="refresh"><RefreshCw :size="14"/>刷新</button>
      </div>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
      <p v-else-if="status" role="status">{{ status }}</p>
      <template v-else-if="owner && restore">
        <p class="m-tip">写入中断，原件已改名，原路径目前为空。只将原件放回原路径，若已有文件则停止。候选未交付，也不会重新提交。</p>
        <dl class="restore">
          <dt>原路径</dt><dd>{{ restore.path }}</dd>
          <dt>原件版本</dt><dd>{{ restore.baseVersion }}</dd>
          <dt>候选版本</dt><dd>{{ restore.version }}</dd>
          <dt>操作号</dt><dd>{{ restore.operationId }}</dd>
          <dt>尝试号</dt><dd>{{ restore.attemptId }}</dd>
        </dl>
        <label class="m-check"><input type="checkbox" v-model="confirmed" :disabled="busy">
          我已核对路径和原件版本，确认只恢复这份原件，不覆盖已有文件。
        </label>
        <div class="m-end">
          <button type="button" class="m-btn" :disabled="busy" @click="close">暂不恢复</button>
          <button type="button" class="m-primary" :disabled="busy || !confirmed" @click="run('restore', {})">确认恢复原件</button>
        </div>
      </template>
      <template v-else-if="options">
        <OwnerFile v-if="file && owner && options.canSelect && !closed" :file="file" :options="options" :history="history"
          :run="run" :busy="busy" :name="name" @back="file = undefined"/>
        <template v-else>
          <template v-if="owner">
            <p v-if="closed" class="m-muted">项目已结项。{{ options.pending.length ? '仅可核对本机先前的写入，必要时恢复原件。' : '本机没有待核对的写入。' }}</p>
            <div v-for="row in options.pending" :key="row.id" class="m-tip">
              <strong>写入结果待核对 · {{ row.path }}</strong>
              <p>版本 {{ row.version }}</p>
              <p>核对前暂停新写入。核对会中止尚未开始的写入，不会重新提交。</p>
              <button type="button" class="m-text" :disabled="busy" @click="run('reconcile', { id: row.id, version: row.version })">
                仅核对原操作
              </button>
            </div>
            <template v-if="options.canSelect">
              <label class="m-label">工作区文件相对路径
                <span class="m-muted">{{ state.settings?.workspace }}</span>
                <input v-model="path" class="m-input" maxlength="1024" placeholder="例如 周报/进展.md" autocomplete="off"
                  spellcheck="false" :disabled="busy" @keydown.enter.prevent="select">
              </label>
              <div class="m-row">
                <span class="m-muted m-grow">{{ invalid || '已有的 UTF-8 文本，限 .md 或 .txt，最大 100 KiB。' }}</span>
                <button class="m-primary" :disabled="busy || !path || !!invalid" @click="select">选择文件</button>
              </div>
            </template>
            <p v-else-if="!closed" class="m-muted">选择文件、分享和验收需在负责调度的工作区设备上进行。可在项目调度中核对接管状态。</p>
          </template>
          <template v-else>
            <div class="m-muted">
              <p>本机 {{ state.session?.deviceId }}</p>
              <p>登记后，群主可在 30 分钟内授权这台设备。提交候选和只读需分别登记。</p>
            </div>
            <div class="m-end">
              <button class="m-btn" :disabled="busy" @click="run('request', { right: 'write', confirmed: true })">登记提交</button>
              <button class="m-btn" :disabled="busy" @click="run('request', { right: 'read', confirmed: true })">登记只读</button>
            </div>
          </template>
          <GrantPanel v-if="options.grants.length" :chat="chat" :options="options" :history="history"
            :run="run" :busy="busy" :name="name"/>
          <p v-else-if="!closed" class="m-muted">暂无有效授权。</p>
        </template>
      </template>
      <p v-if="busy" class="m-muted" role="status">正在核对…</p>
    </div>
  </Sheet>
</template>

<style scoped>
.entry { margin-top:9px }
.restore { display:grid; grid-template-columns:auto minmax(0,1fr); gap:7px 12px; margin:0; font-size:13px }
.restore dt { color:var(--muted) }
.restore dd { margin:0 }
.panel { overflow-wrap:anywhere; gap:14px }
.panel :deep(.m-form) { gap:12px; min-width:0 }
.panel :deep(.m-label) { grid-template-columns:minmax(0, 1fr) }
.panel :deep(.m-check) { align-items:flex-start }
.panel :deep(input[type="checkbox"]) { margin-top:2px }
</style>
