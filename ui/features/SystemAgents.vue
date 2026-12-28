<script setup lang="ts">
import { ChevronDown } from 'lucide-vue-next'
import { coreAgents } from '../../src/shared/system-agents.ts'

const fields = [
  ['trigger', '何时介入'],
  ['inputs', '可用资料'],
  ['instructions', '职责与边界'],
  ['output', '工作结果'],
  ['fallback', '遇到问题时'],
] as const
</script>

<template>
  <section aria-label="系统岗位说明">
    <h3 class="mf-heading">系统岗位说明</h3>
    <div class="mf-box">
      <details v-for="(agent, id) in coreAgents" :key="id" :open="id === 'manager'">
        <summary>
          <strong>{{ agent.name }}</strong>
          <span v-if="id === 'manager' || id === 'experience'" class="mf-note">无需单独选模型</span>
          <ChevronDown :size="16" aria-hidden="true" />
        </summary>
        <dl>
          <template v-for="[field, label] in fields" :key="field">
            <dt>{{ label }}</dt>
            <dd class="mf-text">{{ agent[field] }}</dd>
          </template>
        </dl>
      </details>
    </div>
  </section>
</template>

<style scoped>
summary {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 46px;
  padding: 10px 16px;
  cursor: pointer;
  border-radius: 10px;
}
summary::-webkit-details-marker { display: none; }
summary:hover { background: var(--soft); }
summary svg { margin-left: auto; flex: none; color: var(--muted); }
details[open] summary { color: var(--accent-hover); }
details[open] summary svg { transform: rotate(180deg); }
dl {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 10px 18px;
  padding: 3px 16px 16px;
  margin: 0;
  font-size: 13px;
  line-height: 1.75;
}
dt { color: var(--muted); }
dd { margin: 0; }
@media (max-width: 540px) {
  summary { gap: 6px; padding-inline: 12px; }
  summary .mf-note { font-size: 12px; }
  dl { padding-inline: 12px; grid-template-columns: minmax(0, 1fr); gap: 2px; }
  dd + dt { margin-top: 7px; }
}
</style>
