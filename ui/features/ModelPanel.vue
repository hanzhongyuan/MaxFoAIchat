<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowReactive, useId, watch } from 'vue'
import { ArrowRight, CircleAlert, CircleCheck, Cloud, Cpu, LoaderCircle, Plus, Sparkles, SquareTerminal } from 'lucide-vue-next'
import { allModelRoles } from '../../src/shared/api.ts'
import type { ModelProfile, ModelTest } from '../../src/shared/model-catalog.ts'
import { errorText } from '../host.ts'
import { modelName } from '../model-label.ts'
import { snapshot, useAction } from './actions.ts'
import { efforts, providers, roleAssignment, roleNames, type CatalogProps } from './model-options.ts'
import CodexStatus from './CodexStatus.vue'
import Sheet from './Sheet.vue'

const props = defineProps<CatalogProps>()
const emit = defineEmits<{ roles: [] }>()
const { busy, error, success, run, notify } = useAction(props)
const icons = { api: Cloud, local: Cpu, codex: SquareTerminal, demo: Sparkles }
const modes = ['api', 'local', 'codex'] as const
const defaultAddress = { api: '', local: 'http://127.0.0.1:11434/v1', codex: 'http://127.0.0.1:0/codex/v1' }
const usage = computed(() => {
  const map = new Map<string, string[]>()
  for (const role of allModelRoles) {
    const id = roleAssignment(props.catalog.assignments, role)?.profileId
    if (id) map.set(id, [...(map.get(id) ?? []), roleNames[role]])
  }
  return map
})

const action = ref<'edit' | 'remove' | 'confirm'>()
const baseline = ref('')
const original = ref<ModelProfile>()
const draft = ref<ModelProfile>()
const apiKey = ref('')
const changedService = ref(false)
const conflict = computed(() => baseline.value !== props.catalog.revision)
const affected = computed(() => usage.value.get(original.value?.id ?? ''))
const title = computed(() => action.value === 'remove' ? '删除模型' : action.value === 'confirm' ? '确认修改模型'
  : original.value ? '编辑模型' : '添加模型')

const testHint = useId()
const codexList = useId()
const suggestedModels = ref<string[]>([])
// Model suggestions are optional. Keep manual input and CLI defaults available
// even on a new install without a local model list.
watch(()=>props.state.standalone===true && action.value==='edit' && draft.value?.provider==='codex', async (show,_,cleanup)=>{
  let current=true
  cleanup(()=>{current=false})
  suggestedModels.value=[]
  if(!show)return
  try{
    const result=await props.command('codex.models') as {models:string[]}
    if(current && Array.isArray(result?.models))suggestedModels.value=result.models
  }catch{ /* Cache unavailable, leave the field editable. */ }
})
const testNotice = '测试只发送简短的测试语句，可能产生少量用量。不会发送聊天记录或修改岗位。'
// A poll can deliver a new result even if the launch acknowledgement was lost.
// An unchanged snapshot must not restore a previous test over a retry.
const launches = shallowReactive(new Map<string, ModelTest>())
watch(() => props.catalog, (catalog, previous) => {
  if (!launches.size) return
  if (catalog.revision !== previous.revision) return launches.clear()
  for (const test of catalog.tests ?? []) {
    if (!launches.has(test.profileId)) continue
    const prior = previous.tests?.find(item => item.profileId === test.profileId)
    if (snapshot(prior) !== snapshot(test)) launches.delete(test.profileId)
  }
})
const rows = computed(() => {
  const tests = new Map(props.catalog.tests?.map(test => [test.profileId, test]))
  return props.catalog.profiles.map(profile => ({ profile, test: launches.get(profile.id) ?? tests.get(profile.id) }))
})
async function testModel(profileId: string) {
  if (action.value || busy.value || rows.value.some(row => row.profile.id === profileId && row.test?.status === 'running')) return
  const launch: ModelTest = { profileId, status: 'running', message: '正在发起测试' }
  launches.set(profileId, launch)
  try {
    await props.command('model.test', { profileId, revision: props.catalog.revision })
    if (launches.get(profileId) === launch) launches.delete(profileId)
  } catch (e) {
    if (launches.get(profileId) === launch) launches.set(profileId, { profileId, status: 'failed', message: errorText(e) })
  }
}

