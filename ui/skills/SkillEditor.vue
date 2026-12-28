<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import type { AppState, Input, SkillDetail } from '../../src/shared/api.ts'
import Sheet from '../features/Sheet.vue'
import { availableScopes, ownedAgents, scopeName } from './index.ts'

const props = defineProps<{
  state: AppState, base?: SkillDetail, busy: boolean, stale: boolean, error: string
}>()
const emit = defineEmits<{ close: [], save: [input:Input] }>()
const agents = computed(() => ownedAgents(props.state))
const agentId = ref(props.base?.agentId ?? agents.value[0]?.id ?? '')
const scopeId = ref(props.base?.scopeId ?? props.state.session?.accountId ?? '')
const scopes = computed(() => availableScopes(props.state, agentId.value))
watch(agentId, () => { scopeId.value = props.state.session?.accountId ?? '' })
const validScope = computed(() => props.base || scopes.value.some(item => item.id === scopeId.value))
const original = {
  name:props.base?.name ?? '', description:props.base?.description ?? '',
  instructions:props.base?.instructions ?? '', sample:props.base?.sample ?? '', expected:props.base?.expected ?? '',
}
const draft = reactive({ ...original })
const canSave = computed(() => !props.busy && !props.stale && props.state.online && validScope.value
  && Object.values(draft).every(text => text.trim())
  && (Object.keys(draft) as (keyof typeof draft)[]).some(key => draft[key] !== original[key]))
function save() {
  if (!canSave.value) return
  const target = props.base ? { id:props.base.id, revision:props.base.revision }
    : { agentId:agentId.value, scopeId:scopeId.value }
  emit('save', { ...target, ...draft, name:draft.name.trim(), description:draft.description.trim() })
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
      <label>技能名称
        <input v-model="draft.name" autofocus maxlength="64" :disabled="busy" placeholder="例如，核对重复编号">
      </label>
      <label>适用场景
        <input v-model="draft.description" maxlength="256" :disabled="busy" placeholder="合并多份表格时，找出重复出现的记录编号">
      </label>
      <label>操作步骤
        <textarea v-model="draft.instructions" rows="4" maxlength="4000" :disabled="busy"
                  placeholder="按逗号分隔编号，按首次出现的顺序列出重复编号。每个编号只输出一次，没有重复时输出“无”。"></textarea>
      </label>
      <div class="mf-columns">
        <label>试跑输入
          <textarea v-model="draft.sample" rows="3" maxlength="2000" :disabled="busy" placeholder="A1,B2,B2,C3"></textarea>
        </label>
        <label>预期输出
          <textarea v-model="draft.expected" rows="3" maxlength="2000" :disabled="busy" placeholder="B2"></textarea>
        </label>
      </div>
      <p v-if="base && !base.sample" class="mf-note">编辑后将改用上面的文字样例试跑，原来的固定测试不再适用于新版。</p>
      <p class="mf-note">请使用虚构样例，避免填写个人资料和密钥。保存只创建草稿，试跑时由本机规划模型执行步骤并逐字核对输出。</p>
      <p v-if="stale" class="mf-warning" role="alert">技能已更新。请关闭编辑器，重新加载后再修改。</p>
      <p v-else-if="!validScope" class="mf-warning" role="alert">所选智能体或范围已不可用，请重新选择。</p>
      <p v-else-if="!state.online" class="mf-warning" role="alert">协作服务已断开，请重新连接后再保存。</p>
    </div>
    <template #actions>
      <button class="mf-btn" :disabled="busy" @click="emit('close')">取消</button>
      <button class="mf-btn primary" :disabled="!canSave" @click="save">{{ busy ? '保存中…' : '保存草稿' }}</button>
    </template>
  </Sheet>
</template>

<style scoped>
.skill-editor { width: min(600px,calc(100vw - 32px)); }
</style>
