<script setup lang="ts">
import { ref, useId } from 'vue'
import { ChevronDown } from 'lucide-vue-next'
import type { Command } from '../../src/shared/api.ts'
import type { SystemRoleId } from '../../src/shared/system-roles.ts'
import type { Notice } from '../host.ts'
import SystemRoleDetail from '../components/SystemRoleDetail.vue'
import { roleNames } from './model-options.ts'

defineProps<{ role: SystemRoleId, command: Command }>()
const detailId = useId()
const expanded = ref(false)
const notice = ref<{ message: string, error: boolean }>()
const notify: Notice = (message, kind) => { notice.value = { message, error: kind === 'error' } }
function toggle() {
  notice.value = undefined
  expanded.value = !expanded.value
}
</script>

<template>
  <section class="mf-block" :aria-label="roleNames[role] + '岗位设置'">
    <div class="assignment">
      <h4>{{ roleNames[role] }}</h4>
      <slot name="controls" />
      <button type="button" class="mf-link detail-toggle" :aria-expanded="expanded"
        :aria-controls="detailId" :aria-label="roleNames[role] + '工作指令与记录'" @click="toggle">
        {{ expanded ? '收起详情' : '指令与记录' }}<ChevronDown :size="15" aria-hidden="true"/>
      </button>
    </div>
    <slot />
    <div :id="detailId" v-show="expanded" class="role-detail">
      <p v-if="notice" :class="notice.error ? 'mf-warning' : 'mf-feedback'" :role="notice.error ? 'alert' : 'status'">
        {{ notice.message }}
      </p>
      <SystemRoleDetail v-if="expanded" :role="role" :command="command" :notify="notify" />
    </div>
  </section>
</template>

<style scoped>
.mf-block { padding-block: 12px; }
.assignment {
  display: grid;
  grid-template-columns: 90px minmax(0, 1fr) minmax(156px, .72fr) max-content;
  align-items: center;
  gap: 12px;
}
.detail-toggle { justify-self: end; }
.detail-toggle[aria-expanded=true] svg { transform: rotate(180deg); }
.role-detail { min-width: 0; padding-block: 4px; }
.role-detail > p { margin-bottom: 12px; }
@media (max-width: 920px) {
  .assignment { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
  .detail-toggle { grid-area: 1 / 2; }
}
@media (max-width: 450px) {
  .assignment { grid-template-columns: minmax(0, 1fr) max-content; }
  .assignment :slotted(select) { grid-column: 1 / -1; }
}
</style>
