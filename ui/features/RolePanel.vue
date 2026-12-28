<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ArrowRight, Copy } from 'lucide-vue-next'
import { modelRoles, type ModelRole, type ModelSettings } from '../../src/shared/api.ts'
import type { ModelAssignments, ModelProfile } from '../../src/shared/model-catalog.ts'
import { snapshot, useAction } from './actions.ts'
import { efforts, providers, roleNames, type CatalogProps } from './model-options.ts'
import Sheet from './Sheet.vue'
import SystemAgents from './SystemAgents.vue'

const props = defineProps<CatalogProps>()
const emit = defineEmits<{ models: [] }>()
const { busy, error, success, run, notify } = useAction(props)
const confirm = ref(false)
const draft = ref<ModelAssignments>({})
const baseline = ref('')
const initial = ref('')
const revision = computed(() => props.catalog.revision)
const profiles = computed(() => new Map(props.catalog.profiles.map(profile => [profile.id, profile])))
const selected = (role: ModelRole) => profiles.value.get(draft.value[role]?.profileId ?? '')
const chat = computed(() => selected('chat'))
const demo = computed(() => chat.value?.provider === 'demo')
const options = computed(() => props.catalog.profiles.filter(p => (p.provider === 'demo') === demo.value))
const review = computed(() => selected('review'))
const switched = ref(false)

function serialized() {
  return snapshot(modelRoles.map(id => [draft.value[id]?.profileId, draft.value[id]?.effort]))
}
const dirty = computed(() => serialized() !== initial.value)
const conflict = computed(() => revision.value !== baseline.value)
const blocked = computed(() => busy.value || conflict.value || !dirty.value || !chat.value)
function reset() {
  confirm.value = switched.value = false
  draft.value = JSON.parse(snapshot(props.catalog.assignments))
  initial.value = serialized()
  baseline.value = revision.value
  error.value = success.value = ''
}
reset()
watch(revision, () => { if (!dirty.value) reset() })

function choose(id: ModelRole, event: Event) {
  const profileId = (event.target as HTMLSelectElement).value
  if (!profileId && id !== 'chat') {
    delete draft.value[id]
    return
  }
  const profile = profiles.value.get(profileId)
  if (!profile) return
  if (id === 'chat' && (profile.provider === 'demo') !== demo.value) {
    // Switching out of the simulator never implies consent to send material
    // for any other role. The user can opt in again before confirming.
    draft.value = {}
    switched.value = true
  }
  draft.value[id] = { profileId }
}
function effort(id: ModelRole, event: Event) {
  const assignment = draft.value[id]
  if (!assignment) return
  const value = (event.target as HTMLSelectElement).value
  if (value) assignment.effort = value as ModelSettings['effort']
  else delete assignment.effort
}
function assignAll() {
  const current = draft.value.chat
  if (!current) return
  for (const id of modelRoles) draft.value[id] = { ...current }
  switched.value = false
}
function label(profile: ModelProfile) {
  if (profile.provider === 'demo') return '仅供体验，不调用真实模型'
  return providers[profile.provider] + (profile.model === 'codex-default' ? ' · 默认模型' : ' · ' + profile.model)
}
function save() {
  if (blocked.value || !confirm.value) return
  run('model.assign', {revision: baseline.value, assignments: JSON.parse(snapshot(draft.value))}, () => {
    reset()
    notify('岗位设置已保存')
  })
}
watch(draft, () => { success.value = '' }, {deep:true, flush:'sync'})
</script>

