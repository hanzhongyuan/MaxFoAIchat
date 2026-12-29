<script setup lang="ts">
import { computed, inject, ref, shallowRef } from 'vue'
import { ChevronRight, Plus, Search } from 'lucide-vue-next'
import type { Agent } from '../../src/shared/api.ts'
import { isSpecialistTemplate } from '../../src/shared/template-groups.ts'
import { key } from '../desk.ts'
import Face from '../components/Face.vue'
import AgentEditor, { editableManagers } from '../components/AgentEditor.vue'
import Sheet from '../components/Sheet.vue'
import AgentTasks from './AgentTasks.vue'
import { useAction, type FeatureProps } from './actions.ts'

const props = defineProps<FeatureProps>()
const desk = inject(key, null)
const { busy, error, success, run, notify } = useAction(props)
const query = ref('')
const history = ref<Agent>()
const editor = ref<{agentId:string,managerRoom?:string,openCapabilities?:boolean}>()
const managers = computed(()=>editableManagers(props.state))
const updates = computed(() => new Set(props.state.agentTemplateUpdates))
const mine = computed(() => props.state.agents
  .filter(a => a.ownerId === props.state.session?.accountId && !a.manager)
  .sort((a, b) => Number(updates.value.has(b.id)) - Number(updates.value.has(a.id))))
const groups = computed(() => {
  const term = query.value.trim().toLowerCase()
  const matched = (props.state.templates ?? []).filter(t => !term ||
    [t.name, t.role, t.description].some(s => s.toLowerCase().includes(term)))
  return [
    { name: '常用', items: matched.filter(t => !isSpecialistTemplate(t.id)) },
    { name: '专业', items: matched.filter(t => isSpecialistTemplate(t.id)) },
  ].filter(group => group.items.length)
})
function source(agent: Agent) {
  const original = props.state.agentTemplates?.[agent.id]
  if (props.state.agentProfiles?.[agent.id]?.instructions) return '自定义指令'
  if (original) return '沿用「' + original.name + '」模板'
  return agent.templateId ? '已使用模板' : '从零创建'
}

// Capture immutable text and both versions together. A background sync must
// never make the confirmation button apply a different instruction set.
function comparison(agent: Agent) {
  const { agentProfiles, agentTemplates, templates, templateRevision } = props.state
  const installed = agentTemplates?.[agent.id]
  const next = templates?.find(t => t.id === agent.templateId)
  const profile = agentProfiles?.[agent.id]
  if (!installed || !next?.instructions || !templateRevision || profile?.instructions ||
      !updates.value.has(agent.id) || next.role !== agent.role || installed.id !== next.id) return
  return {
    agentId: agent.id, name: agent.name, revision: profile?.revision ?? '', templateRevision,
    current: installed.instructions, latest: next.instructions,
  }
}
const preview = shallowRef<ReturnType<typeof comparison>>()
const stale = computed(() => {
  const before = preview.value
  if (!before) return false
  const agent = mine.value.find(a => a.id === before.agentId)
  const after = agent && comparison(agent)
  return !after || after.revision !== before.revision || after.templateRevision !== before.templateRevision ||
    after.current !== before.current || after.latest !== before.latest || after.name !== before.name
})
function review(agent: Agent) {
  error.value = ''
  preview.value = comparison(agent)
}
function apply() {
  if (!preview.value || stale.value || busy.value) return
  const { agentId, revision, templateRevision, name } = preview.value
  run('agent.updateTemplate', { agentId, revision, templateRevision }, () => {
    preview.value = undefined
    notify('已更新「' + name + '」的模板')
  })
}
</script>

