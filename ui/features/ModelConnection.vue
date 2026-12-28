<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Check, ChevronDown, Cloud, LoaderCircle, SquareTerminal } from 'lucide-vue-next'
import type { Command, ModelRole, ModelSettings } from '../../src/shared/api.ts'
import { errorText } from '../host.ts'
import CodexStatus from './CodexStatus.vue'

const props = defineProps<{ first?: boolean, model: ModelSettings, command: Command }>()
const roles: {id: ModelRole, name: string}[] = [
  {id:'chat', name:'日常对话'}, {id:'planning', name:'任务规划'}, {id:'review', name:'任务审查'},
  {id:'memory', name:'记忆分析'}, {id:'knowledge', name:'知识精读'}, {id:'compression', name:'上下文压缩'},
]
const levels = { default:'服务默认', low:'低', medium:'中', high:'高' }
const existing = props.model
const isAPI = existing.provider === 'api' || existing.provider === 'local'
const provider = ref<'api'|'codex'>(isAPI ? 'api' : 'codex')
const codex = computed(() => provider.value === 'codex')
const endpoint = ref(isAPI ? existing.endpoint : '')
const apiKey = ref('')
const apiModel = ref(isAPI ? existing.model : '')
const cliModel = ref(existing.provider === 'codex' && existing.model !== 'codex-default' ? existing.model : '')
const effort = ref(existing.provider === 'demo' ? 'default' : existing.effort)
const enabled = ref<ModelRole[]>(existing.provider === 'demo' || existing.routes ? ['chat'] : [...new Set<ModelRole>(['chat', ...existing.roles])])
const overrides = ref<NonNullable<ModelSettings['overrides']>>(existing.routes ? {} : JSON.parse(JSON.stringify(existing.overrides ?? {})))
const busy = ref(false)
const saved = ref(false)
const error = ref('')
const advanced = ref(false)
const address = computed(() => {
  try { return new URL(endpoint.value.trim()) } catch { return undefined }
})
const local = computed(() => ['127.0.0.1', 'localhost', '[::1]'].includes(address.value?.hostname ?? '') && !apiKey.value.trim())
const reuse = computed(() => !props.first && props.model.provider === 'api' &&
  address.value?.href.replace(/\/+$/, '') === props.model.endpoint)
// Keep drafts after a typo or transport failure, but require a new explicit
// entry before a key typed for one HTTPS service can be bound to another.
const typedFor=ref('')
const service=computed(()=>address.value?.protocol==='https:'?address.value.href.replace(/\/+$/, ''):'')
watch(apiKey,key=>{typedFor.value=key.trim()?service.value:''},{flush:'sync'})
function rememberAddress() { if(!typedFor.value && apiKey.value.trim())typedFor.value=service.value }
const changedService=computed(()=>!!(apiKey.value.trim()&&typedFor.value&&service.value&&typedFor.value!==service.value))
const effectiveName = computed(() => codex.value ? cliModel.value.trim() || 'codex-default' : apiModel.value.trim())
const valid = computed(() => !busy.value && !changedService.value && !!effectiveName.value && (codex.value ||
  !!(endpoint.value.trim() && (apiKey.value.trim() || reuse.value || local.value))) &&
  !enabled.value.some(id => overrides.value[id] && !overrides.value[id]?.model.trim()))
function choose(next: 'api'|'codex') {
  if (provider.value === next || busy.value) return
  provider.value = next
  apiKey.value = ''
  overrides.value = {}
  effort.value = 'default'
  error.value = ''
}
function toggle(role: ModelRole) {
  if (role === 'chat' || busy.value) return
  if (enabled.value.includes(role)) {
    enabled.value = enabled.value.filter(r => r !== role)
    delete overrides.value[role]
  } else enabled.value.push(role)
}
function override(role: ModelRole) {
  if (overrides.value[role]) delete overrides.value[role]
  else overrides.value[role] = {model: effectiveName.value, effort: effort.value}
}
watch([provider, apiModel, cliModel, endpoint, effort, enabled, overrides, apiKey], () => { saved.value = false }, {deep:true, flush:'sync'})
onBeforeUnmount(() => { apiKey.value = '' })

