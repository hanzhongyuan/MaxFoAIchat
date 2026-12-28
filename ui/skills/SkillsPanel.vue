<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { ArrowLeft, ChevronRight, Plus, Puzzle, Search } from 'lucide-vue-next'
import type { Input, SkillDetail, SkillView } from '../../src/shared/api.ts'
import { featuredSkills } from '../../src/shared/featured-skills.ts'
import { operationId } from '../host.ts'
import { personalAccess, snapshot, useAction, type FeatureProps } from '../features/actions.ts'
import Sheet from '../features/Sheet.vue'
import SkillDiscovery from './SkillDiscovery.vue'
import SkillEditor from './SkillEditor.vue'
import SkillOverview from './SkillOverview.vue'
import { confirmation, ownedAgents, scopeName, sourceNames, type Change, type Revision, type SkillSeed } from './index.ts'

const props = defineProps<FeatureProps>()
const { busy, error, success, run, notify } = useAction(props)
const request = operationId()
const tabs = { mine:'我的技能', featured:'精选', online:'联网查找' }
const tab = ref<keyof typeof tabs>('mine')
const discovery = ref<InstanceType<typeof SkillDiscovery>>()
const fallback = ref('')
const seed = shallowRef<SkillSeed>()
const query = ref('')
const featured = computed(() => {
  const words = query.value.trim().toLowerCase().split(/\s+/)
  return featuredSkills.filter(item => {
    const text = [item.name, item.description, ...item.keywords].join(' ').toLowerCase()
    return words.every(word => text.includes(word))
  })
})
const filter = ref('')
const results = shallowRef<string[]>()
const detail = shallowRef<SkillDetail>()
const editing = ref(false)
const pending = shallowRef<{action:Change, target:Revision}>()
const modal = computed(() => detail.value && pending.value
  && confirmation(pending.value.action,detail.value,pending.value.target,props.state))
const allowed = computed(() => personalAccess(props.state))
const ready = computed(() => allowed.value && !busy.value)
const trialBlocked = computed(() => pending.value?.action === 'trial' && !props.state.online)
const hasAgents = computed(() => ownedAgents(props.state).length > 0)
const rows = computed(() => props.state.online ? props.state.skills
  : props.state.skills.filter(row => allowed.value && row.scopeId === props.state.session?.accountId))
