<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { CopyRetention } from './index.ts'

const props = defineProps<{ policy: CopyRetention, busy: boolean }>()
const emit = defineEmits<{ save: [days: number | null] }>()
const policy = props.policy
const day = 86_400_000
const finished = policy.endedAt !== undefined && policy.expiresAt !== undefined
const current = finished ? Math.ceil((policy.expiresAt! - policy.endedAt!) / day) : policy.days ?? policy.defaultDays
const days = ref<number | ''>(current)
const reset = ref(false)
const consent = ref(false)
const limit = finished ? Math.min(current - 1, 3650) : 3650
const next = computed(() => reset.value ? policy.defaultDays : days.value)
const valid = computed(() => typeof next.value === 'number' && Number.isSafeInteger(next.value) &&
  next.value >= 0 && next.value <= limit && (finished || (reset.value ? policy.days !== null : policy.days !== next.value)))
const shorter = computed(() => valid.value && Number(next.value) < current)
const deadline = computed(() => policy.endedAt! + Number(next.value) * day)
const label = (n: number) => n ? '保留 ' + n + ' 天' : '立即清理'
const date = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false })
watch([days, reset], () => { consent.value = false })
</script>

<template>
  <details class="retention">
    <summary>
      <template v-if="finished">副本最晚于 {{ date(policy.expiresAt!) }} 到期</template>
      <template v-else>任务结束后{{ label(current) }}{{ policy.days === null ? '（默认）' : '（本任务）' }}</template>
      <span>{{ finished ? '提前清理' : '调整保留期' }}</span>
    </summary>
    <div class="m-form">
      <p v-if="finished" class="m-muted">从交付时刻 {{ date(policy.endedAt!) }} 起算，只能缩短。已清理的副本无法恢复。</p>
      <label v-if="!finished && policy.days !== null" class="m-check">
        <input type="checkbox" v-model="reset" :disabled="busy">
        跟随默认设置（当前{{ label(policy.defaultDays) }}）
      </label>
      <label class="m-label">结束后保留天数（0–{{ limit }}）
        <input aria-label="结束后保留天数" class="m-input" type="number" inputmode="numeric"
          min="0" :max="limit" step="1" v-model.number="days" :disabled="busy || reset">
      </label>
      <p class="m-muted">只影响本任务的临时副本。聊天记录和群附件、工作区原件、正式成果、备份和长期记忆均保留。离线设备下次同步时生效。</p>
      <p v-if="finished && valid" class="m-tip" role="status">
        {{ deadline <= Date.now() ? '保存后立即清理。' : '新期限为 ' + date(deadline) + '。若保存时已过期，将立即清理。' }}
      </p>
      <label v-if="shorter" class="m-check">
        <input type="checkbox" v-model="consent" :disabled="busy">
        <span>确认{{ finished ? '提前清理本任务的副本' : '将本任务改为结束后' + label(Number(next)) }}，清理后无法恢复。</span>
      </label>
      <div class="m-end">
        <button type="button" :class="shorter ? 'm-danger' : 'm-primary'"
          :disabled="busy || !valid || (shorter && !consent)" @click="emit('save', reset ? null : Number(days))">
          {{ finished ? '确认提前清理' : '保存本任务设置' }}
        </button>
      </div>
    </div>
  </details>
</template>

<style scoped>
.retention { font-size: 13px; }
summary { cursor: pointer; line-height: 1.7; }
summary span { margin-left: 8px; color: var(--accent); }
.retention .m-form { margin-top: 10px; }
</style>
