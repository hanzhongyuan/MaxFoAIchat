<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChevronDown, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-vue-next'
import { useAction, snapshot, type FeatureProps } from './actions.ts'
import Sheet from './Sheet.vue'

interface Connector {
  id: string
  url: string
  serverName: string
  tools: string[]
  actors: string[]
  protocol?: '2025-11-25' | '2026-07-28'
}
interface Refresh {service:string, count?:number, error?:string}

const props = defineProps<FeatureProps>()
const { run, error, busy, success, notify } = useAction(props)
const services = ref<Connector[]>()
const agents = computed(() => props.state.agents.filter(a => a.ownerId === props.state.session?.accountId && !a.manager))
const actorId = ref('')
const eligible = computed(() => agents.value.filter(a => services.value?.some(s => s.actors.includes(a.id))))
const selected = computed(() => services.value?.filter(s => s.actors.includes(actorId.value)) ?? [])
const serviceId = ref('')
const refreshed = ref<Refresh[]>()
const checked = ref(false)
const editing = ref<Connector>()
const changing = ref('')
const deleting = ref(false)
const tools = ref('')
const port = ref<number>()
const opened = ref(false)
const stale = ref(false)
const option = computed(() => {
  const draft = editing.value
  if (!draft) return
  return { ...draft, serverName:draft.serverName.trim(), url:'http://127.0.0.1:' + port.value + '/mcp',
    tools:[...new Set(tools.value.split(/[,\s，]+/u).filter(Boolean))],
  }
})
const validation = computed(() => {
  if (deleting.value || !option.value) return ''
  const service = option.value
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(service.id)) return '服务标识须以英文字母开头，仅可用英文字母、数字、短横线或下划线。'
  if (!changing.value && services.value?.some(s => s.id === service.id)) return '服务标识已存在。'
  if (!/^[\p{L}\p{N}_. -]{1,128}$/u.test(service.serverName)) return '请填写服务声明的名称，可用中英文、数字、空格、点、短横线或下划线。'
  if (!port.value || !Number.isInteger(port.value) || port.value < 1024 || port.value > 65535) return '本机端口范围为 1024 至 65535。'
  if (!service.tools.length || service.tools.length > 100 || service.tools.some(t => !/^[\w.-]{1,128}$/.test(t))) return '允许 1–100 个只读工具，每行一个英文标识，可含数字、点、短横线和下划线。'
  if (!service.actors.length || service.actors.some(key => !agents.value.some(a => a.id === key))) return '请选择获准使用服务的本人智能体。'
  return ''
})
// The acknowledgement covers precisely these services, tools and principals.
watch(option, () => { checked.value = false }, {deep:true})
watch(eligible, choices => {
  if (!choices.some(a => a.id === actorId.value)) actorId.value = choices[0]?.id ?? ''
})
watch(actorId, () => { serviceId.value = ''; refreshed.value = undefined })
watch(serviceId, () => { refreshed.value = undefined })
function update(result: unknown) {
  if (!Array.isArray(result)) throw new Error('服务配置暂时不可用，请重新读取。')
  services.value = result
  refreshed.value = undefined
  serviceId.value = ''
  stale.value = false
}
async function load() {
  if (busy.value || !opened.value || !props.state.online) return
  await run('mcp.list', {}, update)
  if (error.value) services.value = undefined
}
watch(() => props.state.online, online => {
  if (online && opened.value && !editing.value) void load()
  if (!online) checked.value = false
})
function toggle(event: Event) {
  opened.value = (event.currentTarget as HTMLDetailsElement).open
  if (opened.value) void load()
}
function edit(item?: Connector, remove = false) {
  error.value = ''
  deleting.value = remove
  changing.value = item?.id ?? ''
  editing.value = item ? { ...item, actors:item.actors.filter(id => agents.value.some(a => a.id === id)) }
    : { id:'', url:'', tools:[], actors:[], serverName:'', protocol:'2025-11-25' }
  tools.value = item?.tools.join('\n') ?? ''
  port.value = item ? Number(new URL(item.url).port) : undefined
  checked.value = false
}
function close() {
  editing.value = undefined
  changing.value = ''
  error.value = ''
}
async function save() {
  if (!props.state.online || !services.value || !option.value || busy.value || stale.value || validation.value || (!deleting.value && !checked.value)) return
  const prior = services.value
  const next = changing.value ? prior.filter(item => item.id !== changing.value) : [...prior]
  if (!deleting.value) next.push(option.value)
  const expected = snapshot(prior)
  await run('mcp.list', {}, current => {
    if (snapshot(current) !== expected) {
      stale.value = true
      throw new Error('其他位置更改了服务配置，请取消后重新读取。')
    }
  })
  if (!props.state.online || error.value || stale.value || !editing.value || validation.value || (!deleting.value && !checked.value)) return
  await run('mcp.configure', {services:next}, result => {
    update(result)
    close()
    notify(deleting.value ? '已移除本机服务' : '配置已保存，刷新目录可核对可用工具。')
  })
}
async function refresh() {
  if (!props.state.online || !actorId.value || busy.value || !selected.value.length || stale.value) return
  refreshed.value = undefined
  const actor = actorId.value
  const service = serviceId.value
  await run('mcp.refresh', {actorId:actor,...(service ? {serviceId:service} : {})}, result => {
    if (actor !== actorId.value || service !== serviceId.value) return
    if (!Array.isArray(result)) throw new Error('未取得服务刷新结果')
    refreshed.value = result.filter(item => selected.value.some(s => s.id === item.service))
  })
}
</script>

