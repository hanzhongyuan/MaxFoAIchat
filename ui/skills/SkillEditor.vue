<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import type { AppState, Input, SkillDetail } from '../../src/shared/api.ts'
import Sheet from '../features/Sheet.vue'
import { personalAccess } from '../features/actions.ts'
import { availableScopes, ownedAgents, scopeName, type SkillSeed } from './index.ts'

const props = defineProps<{
  state: AppState, base?: SkillDetail, busy: boolean, stale: boolean, error: string
  seed?: SkillSeed
}>()
const emit = defineEmits<{ close: [], save: [input:Input] }>()
const agents = computed(() => ownedAgents(props.state))
const agentId = ref(props.base?.agentId ?? agents.value[0]?.id ?? '')
const scopeId = ref(props.base?.scopeId ?? props.state.session?.accountId ?? '')
const scopes = computed(() => availableScopes(props.state, agentId.value))
watch(agentId, () => { scopeId.value = props.state.session?.accountId ?? '' })
const validScope = computed(() => scopes.value.some(item => item.id === scopeId.value))
const original = {
  name:props.base?.name ?? '', description:props.base?.description ?? '',
  instructions:props.base?.instructions ?? '', sample:props.base?.sample ?? '', expected:props.base?.expected ?? '',
}
const item = props.seed?.item
const external = item && 'body' in item ? item : undefined
const recipe = props.seed?.adapted ?? (item && 'instructions' in item ? item : undefined)
const draft = reactive({
  name:recipe?.name ?? external?.name ?? original.name,
  description:recipe?.description ?? external?.description ?? original.description,
  instructions:recipe?.instructions ?? external?.body ?? original.instructions,
  sample:recipe?.sample ?? original.sample,
  expected:recipe?.expected ?? original.expected,
})
const reviewed = ref(false)
const tooLong = computed(() => {
  if (draft.name.length > 64) return '技能名称请缩短到 64 字以内。'
  if (draft.description.length > 256) return '适用场景请缩短到 256 字以内。'
  if (draft.instructions.length > 4000) return '操作步骤共 ' + draft.instructions.length + ' 字，请编辑到 4000 字以内。'
  if (draft.sample.length > 2000 || draft.expected.length > 2000) return '试跑输入和预期输出各限 2000 字。'
  return ''
})
const canSave = computed(() => !props.busy && !props.stale && personalAccess(props.state) && validScope.value
  && !tooLong.value && (!external || reviewed.value) && Object.values(draft).every(text => text.trim())
  && (Object.keys(draft) as (keyof typeof draft)[]).some(key => draft[key] !== original[key]))
function save() {
  if (!canSave.value) return
  const target = props.base ? { id:props.base.id, revision:props.base.revision }
    : { agentId:agentId.value, scopeId:scopeId.value }
  const reference = item && !props.base ? ('body' in item ? item.reference : 'featured/'+item.id) : undefined
  emit('save', { ...target, ...draft, ...(reference && {reference}), name:draft.name.trim(), description:draft.description.trim() })
}
</script>

<template>
  <Sheet :title="base ? '起草新版' : '新建技能'" :error="error" :busy="busy" class="skill-editor" @close="emit('close')">
    <div class="mf-form">
      <p v-if="base" class="mf-note">基于 {{ base.version }} · {{ scopeName(state,base) }}。新版通过试跑后才会启用。</p>
      <div v-else class="mf-columns">
        <label>智能体
          <select v-model="agentId" aria-label="智能体" :disabled="busy">
            <option v-for="agent in agents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
          </select>
        </label>
        <label>使用范围
          <select v-model="scopeId" aria-label="使用范围" :disabled="busy">
            <option v-for="scope in scopes" :key="scope.id" :value="scope.id">{{ scope.title }}</option>
          </select>
        </label>
      </div>
      <p v-if="external" class="mf-note">来源 {{ external.source }} · 版本 {{ external.version }}<br>
        依赖 {{ external.dependencies.join('、') || '未注明' }}。仅保存文字，不安装依赖或授予权限。</p>
      <p v-else-if="seed" class="mf-note">来自精选技能，可按需要修改步骤和样例。</p>
      <details v-if="external && seed?.adapted">
        <summary>模型已整理步骤和样例，展开核对原文</summary>
        <p class="mf-preview" tabindex="0">{{ external.body }}</p>
      </details>
      <label>技能名称
        <input v-model="draft.name" autofocus :maxlength="external ? undefined : 64" :disabled="busy" placeholder="例如，核对重复编号">
      </label>
      <label>适用场景
        <textarea v-if="external" v-model="draft.description" rows="2" :disabled="busy"></textarea>
        <input v-else v-model="draft.description" maxlength="256" :disabled="busy" placeholder="合并多份表格时，找出重复出现的记录编号">
      </label>
      <label>操作步骤
        <textarea v-model="draft.instructions" :rows="external ? 7 : 4" :disabled="busy"
                  placeholder="按逗号分隔编号，按首次出现的顺序列出重复编号。每个编号只输出一次，没有重复时输出“无”。"></textarea>
      </label>
      <p v-if="tooLong" class="mf-warning" role="alert">{{ tooLong }}</p>
      <div class="mf-columns">
        <label>试跑输入
          <textarea v-model="draft.sample" rows="3" maxlength="2000" :disabled="busy" placeholder="A1,B2,B2,C3"></textarea>
        </label>
        <label>预期输出
          <textarea v-model="draft.expected" rows="3" maxlength="2000" :disabled="busy" placeholder="B2"></textarea>
        </label>
      </div>
      <p v-if="base && !base.sample" class="mf-note">编辑后将改用上面的文字样例试跑，原来的固定测试不再适用于新版。</p>
      <p class="mf-note">请用虚构样例，避免填写个人资料和密钥。保存只创建草稿。试跑时，「经验整理」执行步骤，系统逐字核对输出。可在「设置 → 岗位」为它指定模型，默认沿用「任务规划」。</p>
      <label v-if="external" class="mf-check">
        <input v-model="reviewed" type="checkbox" :disabled="busy">我已核对说明和依赖
      </label>
      <p v-if="stale" class="mf-warning" role="alert">技能已更新。请关闭编辑器，重新加载后再修改。</p>
      <p v-else-if="!validScope" class="mf-warning" role="alert">所选智能体或范围已不可用，请重新选择。</p>
      <p v-else-if="!personalAccess(state)" class="mf-warning" role="alert">离线授权不可用，请重新连接后再保存。</p>
    </div>
    <template #actions>
      <button class="mf-btn" :disabled="busy" @click="emit('close')">取消</button>
      <button class="mf-btn primary" :disabled="!canSave" @click="save">{{ busy ? '保存中…' : '保存草稿' }}</button>
    </template>
  </Sheet>
</template>

<style scoped>
.skill-editor { width: min(600px,calc(100vw - 32px)); }
.skill-editor summary { cursor: pointer; color: var(--accent-hover); font-size: 13px; }
.skill-editor .mf-preview { margin-top: 6px; font-size: 13px; }
</style>