const head = computed(() => rows.value.find(row => row.id === detail.value?.id))
// A pending revision may coexist with an older, enabled one.
const statesOf = (row: SkillView) => row.activeRevision && !row.archived ? [row.status,'已启用'] : [row.status]
const statuses = computed(() => [...new Set(rows.value.flatMap(statesOf))])
const index = computed(() => snapshot(rows.value))
const matches = computed(() => {
  const term = query.value.trim().toLowerCase()
  const local = rows.value.filter(item =>
    !term || [item.name,item.description,item.version,...statesOf(item),sourceNames[item.source],scopeName(props.state,item)]
      .some(text => text.toLowerCase().includes(term)))
  // Keep literal matches, including scope labels. Resolve ranked suggestions against the latest allowed summaries.
  const byId = new Map(rows.value.map(item => [item.id,item]))
  return results.value ? [...new Set([...results.value.flatMap(id => byId.get(id) ?? []),...local])] : local
})
const shown = computed(() => matches.value.filter(item => !filter.value || statesOf(item).includes(filter.value)))
watch(query, () => { fallback.value = '' })
watch(() => props.state.online, online => {
  if (!online && tab.value === 'online') tab.value = 'mine'
})
watch([query,index], () => {
  results.value = undefined
  if (!statuses.value.includes(filter.value)) filter.value = ''
})
function basis(row: SkillView) {
  const project = props.state.projects.find(item => item.conversationId === row.scopeId)
  return snapshot([row,props.state.settings?.model,project?.control?.canRun,project?.status])
}
const loaded = ref('')
const stale = computed(() => !!detail.value && (!head.value || loaded.value !== basis(head.value)))
const back = ref<HTMLButtonElement>()
const list = ref<HTMLElement>()
const searchField = ref<HTMLInputElement>()
function closeModal() {
  error.value = ''
  editing.value = false
  seed.value = undefined
  pending.value = undefined
  request.clear()
}
function leave() {
  const id = detail.value?.id
  closeModal()
  success.value = ''
  detail.value = undefined
  void nextTick(() => {
    const opener = Array.from(list.value?.querySelectorAll('button') ?? []).find(button => button.dataset.skill === id)
    const target = opener ?? searchField.value
    target?.focus()
  })
}
watch(head, row => {
  if (!row && detail.value) leave()
})
function show(result: unknown) {
  const item = result as SkillDetail
  const summary = rows.value.find(row => row.id === item?.id)
  if (!summary || !Array.isArray(item.history) || !item.history.some(version => version.revision === item.revision)) {
    throw new Error('技能已不可用，请刷新目录后重试。')
  }
  loaded.value = basis(summary)
  tab.value = 'mine'
  detail.value = item
  closeModal()
  void nextTick(() => {
    back.value?.focus({preventScroll:true})
    back.value?.scrollIntoView({block:'nearest'})
  })
}
function browse(next: keyof typeof tabs) {
  if (next === tab.value || busy.value || (next === 'online' && !props.state.online)) return
  error.value = ''
  success.value = ''
  fallback.value = ''
  tab.value = next
}
function nextMatches() {
  if (!props.state.online && !featured.value.length) return
  fallback.value = tab.value === 'featured' ? '精选中没有匹配项。'
    : featured.value.length ? '我的技能中没有匹配项，以下是本机精选。' : '我的技能和精选都没有匹配项。'
  tab.value = featured.value.length ? 'featured' : 'online'
}
async function search() {
  if (tab.value === 'online') return props.state.online && discovery.value?.search()
  const term = query.value.trim()
  if (!term || busy.value) return
  if (tab.value === 'featured') {
    if (!featured.value.length && !discovery.value?.disabled) nextMatches()
    return
  }
  if (!rows.value.length) return nextMatches()
  if (!ready.value) return
  const original = index.value
  await run('skill.search', { query:term }, response => {
    if (!allowed.value || query.value.trim() !== term || index.value !== original) return
    if (!Array.isArray(response)) throw new Error('未能读取检索结果')
    results.value = (response as SkillView[]).map(item => item.id)
    // A local status filter can hide a genuine hit. Only fall back on an empty catalogue match.
    if (!matches.value.length) nextMatches()
  })
}
function open(id: string, revision?: number) {
  if (!ready.value) return
  return run('skill.get', {id,revision}, show)
}
function startEdit() {
  error.value = ''
  editing.value = true
}
function selectTemplate(template: SkillSeed) {
  seed.value = template
  startEdit()
}
function ask(action: Change, target: Revision) {
  error.value = ''
  pending.value = {action,target}
}
async function write(action: Change | 'save', input: Input) {
  if (!ready.value || stale.value || (action === 'trial' && !props.state.online)) return
  const requestId = request.for([action,input])
  await run('skill.' + action, { ...input,requestId }, response => {
    show(response)
    const current = detail.value!
    if (action === 'copy' || action === 'save') { filter.value = ''; query.value = '' }
    if (action === 'trial' && current.status === '试跑未完成') {
      error.value = current.trialHint ?? '试跑未完成，可重新确认试跑。'
      return
    }
    if (action === 'trial' && current.status !== '已启用') {
      error.value = '试跑结果为“' + current.status + '”。请核对下方的检查结果。'
      return
    }
    notify({
      save:'草稿已保存，通过试跑后才能启用', copy:'已创建独立副本，请核对后试跑',
      trial:'试跑通过，已启用 ' + current.version, rollback:'已切换到 v' + current.activeRevision,
      prune:'旧版正文已清理', archive:current.archived ? '技能已归档' : '已恢复技能',
    }[action])
  })
}
function confirmChange() {
  const item = detail.value
  if (!item || !pending.value) return
  const {action,target} = pending.value
  return write(action, { id:item.id, revision:target.revision,
    ...(action === 'archive' && { archived:!item.archived }) })
}
</script>

