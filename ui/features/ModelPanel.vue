<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Cpu, Info, Sparkles } from 'lucide-vue-next'
import type { ModelRole, ModelSettings } from '../../src/shared/api.ts'
import { snapshot, useAction, type OptionProps } from './actions.ts'
import Sheet from './Sheet.vue'

const props = defineProps<OptionProps>()
const { busy, error, success, run, notify } = useAction(props)
const modes = [
  { id: 'demo', title: '离线演示', icon: Sparkles, details: '仅用于体验操作流程，不调用真实模型。' },
  { id: 'local', title: '本机模型', icon: Cpu, details: '使用已在本机启动的兼容服务。' },
] as const
const roles = [
  { id: 'chat', title: '日常对话' },
  { id: 'planning', title: '任务规划' },
  { id: 'review', title: '任务审查' },
  { id: 'memory', title: '记忆分析' },
  { id: 'knowledge', title: '知识精读' },
  { id: 'compression', title: '上下文压缩' },
] as const
const efforts = { default: '服务默认', low: '低', medium: '中', high: '高' }
const confirm = ref(false)
const source = computed(() => snapshot(props.settings.model))
const baseline = ref(source.value)
function clone(): ModelSettings {
  return JSON.parse(source.value)
}
const draft = ref(clone())
const localDraft = ref<ModelSettings>()
const dirty = computed(() => snapshot(draft.value) !== baseline.value)
const conflict = computed(() => source.value !== baseline.value && dirty.value)
const enabled = computed(() => roles.filter(r => draft.value.roles.includes(r.id)))
const addressProblem = computed(() => {
  if (draft.value.provider !== 'local') return ''
  const address = draft.value.endpoint.trim()
  if (!address || !URL.canParse(address)) return '请填写完整的本机服务地址。'
  const url = new URL(address)
  if (url.username || url.password || url.search || url.hash) return '请从地址中移除凭据、查询参数和锚点。'
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || !/^\/[\w./-]*$/.test(url.pathname)) return '请使用本机地址，例如 http://127.0.0.1:11434/v1。'
  return ''
})
const valid = computed(() => !addressProblem.value && draft.value.model.trim() && !Object.values(draft.value.overrides ?? {}).some(v => !v.model.trim()))
function reset() {
  confirm.value = false
  draft.value = clone()
  localDraft.value = undefined
  baseline.value = source.value
  error.value = ''
}
watch(source, () => { if (!dirty.value) reset() })
function select(provider: ModelSettings['provider']) {
  if (draft.value.provider === provider) return
  if (provider === 'demo') {
    localDraft.value = draft.value
    draft.value = {
      provider, endpoint: props.settings.model.endpoint,
      model: '演示助手', roles: [...draft.value.roles], effort: 'default',
    }
  } else {
    if (!localDraft.value) {
      draft.value = { ...draft.value, provider, model: '', effort: 'default' }
      return
    }
    const roles = [...draft.value.roles]
    const overrides = Object.fromEntries(Object.entries(localDraft.value.overrides ?? {}).filter(([role]) => roles.some(id => id === role)))
    draft.value = { ...localDraft.value, roles, overrides }
  }
}
function toggleRole(key: ModelRole) {
  const item = draft.value
  if (item.roles.includes(key)) {
    item.roles = item.roles.filter(id => id !== key)
    if (item.overrides) delete item.overrides[key]
  } else item.roles.push(key)
}
function override(key: ModelRole) {
  const item = draft.value
  const overrides = item.overrides ??= {}
  if (overrides[key]) delete overrides[key]
  else overrides[key] = { model: item.model, effort: item.effort }
}
function verify() {
  if (!valid.value || conflict.value || busy.value) return
  error.value = ''
  confirm.value = true
}
async function save() {
  if (!valid.value || conflict.value || busy.value || !confirm.value) return
  const model = JSON.parse(snapshot(draft.value)) as ModelSettings
  model.model = model.model.trim()
  model.endpoint = model.endpoint.trim()
  for (const item of Object.values(model.overrides ?? {})) item.model = item.model.trim()
  await run('settings.save', { settings: { ...props.settings, model } }, () => {
    reset()
    notify('模型与适用岗位已保存')
  })
}
</script>