<template>
  <div class="mf-stack">
    <section aria-label="我的智能体">
      <header class="mf-line mf-heading">
        <div class="mf-copy">
          <h3>我的智能体</h3>
          <p v-if="updates.size">{{ updates.size }} 个智能体可手动更新模板。</p>
          <p v-else>仅沿用模板的智能体会提示更新。</p>
        </div>
        <button v-if="desk" class="mf-btn primary" type="button" @click="desk.create('newAgent')">
          <Plus :size="15" />创建智能体
        </button>
      </header>
      <p v-if="success" role="status" class="mf-feedback">{{ success }}</p>
      <div v-if="mine.length" class="mf-box">
        <div v-for="agent in mine" :key="agent.id" class="mf-row">
          <Face kind="ai" :size="36" :name="agent.name" :seed="agent.id" />
          <div class="mf-copy">
            <h4>{{ agent.name }} <span v-if="updates.has(agent.id)" class="mf-chip amber">模板有更新</span></h4>
            <p>{{ agent.role }} · {{ source(agent) }}</p>
          </div>
          <div class="mf-buttons actions">
            <button v-if="desk" type="button" class="mf-link" :aria-label="agent.name+'的任务记录'" @click="history=agent">任务记录</button>
            <button v-if="updates.has(agent.id)" type="button" class="mf-btn" @click="review(agent)"
              :disabled="!comparison(agent)" :title="'对比「' + agent.name + '」的新旧模板'">查看更新</button>
            <button v-if="desk" type="button" class="mf-link" @click="editor = {agentId:agent.id,openCapabilities:true}"
              :aria-label="agent.name+'的能力设置'">能力设置</button>
            <button v-if="desk" type="button" class="mf-link" @click="editor = {agentId:agent.id}"
              :title="'编辑「' + agent.name + '」的个人设置'">编辑智能体</button>
          </div>
        </div>
      </div>
      <p v-else class="mf-note">还没有智能体。可以从零创建，也可以先在下方查看模板。</p>
    </section>

    <section v-if="desk && managers.length" aria-label="群管理员">
      <header class="mf-line mf-heading">
        <div class="mf-copy"><h3 data-setting="managers">群管理员</h3><p>每个项目大群和任务小群的管理员都可以单独设置。</p></div>
      </header>
      <div class="mf-box">
        <div v-for="item in managers" :key="item.room.id" class="mf-row">
          <Face kind="manager" :size="36" :name="item.agent.name" :seed="item.agent.id"/>
          <div class="mf-copy">
            <h4>{{ item.title }}</h4>
            <p>{{ item.room.kind==='task'?'任务小群':'项目大群' }} · {{ item.agent.name }}</p>
          </div>
          <button type="button" class="mf-link" :aria-label="item.title+'的管理员任务记录'" @click="history=item.agent">任务记录</button>
          <button type="button" class="mf-link" :aria-label="item.title+'的管理员能力设置'"
            @click="editor={agentId:item.agent.id,managerRoom:item.room.id}">能力设置</button>
        </div>
      </div>
    </section>

    <section aria-label="模板库">
      <header class="mf-line mf-heading">
        <div class="mf-copy">
          <h3>模板库</h3>
          <p>模板只读，展开查看全文。</p>
        </div>
        <label class="mf-find">
          <Search :size="16" />
          <input v-model="query" type="search" aria-label="搜索模板" placeholder="名称或岗位" />
        </label>
      </header>
      <p v-if="!groups.length" class="mf-note">{{ query.trim() ? '没有匹配的模板，请换个关键词。' : '暂时没有可用的模板。' }}</p>
      <section v-for="group in groups" :key="group.name" :aria-label="group.name + '模板'">
        <h4 class="group-name">{{ group.name }} <span class="mf-note">{{ group.items.length }}</span></h4>
        <div class="mf-box">
          <details v-for="item in group.items" :key="item.id">
            <summary class="mf-row">
              <div class="mf-copy">
                <strong>{{ item.name }} · {{ item.role }}</strong>
                <p>{{ item.description }}</p>
              </div>
              <ChevronRight :size="17" aria-hidden="true" />
            </summary>
            <p v-if="item.instructions" class="mf-text instructions">{{ item.instructions }}</p>
            <p v-else class="mf-note instructions">此版本未提供模板正文。</p>
          </details>
        </div>
      </section>
    </section>

    <Sheet v-if="history" :title="history.name+' · 任务记录'" :width="720" @close="history=undefined">
      <AgentTasks v-bind="props" :actor-id="history.id"/>
    </Sheet>
    <AgentEditor v-if="editor" :key="editor.agentId" v-bind="editor" @close="editor = undefined" />
    <Sheet v-if="preview" title="对比模板" :width="820" :busy="busy" @close="preview = undefined">
      <div class="mf-form">
        <p>只更新「{{ preview.name }}」的模板，名称、模型和推理强度保持不变。</p>
        <div class="compare">
          <section>
            <h4>当前版本</h4>
            <p class="mf-text">{{ preview.current }}</p>
          </section>
          <section>
            <h4>新版本</h4>
            <p class="mf-text">{{ preview.latest }}</p>
          </section>
        </div>
      </div>
      <template #footer>
        <p v-if="stale && !busy" class="mf-warning" role="alert">智能体或模板已变化，请关闭后重新核对。</p>
        <p v-else-if="error" class="mf-warning" role="alert">{{ error }}</p>
        <div class="mf-buttons">
          <button type="button" class="mf-btn" :disabled="busy" @click="preview = undefined">取消</button>
          <button type="button" class="mf-btn primary" :disabled="busy || stale" @click="apply">
            {{ busy ? '正在更新…' : '确认更新' }}
          </button>
        </div>
      </template>
    </Sheet>
  </div>
</template>

<style scoped>
.mf-feedback, .mf-warning { margin-bottom: 10px; }
.actions { margin-left: auto; }
.group-name { margin: 18px 0 8px; }
.mf-find { max-width: 250px; min-width: min(100%, 160px); }
summary { cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary:hover { background: var(--soft); }
summary > svg { display: block; flex: none; }
details[open] summary > svg { transform: rotate(90deg); }
.instructions { padding: 0 18px 16px; }
.compare { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.compare section { border-radius: 10px; padding: 14px; background: var(--soft); }
.compare section:last-child { background: var(--tint); }
.compare h4 { margin-bottom: 8px; }
@media (max-width: 640px) {
  .compare { grid-template-columns: minmax(0, 1fr); }
  .mf-line .mf-copy { flex: 1 0 140px; }
  .mf-line .mf-find { max-width: none; }
  .mf-row > .mf-copy { min-width: min(110px, 65%); }
}
</style>