<template>
  <div class="mf-stack">
    <header class="mf-line">
      <div class="mf-copy">
        <h3>岗位模型</h3>
        <p>按岗位指定模型和推理强度。模型不可用时暂停，等你重新选择。</p>
      </div>
      <button type="button" class="mf-link" @click="emit('models')">管理模型<ArrowRight :size="15"/></button>
    </header>
    <div v-if="catalog.profiles.length">
      <div class="mf-line actions">
        <p class="mf-note">日常对话必选，其他岗位可按需启用。</p>
        <button type="button" class="mf-btn" :disabled="busy || conflict || !chat" @click="assignAll">
          <Copy :size="14"/>全部使用对话模型
        </button>
      </div>
      <div class="mf-box">
        <div v-for="id in modelRoles" :key="id" class="mf-block">
          <div class="assignment">
            <h4>{{roleNames[id]}}</h4>
            <select :aria-label="roleNames[id]+'模型'" :value="draft[id]?.profileId ?? ''"
              :disabled="busy || conflict || (id!=='chat' && !chat)" @change="choose(id, $event)">
              <option v-if="id!=='chat'" value="">不启用</option>
              <option v-else-if="!chat" disabled value="">请选择模型</option>
              <option v-for="profile in id==='chat' ? catalog.profiles : options" :key="profile.id"
                :value="profile.id">{{ profile.name }}</option>
            </select>
            <select :aria-label="roleNames[id]+'推理强度'" :value="draft[id]?.effort ?? ''"
              :disabled="busy || conflict || !selected(id) || demo" @change="effort(id, $event)">
              <option value="">{{ !selected(id) || demo ? '不适用' : '沿用模型 · '+efforts[selected(id)!.effort] }}</option>
              <option v-for="(name, key) in efforts" :key="key" :value="key">{{ name }}</option>
            </select>
          </div>
          <p v-if="id==='chat' && switched" class="mf-note" role="status">演示与真实模型分开使用。切换后请重新选择其他岗位，确认保存后生效。</p>
          <template v-if="id==='review' && review">
            <p v-if="demo" class="mf-note">演示模式不进行模型核查。</p>
            <template v-else>
              <p class="mf-note">同轮同组相似任务累计超过 10 项时，模型核查获准的派工内容，疑点记入工作记录。保存设置不会回查已有任务，可在群内点击「检查重复任务」。</p>
              <p class="mf-note">管理员每 10 分钟回看项目群，即使尚未派工，也可能把群主公开的问题和补充交给模型判断是否需要在群内追问。审查不会改目标或自动派工。</p>
            </template>
          </template>
        </div>
      </div>
      <p v-if="demo" class="mf-caption">正在使用离线演示。请先为日常对话选择真实模型，再为其他岗位分配真实模型。</p>
    </div>
    <p v-else class="mf-note">请先到模型页添加一个模型。</p>
    <div class="mf-save">
      <p v-if="conflict && !busy" class="mf-warning" role="alert">模型或岗位配置已更新，请还原后重新选择。</p>
      <p v-else-if="success" class="mf-feedback" role="status">{{success}}</p>
      <div class="mf-buttons">
        <button type="button" class="mf-btn" :disabled="busy || (!dirty && !conflict)" @click="reset">还原</button>
        <button type="button" class="mf-btn primary" :disabled="blocked" @click="error=''; confirm=true">保存岗位</button>
      </div>
    </div>
    <SystemAgents />
    <Sheet v-if="confirm" title="确认岗位设置" :busy="busy" :error="error" @close="confirm=false">
      <p class="mf-note">{{demo ? '使用演示时不调用真实模型。' : '请确认允许各岗位把所需材料交给以下服务。未启用的岗位不会调用模型。'}}</p>
      <div class="mf-box">
        <div class="mf-row" v-for="id in modelRoles" :key="id">
          <h4>{{roleNames[id]}}</h4>
          <template v-if="selected(id)">
            <div class="mf-copy">
              {{selected(id)!.name}}
              <small>{{label(selected(id)!)}}</small>
              <small v-if="['api','local'].includes(selected(id)!.provider)">{{selected(id)!.endpoint}}</small>
            </div>
            <span class="mf-chip" v-if="!demo">{{ efforts[draft[id]?.effort ?? selected(id)!.effort] }}</span>
          </template>
          <span class="mf-note" v-else>不启用</span>
        </div>
      </div>
      <p class="mf-note" v-if="review && !demo">任务审查可能会使用获准的派工内容和项目群公开消息。</p>
      <p class="mf-warning" role="alert" v-if="conflict && !busy">配置已更新，请取消后还原并重新选择。</p>
      <template #actions>
        <button type="button" class="mf-btn" :disabled="busy" @click="confirm=false">取消</button>
        <button type="button" class="mf-btn primary" :disabled="blocked" @click="save">{{busy ? '保存中…' : '确认保存'}}</button>
      </template>
    </Sheet>
  </div>
</template>

<style scoped>
.actions {margin-bottom:12px}
.assignment {display:grid; grid-template-columns:104px minmax(0,1fr) minmax(160px,.65fr); gap:12px; align-items:center}
.mf-block {padding-block:12px}
@media(max-width:850px) {
  .assignment {grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:6px}
  .assignment h4 {grid-column:1/-1}
}
@media(max-width:400px) {
  .assignment {grid-template-columns:minmax(0,1fr)}
}
</style>