<template>
  <details class="mf-box" @toggle="toggle">
    <summary class="mf-line mf-row"><strong>本机只读 MCP 服务</strong><ChevronDown :size="16" /></summary>
    <div class="mf-block">
      <p class="mf-note">仅连接你已启动并信任的本机服务。默认不连接，只允许指定智能体使用白名单内的只读工具。</p>
      <p v-if="!state.online" class="mf-note">连接协作服务后才能核对本机 MCP 服务的智能体授权。</p>
      <div v-else class="mf-line">
        <button class="mf-link" :disabled="busy" @click="load">重新读取配置</button>
        <button class="mf-btn" :disabled="busy || stale || !services || !agents.length || services.length >= 32" @click="edit()">
          <Plus :size="14" />新增服务
        </button>
      </div>
      <p v-if="!agents.length" class="mf-note">请先创建自己的业务智能体。管理员和其他人的智能体不能使用本机服务。</p>
      <p v-else-if="services?.length === 32" class="mf-note">本机最多配置 32 个服务。</p>
      <p v-if="success" class="mf-feedback" role="status">{{ success }}</p>
      <p v-if="!editing && (error || stale)" class="mf-warning" role="alert">{{ error || '请重新读取最新服务配置。' }}</p>
      <div v-for="s in services" :key="s.id" class="mf-line">
        <div class="mf-copy">
          <h4>{{ s.serverName }} · {{ s.id }}</h4>
          <p>{{ s.url }} · {{ s.tools.length }} 个工具 · {{ s.actors.length }} 个智能体</p>
        </div>
        <div class="mf-buttons">
          <button class="mf-link" :disabled="busy || stale || !state.online" @click="edit(s)"><Pencil :size="14" />编辑</button>
          <button class="mf-link danger" :disabled="busy || stale || !state.online" @click="edit(s, true)"><Trash2 :size="14" />移除</button>
        </div>
      </div>
    </div>
    <div v-if="eligible.length" class="mf-block">
      <div class="mf-controls">
        <select v-model="actorId" :disabled="busy" aria-label="刷新目录的智能体">
          <option v-for="a in eligible" :key="a.id" :value="a.id">{{ a.name }} · {{ a.role }}</option>
        </select>
        <select v-model="serviceId" :disabled="busy" aria-label="刷新服务范围">
          <option value="">所有获准服务</option>
          <option v-for="s in selected" :key="s.id" :value="s.id">{{ s.serverName }} · {{ s.id }}</option>
        </select>
        <button class="mf-btn" :disabled="busy || stale || !state.online || !selected.length" @click="refresh"><RefreshCw :size="15" />刷新目录</button>
      </div>
      <p v-for="item of refreshed" :key="item.service" :class="item.error ? 'mf-warning' : 'mf-note'">
        {{ item.service }} · {{ item.error ? '刷新失败，' + item.error : '可用工具 ' + (item.count ?? 0) + ' 个' }}
      </p>
      <p v-if="refreshed && !refreshed.length" class="mf-note">未取得可用目录，请核对服务授权。</p>
    </div>
    <Sheet v-if="editing" :title="deleting ? '移除服务' : changing ? '编辑本机服务' : '新增本机服务'" :busy="busy" :error="error" @close="close">
      <p v-if="deleting" class="mf-note">移除 {{ editing.serverName }} 后，智能体将不能通过此配置继续调用它。本机的服务程序不会被删除。</p>
      <div v-else class="mf-form">
        <div class="mf-columns">
          <label>服务标识<input v-model.trim="editing.id" :disabled="!!changing || busy" maxlength="64" placeholder="例如 reports"></label>
          <label>服务声明名称<input v-model="editing.serverName" :disabled="busy" maxlength="128" placeholder="与服务返回名称一致"></label>
        </div>
        <div class="mf-columns">
          <label>本机端口<input v-model.number="port" :disabled="busy" type="number" min="1024" max="65535" placeholder="例如 8181"></label>
          <label>协议版本<select v-model="editing.protocol" :disabled="busy" aria-label="协议版本"><option>2025-11-25</option><option>2026-07-28</option></select></label>
        </div>
        <p class="mf-note">连接地址固定为 http://127.0.0.1:{{ port || '端口' }}/mcp</p>
        <label>只读工具白名单<textarea v-model="tools" rows="3" :disabled="busy" spellcheck="false" placeholder="每行填写一个工具名"></textarea></label>
        <div class="actor-list">
          <strong>允许使用的智能体</strong>
          <label v-for="agent in agents" :key="agent.id" class="mf-check">
            <input v-model="editing.actors" :disabled="busy" type="checkbox" :value="agent.id">
            {{ agent.name }} · {{ agent.role }}
          </label>
        </div>
        <label class="mf-check"><input v-model="checked" :disabled="busy || !state.online" type="checkbox">我已核实服务来源和工具行为，允许这些智能体在调用时传入所需参数。</label>
        <p v-if="validation" class="mf-note">{{ validation }}</p>
      </div>
      <p v-if="!state.online" class="mf-warning">协作服务已断开。请连接后重新核对授权。</p>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="close">取消</button>
        <button class="mf-btn primary" :class="{danger:deleting}" :disabled="busy || stale || !state.online || !!validation || (!deleting && !checked)" @click="save">
          {{ deleting ? '确认移除' : '保存服务' }}
        </button>
      </template>
    </Sheet>
  </details>
</template>

<style scoped>
summary {cursor:pointer}
details[open] > summary > svg {transform:rotate(180deg)}
.actor-list { display:grid; gap:7px }
</style>