<template>
  <div class="mf-stack">
    <div v-if="detail" class="mf-line">
      <button ref="back" class="mf-link" :disabled="busy" @click="leave"><ArrowLeft :size="15" />返回技能库</button>
      <button class="mf-link" :disabled="!ready" @click="open(detail.id)">重新加载</button>
    </div>
    <div v-else class="mf-form">
      <div class="skill-tabs" role="group" aria-label="技能来源">
        <button v-for="(label, id) in tabs" :key="id" type="button" :aria-pressed="tab === id"
                :disabled="busy || (id === 'online' && !state.online)" @click="browse(id)">{{ label }}</button>
      </div>
      <form class="mf-controls skill-search" @submit.prevent="search">
        <label class="mf-find">
          <Search :size="16" />
          <input ref="searchField" v-model="query" aria-label="查找技能" type="search" maxlength="256"
                 :placeholder="tab === 'mine' ? '名称、用途或智能体' : '名称或用途'">
        </label>
        <button v-if="tab === 'mine'" class="mf-btn" :disabled="!ready || !query.trim()">检索</button>
        <button v-if="tab === 'mine'" class="mf-btn primary" type="button" :disabled="!ready || !hasAgents" @click="startEdit"><Plus :size="16" />新建技能</button>
        <button v-if="tab === 'online'" class="mf-btn primary" :disabled="discovery?.busy || discovery?.disabled">查找</button>
        <button v-if="tab === 'featured' && !featured.length && state.online" class="mf-btn" :disabled="discovery?.disabled">继续联网查找</button>
        <button v-if="tab === 'featured' && query" class="mf-link" type="button" @click="query = ''">清除筛选</button>
      </form>
    </div>
    <p v-if="!state.online" class="mf-note">{{ allowed ? '离线时可管理个人技能。试跑、联网查找和群技能需要连接协作服务。' : '离线授权不可用，请重新连接后管理技能。' }}</p>
    <p v-if="error && !editing && !pending" class="mf-warning" role="alert">{{ error }}</p>
    <p v-if="success" class="mf-feedback" role="status">{{ success }}</p>
    <p v-if="stale" class="mf-warning" role="alert">技能或模型设置已更新，请重新加载后继续。</p>
    <SkillOverview v-if="detail" :skill="detail" :state="state" :disabled="!ready || stale"
                   @edit="startEdit" @change="ask" @view="open(detail.id,$event)" />
    <SkillDiscovery v-else-if="tab !== 'mine'" ref="discovery" :key="tab" :state="state" :command="command"
                    :mode="tab" :query="query" :featured="featured" :fallback="fallback" @select="selectTemplate" />
    <template v-else-if="allowed">
      <div v-if="rows.length" class="mf-line">
        <div class="mf-controls">
          <h3>{{ results ? '检索结果' : '技能' }} · {{ shown.length }}</h3>
          <button v-if="query || filter" class="mf-link" @click="query = ''; filter = ''">清除筛选</button>
        </div>
        <select v-model="filter" class="skill-filter" aria-label="技能状态">
          <option value="">全部状态</option>
          <option v-for="status in statuses" :key="status">{{ status }}</option>
        </select>
      </div>
      <div v-if="shown.length" ref="list" class="mf-box">
        <button v-for="item in shown" :key="item.id" class="mf-row skill-summary" :disabled="!ready"
                :data-skill="item.id" :aria-label="'查看' + item.name + ' ' + item.version"
                :aria-description="scopeName(state,item) + ' · ' + sourceNames[item.source] + ' · ' + item.status" @click="open(item.id)">
          <Puzzle :size="19" />
          <span class="mf-copy">
            <strong>{{ item.name }}</strong> <span class="mf-note">{{ item.version }}</span>
            <small>{{ item.description }}</small>
            <small>{{ scopeName(state,item) }} · {{ sourceNames[item.source] }}</small>
          </span>
          <span class="skill-status">
            <span class="mf-chip" :class="{amber:item.status !== '已启用'}">{{ item.status }}</span>
            <small v-if="!item.archived && item.activeRevision && item.activeRevision !== item.revision">选用 v{{ item.activeRevision }}</small>
          </span>
          <ChevronRight :size="16" />
        </button>
      </div>
      <div v-else-if="rows.length || query.trim()" class="mf-empty">
        <Search :size="30" /><h3>没有匹配的技能</h3>
        <p v-if="!matches.length && featured.length">点击「检索」查看匹配的本机精选技能。</p>
        <p v-else-if="!matches.length && query.trim() && ready && state.online">提交检索后仍无匹配，会联网读取公开目录。关键词只在本机匹配，不上传任务。</p>
        <p v-else>试试其他关键词或清除筛选。</p>
      </div>
      <div v-else class="mf-empty">
        <Puzzle :size="34" />
        <h3>{{ hasAgents ? '还没有可用技能' : '先创建一个智能体' }}</h3>
        <p>{{ hasAgents ? '写下可复用的工作步骤，再用虚构样例试跑。' : '返回聊天，在「新建」中选择「创建智能体」，再为它编写技能。' }}</p>
        <p>同一做法在两个独立任务中成功后，智能体也会评估是否自动起草技能。</p>
      </div>
    </template>
    <SkillEditor v-if="editing" :base="detail" :seed="seed" :state="state" :busy="busy" :stale="stale" :error="error"
                 @close="closeModal" @save="write('save',$event)" />
    <Sheet v-if="pending && modal && detail" :title="modal.title" :busy="busy" :error="error" @close="closeModal">
      <div class="mf-copy">
        <h4>{{ pending.target.name }} · v{{ pending.target.revision }}</h4>
        <p>{{ scopeName(state,detail) }}</p>
      </div>
      <p v-if="pending.action === 'trial' && detail.trialHint" class="mf-note">{{ detail.trialHint }}</p>
      <p :class="pending.action === 'prune' ? 'mf-warning' : 'mf-text'">{{ modal.impact }}</p>
      <p v-if="stale || !allowed" class="mf-warning" role="alert">状态已变化，请关闭后重新加载。</p>
      <p v-else-if="trialBlocked" class="mf-warning" role="alert">重新连接协作服务后才能试跑。</p>
      <template #actions>
        <button class="mf-btn" :disabled="busy" @click="closeModal">取消</button>
        <button class="mf-btn primary" :class="{danger:pending.action === 'prune'}" :disabled="!ready || stale || trialBlocked" @click="confirmChange">
          {{ busy ? pending.action === 'trial' ? '正在核对样例…' : '处理中…' : modal.submit }}
        </button>
      </template>
    </Sheet>
  </div>
</template>

<style scoped>
.mf-settings .skill-filter { width: auto; padding-block: 5px; font-size: 13px; }
.skill-tabs { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px; border-radius: 11px; background: #eff4f4; }
.skill-tabs button { flex: 1 0 auto; font-size: 14px; font-weight: 500; padding: 9px 12px; color: #51676f; border-radius: 8px; }
.skill-tabs button[aria-pressed=true] { color: var(--accent); background: white; box-shadow: 0 2px 6px #16363110; }
.skill-summary { width: 100%; text-align: left; }
.skill-summary:hover:not(:disabled) { background: var(--soft); }
.skill-summary:first-child { border-radius: 12px 12px 0 0; }
.skill-summary:last-child { border-bottom-left-radius: 12px; border-bottom-right-radius: 12px; }
.skill-summary .mf-copy small { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.skill-status { display: grid; gap: 4px; justify-items: end; color: var(--muted); }
@media (max-width: 370px) {
  .skill-search .mf-find { flex-basis: 100%; }
}
</style>
