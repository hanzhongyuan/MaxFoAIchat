<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AgentProfileDraft } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText } from '../host.ts'
import AgentFields from './AgentFields.vue'
import Sheet from './Sheet.vue'

const props = defineProps<{ agentId: string }>()
const emit = defineEmits<{ close: [] }>()
const { state, me, command, notify } = useDesk()
// Keep the draft and its revisions together even when a background sync arrives.
const agentId = props.agentId
const agent = computed(() => state.value.agents.find(a => a.id === agentId && a.ownerId === me && !a.manager))
const { revision, ...initial } = state.value.agentProfiles?.[agentId] ?? { revision: '' }
const catalogRevision = state.value.modelCatalog?.revision
const templateRevision = state.value.templateRevision
const latest = state.value.templates?.find(t => t.id === agent.value?.templateId)
const original = state.value.agentTemplates?.[agentId] ?? latest
const update = state.value.agentTemplateUpdates?.includes(agentId) && templateRevision && latest?.instructions
  ? latest : undefined
const draft = ref<AgentProfileDraft>(initial)
const busy = ref(false)
const error = ref('')
const compare = ref(false)
const upgrade = ref(false)
const resetCount = ref(0)
function reset() {
  draft.value = {}
  error.value = ''
  upgrade.value = compare.value = false
  resetCount.value++
}
async function save() {
  if (busy.value || !agent.value || props.agentId !== agentId) return
  busy.value = true
  error.value = ''
  try {
    const profile = { ...draft.value }
    const source = upgrade.value ? update : original
    const name = agent.value.name
    const defaults = source?.instructions?.replace('你是'+source.name, () => '你是'+name)
    if (!profile.instructions?.trim() || profile.instructions.trim() === defaults?.trim()) delete profile.instructions
    await command('agent.configure', {
      agentId, profile, revision, catalogRevision,
      ...(upgrade.value && { templateRevision })
    })
    notify('已保存智能体设置')
    emit('close')
  } catch (e) {
    error.value = errorText(e)
  } finally { busy.value = false }
}
</script>

<template>
  <Sheet title="编辑智能体" :width="550" :busy="busy" @close="emit('close')">
    <div v-if="agent && agentId === props.agentId" class="m-form">
      <div class="identity m-wrap">
        <strong>{{ agent.name }}</strong>
        <span class="m-muted">{{ agent.role }}</span>
      </div>
      <div v-if="original && update" class="update">
        <div class="m-row">
          <strong class="m-grow">{{ upgrade ? '已选新版，保存后生效' : '模板有新版本' }}</strong>
          <button type="button" class="m-link" :aria-expanded="compare" @click="compare = !compare">{{ compare ? '收起对照' : '对照新版' }}</button>
        </div>
        <template v-if="compare">
          <label class="m-label">当前模板<textarea class="m-input" readonly rows="5" :value="original.instructions"/></label>
          <label class="m-label">新版模板<textarea class="m-input" readonly rows="5" :value="update.instructions"/></label>
          <p v-if="update.role !== agent.role" class="m-muted">新版岗位已变化，请使用新版创建另一个智能体。</p>
          <template v-else>
            <p v-if="draft.instructions?.trim()" class="m-muted">将保留你正在编辑的工作指令。清空指令后才会采用模板中的内容。</p>
            <button class="m-btn m-sm" type="button" :disabled="busy" @click="upgrade = !upgrade; compare = false">
              {{ upgrade ? '保留当前模板' : '使用新版模板' }}
            </button>
          </template>
        </template>
      </div>
      <AgentFields :key="resetCount" v-model="draft" :disabled="busy"
        :template="upgrade ? update : original" :name="agent.name"/>
    </div>
    <p v-else class="m-error" role="alert">此智能体当前不可编辑。</p>
    <template #footer>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
      <div class="m-row footer">
        <button class="m-text" type="button" :disabled="busy || !agent" @click="reset">恢复默认</button>
        <span class="m-grow"></span>
        <button class="m-btn" type="button" :disabled="busy" @click="emit('close')">取消</button>
        <button class="m-primary" type="button" :disabled="busy || !agent" @click="save">{{ busy ? '正在保存…' : '保存' }}</button>
      </div>
    </template>
  </Sheet>
</template>
<style scoped>
.identity { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 10px; }
.identity strong { font-size: 16px; }
.update { display: grid; gap: 10px; padding: 12px; border-radius: 10px; background: var(--tint); }
.update strong { color: var(--accent-hover); font-size: 13px; }
.update .m-btn { justify-self: start; }
.m-error { margin-bottom: 8px; }
.footer { flex-wrap: wrap; }
</style>
