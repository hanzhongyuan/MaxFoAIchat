<script lang="ts">
import type { AppState } from '../../src/shared/api.ts'

/** Only the owner's current project or task appointment is configurable. */
export function editableManagers(state:AppState) {
  const me=state.session?.accountId
  if (!me || state.session?.locked) return []
  const cards=new Map(state.agents.filter(a=>a.ownerId===me && a.manager && !a.shared).map(a=>[a.id,a]))
  const rooms=new Map(state.conversations.map(room=>[room.id,room]))
  return state.conversations.flatMap(room=>{
    if ((room.kind!=='project' && room.kind!=='task') || !room.managerId || room.ownerId!==me || room.asAgentId ||
        room.viewerMembershipStale || !room.memberIds.includes(me) || !room.agentIds.includes(room.managerId)) return []
    const agent=cards.get(room.managerId)
    if (!agent) return []
    const parent=room.parentId && rooms.get(room.parentId)
    const title=parent ? parent.title+' / '+room.title : room.title
    return [{agent,room,title}]
  })
}
</script>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { AgentProfileDraft } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText } from '../host.ts'
import AgentFields from './AgentFields.vue'
import AgentCapabilities from './AgentCapabilities.vue'
import Sheet from './Sheet.vue'

const props = defineProps<{ agentId:string, managerRoom?:string, openCapabilities?:boolean }>()
const emit = defineEmits<{ close: [] }>()
const { state, me, command, notify } = useDesk()
// Keep the draft and its revisions together even when a background sync arrives.
const agentId = props.agentId
const roomId = props.managerRoom
const appointment = computed(() => roomId ? editableManagers(state.value).find(m=>m.room.id===roomId && m.agent.id===agentId) : undefined)
const agent = computed(() => {
  if (props.agentId!==agentId || props.managerRoom!==roomId || state.value.session?.accountId!==me || state.value.session.locked) return
  if (roomId) return appointment.value?.agent
  return state.value.agents.find(a => a.id===agentId && a.ownerId===me && !a.manager)
})
if (roomId) watch(agent, next=>{ if (!next) emit('close') })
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
const ready = ref(false)
const canSave = computed(()=>!!agent.value && !busy.value && (roomId ? ready.value :
  (draft.value.instructions?.length ?? 0) <= 8000 && (draft.value.projectInstructions?.length ?? 0) <= 8000))
function reset() {
  draft.value = {capabilities:{}}
  error.value = ''
  upgrade.value = compare.value = false
  resetCount.value++
}
async function save() {
  if (!canSave.value || !agent.value) return
  busy.value = true
  error.value = ''
  try {
    if (roomId) {
      await command('agent.capabilities.save',{agentId,revision,capabilities:draft.value.capabilities??{}})
      if (agent.value) {
        notify('已保存本群管理员的能力设置')
        emit('close')
      }
      return
    }
    const profile = { ...draft.value }
    const source = upgrade.value ? update : original
    const name = agent.value.name
    const defaults = source?.instructions?.replace('你是'+source.name, () => '你是'+name)
    if (!profile.instructions?.trim() || profile.instructions.trim() === defaults?.trim()) delete profile.instructions
    if (profile.projectInstructions?.trim()) profile.projectInstructions = profile.projectInstructions.trim()
    else delete profile.projectInstructions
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
  <Sheet :title="roomId?'管理员能力设置':'编辑智能体'" :width="550" :busy="busy" @close="emit('close')">
    <div v-if="agent && appointment" class="m-form">
      <div class="m-wrap">
        <strong>{{ appointment.title }}</strong>
        <p class="m-muted">只调整本群的 AI 管理员。默认可以安排群内工作，直接使用工具默认关闭。</p>
      </div>
      <AgentCapabilities v-model="draft.capabilities" :agent-id="agentId" :disabled="busy" manager @ready="ready=$event"/>
    </div>
    <div v-else-if="agent" class="m-form">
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
      <AgentFields v-model="draft" :disabled="busy" :agent-id="agentId" :reset-count="resetCount"
        :open-capabilities="openCapabilities" :template="upgrade ? update : original" :name="agent.name"/>
    </div>
    <p v-else class="m-error" role="alert">此智能体当前不可编辑。</p>
    <template #footer>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
      <div class="m-row footer">
        <button class="m-text" type="button" :disabled="!canSave" :title="roomId?'恢复默认能力':'恢复默认指令、模型和能力'" @click="reset">恢复默认</button>
        <span class="m-grow"></span>
        <button class="m-btn" type="button" :disabled="busy" @click="emit('close')">取消</button>
        <button class="m-primary" type="button" :disabled="!canSave" @click="save">{{ busy ? '正在保存…' : '保存' }}</button>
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