function edit(profile?: ModelProfile, remove = false) {
  if (busy.value || profile?.provider === 'demo' || (remove && (!profile || usage.value.has(profile.id)))) return
  baseline.value = props.catalog.revision
  original.value = profile
  draft.value = profile ? { ...profile } : { id: '', provider: 'api', name: '', model: '', endpoint: '', effort: 'default' }
  if (draft.value.provider === 'codex' && draft.value.model === 'codex-default') draft.value.model = ''
  apiKey.value = error.value = success.value = ''
  changedService.value = false
  action.value = remove ? 'remove' : 'edit'
}
function close() {
  apiKey.value = error.value = ''
  action.value = undefined
  draft.value = original.value = undefined
}
onBeforeUnmount(close)

function select(provider: typeof modes[number]) {
  if (busy.value || !draft.value || draft.value.provider === provider) return
  const saved = original.value?.provider === provider ? original.value : undefined
  apiKey.value = error.value = ''
  changedService.value = false
  draft.value = { ...draft.value, provider, endpoint: saved?.endpoint ?? defaultAddress[provider],
    model: saved?.model === 'codex-default' ? '' : saved?.model ?? '', effort: saved?.effort ?? 'default' }
}
const address = computed(() => {
  const value = draft.value?.endpoint.trim() ?? ''
  if (!URL.canParse(value) || /[\s\\?#@]/.test(value)) return ''
  const url = new URL(value)
  if (url.username || url.password || url.port === '0' || !/^\/[\w./-]*$/.test(url.pathname)) return ''
  if (draft.value?.provider === 'local') {
    if (!['http:', 'https:'].includes(url.protocol) || !['localhost','127.0.0.1','[::1]'].includes(url.hostname)) return ''
  } else if (!/^https:\/\//i.test(value) || /\/chat\/completions\/*$/i.test(url.pathname)) return ''
  return url.href.replace(/\/+$/, '')
})
const reuse = computed(() => draft.value?.provider === 'api' && original.value?.provider === 'api'
  && !!address.value && address.value === original.value.endpoint)
watch(address, (next, previous) => {
  // Never forward an entered key after the user switches to another service.
  if (previous && next !== previous && apiKey.value) {
    apiKey.value = ''
    changedService.value = true
  }
}, { flush: 'sync' })
watch(apiKey, key => { if (key) changedService.value = false }, { flush: 'sync' })
const valid = computed(() => {
  const item = draft.value
  if (!item || busy.value || conflict.value) return false
  if (item.provider === 'codex') return !item.model.trim() || /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item.model.trim())
  return !!(address.value && item.model.trim() && (item.provider === 'local' || reuse.value || apiKey.value.trim()))
})
function save() {
  if (!valid.value || !draft.value || !action.value) return
  if (action.value === 'edit' && affected.value) {
    action.value = 'confirm'
    return
  }
  const { id, provider, model, effort, endpoint, name } = draft.value
  const profile = { ...(id ? { id } : {}), provider, model: model.trim() || 'codex-default', effort,
    endpoint: endpoint.trim(), name: name.trim() }
  const key = apiKey.value.trim()
  run('model.save', { revision: baseline.value, profile, ...(provider === 'api' && key ? {apiKey:key} : {}) }, () => {
    close()
    notify(id ? '模型已更新' : '模型已添加，请到「岗位」选择使用它的岗位。')
  })
}
function remove() {
  if (action.value !== 'remove' || conflict.value || !original.value || affected.value) return
  run('model.delete', { revision: baseline.value, id: original.value.id }, () => { close(); notify('模型已删除') })
}
</script>

<template>
  <div class="mf-stack">
    <div>
      <div class="mf-line">
        <div class="mf-copy"><h3>本机模型列表</h3><p>保存连接后，到岗位页选择使用它的岗位。</p></div>
        <button type="button" class="mf-btn primary" @click="edit()"><Plus :size="16"/>添加模型</button>
      </div>
      <p v-if="rows.length" class="mf-caption" :id="testHint">{{ testNotice }}</p>
    </div>
    <p v-if="success" class="mf-feedback" role="status">{{ success }}</p>
    <div v-if="rows.length" class="mf-box">
      <article class="mf-row profile" v-for="{ profile, test } in rows" :key="profile.id" :aria-label="profile.name">
        <div class="mf-portrait"><component :is="icons[profile.provider]" :size="20"/></div>
        <div class="mf-copy">
          <h4>{{profile.name}}</h4>
          <p>{{ providers[profile.provider] }}<template v-if="profile.provider !== 'demo'">
            <template v-if="profile.model !== 'codex-default'"> · {{profile.model}}</template> · {{efforts[profile.effort]}}
          </template></p>
          <p v-if="profile.provider === 'api' || profile.provider === 'local'">{{ profile.endpoint }}</p>
          <div class="badges">
            <span v-if="!usage.has(profile.id)" class="mf-note">暂未分配</span>
            <span v-for="job in usage.get(profile.id)" :key="job" class="mf-chip">{{ job }}</span>
          </div>
          <div role="status" aria-atomic="true" :class="['test-result', test?.status]">
            <template v-if="test">
              <LoaderCircle v-if="test.status === 'running'" :size="15" class="m-spinner"/>
              <CircleAlert v-else-if="test.status === 'failed'" :size="15"/>
              <CircleCheck v-else :size="15"/>
              <span>
                <template v-if="test.status === 'success' || test.status === 'failed'">
                  {{ test.status === 'success' ? '测试成功' : '测试失败' }}<template v-if="test.elapsedMs != null"> · {{ test.elapsedMs }} ms</template>
                  <span v-if="test.status === 'failed'" class="reason">{{ test.message }}</span>
                </template>
                <template v-else>{{ test.message }}</template>
              </span>
            </template>
          </div>
        </div>
        <div class="mf-controls">
          <button class="mf-btn" type="button" :aria-describedby="testHint" :title="testNotice"
            :disabled="!!action || busy || test?.status === 'running'" @click="testModel(profile.id)">
            {{ test?.status === 'running' ? '测试中…' : '测试' }}
          </button>
          <template v-if="profile.provider !== 'demo'">
            <button class="mf-btn" type="button" @click="edit(profile)">编辑</button>
            <button class="mf-link danger" type="button" :disabled="usage.has(profile.id)"
              :title="usage.has(profile.id) ? '请先在岗位页更换使用此模型的岗位' : undefined" @click="edit(profile,true)">删除</button>
          </template>
        </div>
      </article>
    </div>
    <p v-else class="mf-note">还没有模型，请先添加一个。</p>
    <div class="mf-line">
      <p class="mf-note">要删除在用的模型，请先更换对应岗位的模型。</p>
      <button class="mf-link" type="button" @click="emit('roles')">分配岗位<ArrowRight :size="15"/></button>
    </div>

    <Sheet v-if="action && draft" :key="action" :title="title" :busy="busy" :error="error" @close="close">
      <template v-if="action === 'remove'">
        <p>确认从这台设备删除「{{ original?.name }}」及其本机连接配置？</p>
      </template>
      <template v-else-if="action === 'confirm'">
        <p>修改后，{{affected?.join('、')}} 将使用新的配置。</p>
        <div class="mf-preview">{{providers[draft.provider]}} · {{ modelName(draft.provider, draft.model.trim() || 'codex-default') }} · {{ efforts[draft.effort] }}
          <p v-if="draft.provider !== 'codex'">{{draft.endpoint}}</p>
        </div>
        <p class="mf-note">请确认允许这些岗位将相关材料交给所选服务处理。</p>
      </template>
      <form v-else id="model-profile" class="mf-form" @submit.prevent="save">
        <fieldset class="mf-form" :disabled="busy || conflict">
          <div class="methods" role="group" aria-label="模型连接方式">
            <button v-for="mode in modes" :key="mode" class="mf-btn" type="button"
              :aria-pressed="draft.provider===mode" @click="select(mode)">
              <component :is="icons[mode]" :size="16"/>{{ mode === 'api' ? '使用 API' : providers[mode] }}
            </button>
          </div>
          <label>显示名称<input v-model="draft.name" placeholder="选填，留空使用模型名称" maxlength="80" autocomplete="off" /></label>
          <template v-if="draft.provider !== 'codex'">
            <label>接口地址<input type="url" v-model="draft.endpoint" required spellcheck="false" autocomplete="off" maxlength="512"
              :placeholder="draft.provider==='api'?'https://api.openai.com/v1':defaultAddress.local"/></label>
            <p v-if="draft.endpoint.trim() && !address" role="alert" class="mf-warning">
              {{ draft.provider==='local' ? '请使用本机地址，例如 http://127.0.0.1:11434/v1。' : '请使用 HTTPS 接口根地址，不含密钥、参数或 chat/completions。' }}
            </p>
            <template v-if="draft.provider === 'api'">
              <label>API Key<input type="password" v-model="apiKey" :required="!reuse" autocomplete="new-password"
                :placeholder="reuse ? '已保存，留空继续使用' : '请输入该地址的密钥'" maxlength="8192"/></label>
              <p v-if="changedService && !reuse" role="alert" class="mf-warning">接口地址已改变，请重新输入该地址的密钥。</p>
              <p v-else class="mf-note">使用兼容 Chat Completions 的接口。密钥仅加密保存在这台设备上。</p>
            </template>
            <p v-else class="mf-note">仅连接这台电脑上无需密钥的兼容服务。</p>
          </template>
          <CodexStatus v-else :command="command"/>
          <div class="mf-columns">
            <label>模型名称<input v-model="draft.model" :required="draft.provider!=='codex'" spellcheck="false" autocomplete="off"
              :list="draft.provider==='codex' && suggestedModels.length ? codexList : undefined"
              :placeholder="draft.provider==='codex'?'使用 Codex 默认模型':'填写模型标识'" maxlength="128"/></label>
            <label>默认推理强度<select v-model="draft.effort">
              <option v-for="(name, id) in efforts" :key="id" :value="id">{{ name }}</option>
            </select></label>
          </div>
          <template v-if="state.standalone && draft.provider==='codex'">
            <datalist v-if="suggestedModels.length" :id="codexList">
              <option v-for="id of suggestedModels" :key="id" :value="id"/>
            </datalist>
            <p class="mf-note">{{ suggestedModels.length?'从本机 Codex 缓存的列表中选择，也可以手填模型 ID。':'可填入模型 ID。' }}留空由 Codex 命令行选择，不读取个人 config.toml。保存后可点「测试」确认能否使用。</p>
          </template>
          <p class="mf-warning" role="alert" v-if="draft.provider==='codex' && draft.model.trim() && !valid && !busy && !conflict">
            Codex 模型名称应以字母或数字开头，仅可包含字母、数字、句点、下划线和连字符。
          </p>
          <p class="mf-note" v-if="affected">使用此模型的岗位有{{ affected.join('、') }}。</p>
        </fieldset>
      </form>
      <p v-if="conflict && !busy" class="mf-warning" role="alert">模型或岗位配置已更新，请关闭后重新操作。</p>
      <template #actions>
        <button class="mf-btn" type="button" :disabled="busy" @click="close">取消</button>
        <button v-if="action==='remove'" class="mf-btn primary danger" type="button" :disabled="busy || conflict" @click="remove">确认删除</button>
        <template v-else-if="action==='confirm'">
          <button class="mf-btn" type="button" :disabled="busy" @click="action='edit'; error=''">返回编辑</button>
          <button class="mf-btn primary" type="button" :disabled="!valid" @click="save">确认保存</button>
        </template>
        <button v-else class="mf-btn primary" type="submit" form="model-profile" :disabled="!valid">
          {{ busy ? '正在保存…' : '保存模型' }}
        </button>
      </template>
    </Sheet>
  </div>
</template>

<style scoped>
.profile {align-items:flex-start}
.mf-portrait {width:40px; height:40px; border-radius:11px}
.badges {display:flex; flex-wrap:wrap; align-items:center; gap:5px; margin-top:8px}
.test-result {display:flex; gap:5px; align-items:flex-start; color:var(--muted); font-size:13px; font-variant-numeric:tabular-nums}
.test-result:not(:empty) {margin-top:8px}
.test-result svg {margin-top:3px}
.test-result.success {color:var(--accent-hover)}
.test-result.failed {color:var(--danger)}
.reason {display:block; user-select:text}
fieldset {border:0; padding:0; margin:0}
.methods {display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px}
.methods button {padding-inline:2px; font-size:13px}
@media(max-width:510px) {
  .profile .mf-controls {width:100%; justify-content:flex-end}
  .methods svg {display:none}
  .methods button {font-size:12px}
}
</style>