async function save() {
  if (!valid.value) return
  rememberAddress()
  busy.value = true
  error.value = ''
  try {
    const kind = codex.value ? 'codex' : local.value && !reuse.value ? 'local' : 'api'
    const model: ModelSettings = {
      provider: kind, endpoint: codex.value ? 'http://127.0.0.1:0/codex/v1' : endpoint.value.trim(),
      model: effectiveName.value, effort: effort.value, roles: [...enabled.value],
      overrides: Object.fromEntries(Object.entries(overrides.value).map(([r,c]) => [r,{model:c.model.trim(),effort:c.effort}])),
    }
    await props.command('model.configure', { model, ...(kind === 'api' && apiKey.value.trim() ? {apiKey:apiKey.value.trim()} : {}) })
    apiKey.value = ''
    saved.value = true
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
</script>
<template>
  <form class="model-connection" @submit.prevent="save">
    <p v-if="existing.routes" class="note">本机原有的对话连接需要重新配置。其他模型仍会保留，请重新确认允许使用该连接的岗位。</p>
    <div class="mode-switch" aria-label="模型连接方式" role="group">
      <button type="button" :aria-pressed="codex" :disabled="busy" @click="choose('codex')">
        <SquareTerminal :size="18"/>本机 Codex
      </button>
      <button type="button" :aria-pressed="!codex" :disabled="busy" @click="choose('api')">
        <Cloud :size="18"/>使用 API
      </button>
    </div>
    <CodexStatus v-if="codex" :command="command"/>
    <p v-else class="note">使用兼容 Chat Completions 的接口。密钥加密保存在这台电脑上，模型请求直接发给你指定的服务。</p>
    <fieldset :disabled="busy">
      <template v-if="!codex">
        <label>接口地址<input type="url" v-model="endpoint" @blur="rememberAddress" placeholder="https://api.openai.com/v1" autocomplete="off" spellcheck="false" maxlength="512" required/></label>
        <label>API Key<input type="password" v-model="apiKey" :placeholder="reuse?'已保存，留空继续使用':local?'本机无密钥服务可留空':'输入 API Key'" :required="!local && !reuse" autocomplete="new-password" spellcheck="false" maxlength="8192"/></label>
        <p v-if="changedService" class="m-error" role="alert">接口地址已改变，请重新输入该地址的密钥。</p>
      </template>
      <div class="pair">
        <label v-if="codex">模型名称<input v-model="cliModel" placeholder="留空使用 Codex 默认模型" autocomplete="off" spellcheck="false" maxlength="128"/></label>
        <label v-else>模型名称<input v-model="apiModel" placeholder="填写服务商提供的模型名" spellcheck="false" maxlength="128" required/></label>
        <label>推理强度<select v-model="effort"><option v-for="(name,id) in levels" :key="id" :value="id">{{ name }}</option></select></label>
      </div>
      <section class="role-set">
        <div class="role-header"><strong>适用岗位</strong>
          <button type="button" class="m-link" @click="enabled = roles.map(r=>r.id)" v-if="enabled.length < roles.length">全选</button>
          <button type="button" class="m-link" @click="enabled=['chat']; overrides={}" v-else>只选对话</button>
        </div>
        <div class="role-list">
          <label v-for="role in roles" :key="role.id">
            <input type="checkbox" :checked="enabled.includes(role.id)" :disabled="role.id === 'chat'" @change="toggle(role.id)"/>
            {{role.name}}
          </label>
        </div>
        <button class="detail-toggle" type="button" :aria-expanded="advanced" @click="advanced=!advanced">
          按岗位单独设置 <ChevronDown :size="15" :class="{flipped:advanced}"/>
        </button>
        <p v-if="enabled.includes('review')" class="note">任务审查可将获准的派工内容和项目群公开消息交给审查模型核对。</p>
        <div v-if="advanced" class="overrides">
          <div v-for="id in enabled" :key="id">
            <label><input type="checkbox" :checked="!!overrides[id]" @change="override(id)"/>{{roles.find(r=>r.id===id)?.name}}单独指定</label>
            <div class="pair" v-if="overrides[id]">
              <input v-model="overrides[id]!.model" :aria-label="id+' 的模型'" placeholder="指定模型" maxlength="128" required/>
              <select v-model="overrides[id]!.effort" :aria-label="id+' 的推理强度'"><option v-for="(name,n) in levels" :key="n" :value="n">{{name}}</option></select>
            </div>
          </div>
        </div>
      </section>
    </fieldset>
    <p v-if="error" class="m-error" role="alert">{{error}}</p>
    <p v-else-if="saved" class="confirmed" role="status"><Check :size="16"/>模型配置已保存在本机</p>
    <button class="m-primary finish" type="submit" :disabled="!valid">
      <LoaderCircle v-if="busy" :size="17" class="m-spinner"/>
      {{busy ? (codex ? '正在检查本机 Codex' : '正在保存') : first ? '保存并进入' : '保存模型配置'}}
    </button>
  </form>
</template>
<style scoped>
.model-connection { width: 100%; max-width: 548px; display: grid; gap: 18px; min-width: 0; }
.mode-switch { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 4px; background: #eef3f4; border-radius: 12px; }
.mode-switch button { display: flex; gap: 8px; align-items: center; justify-content: center; padding: 11px 4px; color: #526770; border-radius: 9px; font-weight: 500; }
.mode-switch button[aria-pressed=true] { background: white; box-shadow: 0 2px 6px #16363114; color: #0b7569; font-weight: 600; }
.note { font-size: 13px; line-height: 1.7; color: #526970; }
fieldset { padding: 0; margin: 0; border: 0; display: grid; gap: 16px; min-width: 0; }
label { display: grid; gap: 6px; font-size: 13px; font-weight: 500; min-width: 0; }
.pair { display: grid; grid-template-columns: minmax(0,1.8fr) minmax(118px,1fr); gap: 12px; }
input:not([type=checkbox]), select { min-width: 0; width: 100%; padding: 0 12px; height: 41px; background: #fff; border: 1px solid #d7e1e2; border-radius: 9px; color: var(--ink); font-size: 14px; font-weight: 400; }
input:focus, select:focus { outline: 2px solid #1b96852c; border-color: var(--accent); }
.role-set { margin-top: 2px; display: grid; gap: 12px; }
.role-header, .role-list label, .overrides label, .detail-toggle, .confirmed { display: flex; align-items: center; gap: 7px; }
.role-header { justify-content: space-between; font-size: 13px; }
.role-header button, .detail-toggle { font-size: 12px; }
.role-list { display: grid; grid-template-columns: repeat(auto-fit,minmax(105px,1fr)); gap: 12px 6px; }
.role-list label, .overrides label { font-weight: 400; }
.role-list input:disabled { opacity: 1; }
.detail-toggle { color: #526970; width: fit-content; }
.detail-toggle:hover, .confirmed { color: var(--accent); }
.flipped { transform: rotate(180deg); }
.overrides { background: #f5f8f8; border-radius: 10px; padding: 12px; display: grid; gap: 13px; }
.overrides .pair { margin-top: 8px; }
.finish { height: 44px; font-size: 15px; border-radius: 10px; }
@media(max-width: 420px) {
  .pair { grid-template-columns: 1fr; gap: 10px; }
  .role-list { grid-template-columns: repeat(2,1fr); }
  .mode-switch button { font-size: 13px; gap: 5px; }
}
</style>
