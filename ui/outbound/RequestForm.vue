<script setup lang="ts">
import { computed, reactive } from 'vue'
import Sheet from '../features/Sheet.vue'
import { filters, modes, type Draft } from './model.ts'

const props = defineProps<{ sender: Draft['sender'], initial?: Draft, busy: boolean, error: string }>()
const emit = defineEmits<{ submit: [draft: Draft], close: [] }>()
const source = props.initial
const draft = reactive<Draft>({
  sender: props.sender, recipient: source?.recipient ?? '', title: source?.title ?? '',
  version: source?.version ?? '', text: source?.text ?? '', mode: source?.mode ?? 'dynamic',
  filter: source?.filter ?? 'allow', interrupt: source?.interrupt ?? false,
})
const needsApproval = computed(() => draft.mode === 'dynamic' || draft.mode === 'fixed')
const ready = computed(() => [draft.recipient, draft.title, draft.version, draft.text].every(value => value.trim()))
function submit() {
  if (props.busy || !ready.value) return
  emit('submit', {
    ...draft, recipient: draft.recipient.trim(), title: draft.title.trim(), version: draft.version.trim(),
    filter: needsApproval.value ? draft.filter : 'allow',
    interrupt: needsApproval.value && draft.filter === 'allow' && draft.interrupt,
  })
}
</script>

<template>
  <Sheet title="新建模拟申请" :busy="busy" :error="error" @close="emit('close')">
    <p class="mf-note">模拟发件账号 {{ draft.sender }} · 仅保存在本机，不会外发。请填写虚构资料。</p>
    <div class="mf-form" spellcheck="false">
      <div class="mf-columns">
        <label>收件人<input v-model="draft.recipient" autofocus autocomplete="off" maxlength="120" placeholder="例如 甲" :disabled="busy"></label>
        <label>内容版本<input v-model="draft.version" autocomplete="off" maxlength="64" placeholder="例如 第 2 版" :disabled="busy"></label>
      </div>
      <label>标题<input v-model="draft.title" autocomplete="off" maxlength="160" placeholder="例如 季度报告" :disabled="busy"></label>
      <label>正文<textarea v-model="draft.text" autocomplete="off" rows="4" maxlength="16000" placeholder="输入用于核对的模拟正文" :disabled="busy"></textarea></label>
      <label>模拟方式
        <select v-model="draft.mode" aria-label="模拟方式" :disabled="busy">
          <option v-for="(label, mode) in modes" :key="mode" :value="mode">{{ label }}</option>
        </select>
      </label>
      <template v-if="needsApproval">
        <label>批准后处理
          <select v-model="draft.filter" aria-label="批准后处理" :disabled="busy">
            <option v-for="(label, filter) in filters" :key="filter" :value="filter">{{ label }}</option>
          </select>
        </label>
        <label v-if="draft.filter === 'allow'" class="mf-check">
          <input v-model="draft.interrupt" type="checkbox" :disabled="busy">模拟发送后回执中断
        </label>
        <p v-else class="mf-note">{{ draft.filter === 'deny' ? '模拟在调用发送工具之前终止。' : '收件人或内容一旦变化，原批准即失效。' }}</p>
      </template>
      <p v-else class="mf-note">{{ draft.mode === 'suggest' ? '仅记录建议，不进入审批和发送流程。' : '无法在执行前核对参数，系统将直接拦截。' }}</p>
    </div>
    <template #actions>
      <button class="mf-btn" :disabled="busy" @click="emit('close')">取消</button>
      <button class="mf-btn primary" :disabled="busy || !ready" @click="submit">
        {{ needsApproval ? '提交审批' : draft.mode === 'suggest' ? '生成建议' : '检查能否执行' }}
      </button>
    </template>
  </Sheet>
</template>