<template>
  <form class="mf-stack" @submit.prevent="verify">
    <div>
      <h3 class="mf-heading">模型服务</h3>
      <div class="mf-columns">
        <button v-for="mode in modes" :key="mode.id" type="button" class="mf-choice"
                :aria-pressed="draft.provider === mode.id" @click="select(mode.id)">
          <component :is="mode.icon" :size="19" />
          <span class="mf-copy"><strong>{{ mode.title }}</strong><small>{{ mode.details }}</small></span>
        </button>
      </div>
    </div>

    <div v-if="draft.provider === 'local'" class="mf-form">
      <label>本机服务地址
        <input v-model="draft.endpoint" type="url" spellcheck="false" autocomplete="off" required maxlength="512" placeholder="http://127.0.0.1:11434/v1">
      </label>
      <p v-if="addressProblem" class="mf-warning" role="alert">{{ addressProblem }}</p>
      <p v-else class="mf-note">仅连接本机无需密钥的 OpenAI 兼容服务。请填写基础地址，勿附带凭据。</p>
      <div class="mf-columns">
        <label>默认模型<input v-model="draft.model" type="text" required maxlength="256" spellcheck="false" placeholder="输入服务提供的模型名称"></label>
        <label>推理强度
          <select v-model="draft.effort" aria-label="推理强度">
            <option v-for="(name, value) in efforts" :key="value" :value="value">{{ name }}</option>
          </select>
        </label>
      </div>
    </div>

    <div>
      <h3 class="mf-heading">适用岗位</h3>
      <div class="mf-box">
        <div v-for="role in roles" :key="role.id" class="mf-block">
          <div class="mf-line">
            <label class="mf-check">
              <input type="checkbox" :checked="draft.roles.includes(role.id)" @change="toggleRole(role.id)">
              {{ role.title }}
            </label>
            <button v-if="draft.roles.includes(role.id) && draft.provider === 'local'" type="button" class="mf-link" @click="override(role.id)">
              {{ draft.overrides?.[role.id] ? '沿用默认' : '单独设置' }}
            </button>
            <span v-else class="mf-note">{{ !draft.roles.includes(role.id) ? '未启用' : role.id === 'review' ? '演示模式不核查' : '使用演示助手' }}</span>
          </div>
          <template v-if="role.id === 'review'">
            <p class="mf-note">同轮同组相似任务累计超过 10 项时，本机模型会核查重复任务。疑点只记入工作记录，任务照常执行。保存设置不会回查已有任务，可在项目群的「任务」中点「检查重复任务」。</p>
            <p class="mf-note">管理员每 10 分钟回看项目群时，即使尚未派工，也可能将群主公开的问题和补充交给本机模型，判断是否需要在群内追问。此判断不会触发派工或修改目标。</p>
          </template>
          <div v-if="draft.overrides && draft.overrides[role.id]" class="mf-columns">
            <label>岗位模型<input v-model="draft.overrides[role.id].model" :aria-label="role.title + '模型'" type="text" required maxlength="256" spellcheck="false"></label>
            <label>推理强度
              <select v-model="draft.overrides[role.id].effort" :aria-label="role.title + '推理强度'">
                <option v-for="(name, value) in efforts" :key="value" :value="value">{{ name }}</option>
              </select>
            </label>
          </div>
        </div>
      </div>
      <p class="mf-caption"><Info :size="14" /> 仅勾选的岗位会使用这套配置。模型不可用时暂停，等待你重新选择。</p>
    </div>
    <div class="mf-save">
      <p v-if="conflict" class="mf-warning" role="alert">模型配置已经改变，请还原后重新编辑。</p>
      <p v-else-if="success" class="mf-feedback" role="status">{{ success }}</p>
      <div class="mf-buttons">
        <button type="button" class="mf-btn" :disabled="!dirty || busy" @click="reset">还原</button>
        <button class="mf-btn primary" :disabled="!dirty || conflict || busy || !valid">保存模型设置</button>
      </div>
    </div>
  </form>

  <Sheet v-if="confirm" title="确认模型与岗位" :busy="busy" :error="error" @close="confirm = false">
    <p class="mf-note">{{ draft.provider === 'local' ? draft.endpoint : '离线演示 · 不调用真实模型' }}</p>
    <div class="mf-box">
      <div v-for="role of enabled" :key="role.id" class="mf-row">
        <h4>{{ role.title }}</h4>
        <span class="mf-copy">{{ draft.overrides?.[role.id]?.model ?? draft.model }}</span>
        <span v-if="draft.provider === 'local'" class="mf-chip">{{ efforts[draft.overrides?.[role.id]?.effort ?? draft.effort] }}</span>
      </div>
      <p v-if="!enabled.length" class="mf-row mf-note">将停用全部岗位的默认模型。</p>
    </div>
    <p v-if="conflict" class="mf-warning" role="alert">模型配置已经改变。请取消后重新核对。</p>
    <template #actions>
      <button class="mf-btn" :disabled="busy" @click="confirm = false">取消</button>
      <button class="mf-btn primary" :disabled="busy || conflict" @click="save">{{ busy ? '保存中…' : '确认保存' }}</button>
    </template>
  </Sheet>
</template>
