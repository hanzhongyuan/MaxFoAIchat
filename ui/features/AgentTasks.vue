<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { ChevronRight, RefreshCw, Workflow } from 'lucide-vue-next'
import type { TaskFlowIndexEntry } from '../../src/shared/task-flow.ts'
import type { FeatureProps } from './actions.ts'
import { canViewDeliveries, indexMembers, taskStatusLabel, titleFor } from '../view.ts'
import { actorName } from '../task-flow/actors.ts'
import TaskFlow from '../task-flow/TaskFlow.vue'

const props = defineProps<FeatureProps & { actorId?: string }>()
const actor = ref(props.actorId ?? '')
const search = ref('')
const index = shallowRef<TaskFlowIndexEntry[]>([])
const picked = ref<TaskFlowIndexEntry>()
const busy = ref(false)
const error = ref('')
const limit = ref(24)
const agents = computed(() => [...new Set(index.value.map(row => row.actorId))])
const members = computed(() => indexMembers(props.state))
const label = (id:string) => actorName(props.state, members.value, id)
const projects = computed(() => new Map(props.state.projects.map(project => [
  project.conversationId, { project, tasks: new Map(project.tasks.map(task => [task.id, task])) },
])))
function resolve(item: TaskFlowIndexEntry) {
  const chat = members.value.rooms.get(item.conversationId)
  const group = projects.value.get(item.conversationId)
  const project = group?.project
  const task = group?.tasks.get(item.taskId)
  if (!chat || !project || !task || chat.ownerId !== props.state.session?.accountId ||
      chat.viewerMembershipStale || chat.asAgentId) return
  return { chat, project, task, item, actor: label(item.actorId),
    room: titleFor(props.state, chat, members.value), status: taskStatusLabel(task, project) }
}
const rows = computed(() => {
  const term = search.value.trim().toLocaleLowerCase()
  return index.value.flatMap(item => {
    if (actor.value && actor.value !== item.actorId) return []
    const row = resolve(item)
    if (!row || ![row.actor, row.room, row.task.title].join(' ').toLocaleLowerCase().includes(term)) return []
    return [row]
  })
})
const active = computed(() => {
  const row = picked.value && resolve(picked.value)
  if (row && canViewDeliveries(props.state, row.chat)) return row
})
watch(active, row => { if (!row) picked.value = undefined })
async function load() {
  busy.value = true
  error.value = ''
  try {
    const result = await props.command('task.flow.index')
    if (!Array.isArray(result)) throw new Error('本机任务索引暂不可用')
    index.value = result.toSorted((a, b) => b.lastAt - a.lastAt)
  } catch (err) { error.value = err instanceof Error ? err.message : '读取任务记录失败' }
  finally { busy.value = false }
}
async function inspect(item: TaskFlowIndexEntry) {
  busy.value = true
  error.value = ''
  try {
    const { conversationId } = item
    if (props.state.activeId !== conversationId) {
      await props.command('open', { conversationId })
      await nextTick()
    }
    picked.value = item
    if (!active.value) throw new Error('任务所属的会话已变化，请刷新后重试')
  } catch (err) {
    picked.value = undefined
    error.value = err instanceof Error ? err.message : '无法打开这条执行记录'
  } finally { busy.value = false }
}
onMounted(load)
</script>

<template>
  <section class="agent-tasks" aria-label="按智能体查看任务">
    <div class="mf-controls">
      <select v-if="!actorId" v-model="actor" aria-label="筛选执行智能体" @change="limit = 24">
        <option value="">全部智能体</option>
        <option v-for="id in agents" :key="id" :value="id">{{ label(id) }}</option>
      </select>
      <input v-model="search" class="filter" type="search" placeholder="项目或任务名称" aria-label="搜索执行任务" @input="limit = 24">
      <button class="mf-icon" type="button" aria-label="刷新智能体任务" :disabled="busy" @click="load"><RefreshCw :size="16"/></button>
    </div>
    <p v-if="error" class="mf-warning" role="alert">{{ error }}</p>
    <p v-else-if="busy" class="mf-note" role="status">正在读取本机执行记录…</p>
    <p v-else-if="!rows.length" class="mf-note">没有匹配的执行记录。旧任务未保存的上下文无法补录。</p>
    <div v-if="rows.length" class="mf-box">
      <button v-for="row in rows.slice(0,limit)" :key="JSON.stringify([row.chat.id,row.task.id,row.item.actorId])"
              type="button" class="entry" :disabled="busy" @click="inspect(row.item)">
        <Workflow :size="17" aria-hidden="true"/>
        <span class="title"><strong>{{ row.task.title }}</strong>
          <small>{{ row.room }} · {{ row.actor }} · {{ new Date(row.item.lastAt).toLocaleString() }}</small>
        </span>
        <span class="meta">{{ row.status }}<small>{{ row.item.count ? row.item.count+' 次调用' : '仅执行步骤' }}</small></span><ChevronRight :size="15"/>
      </button>
    </div>
    <button v-if="rows.length > limit" type="button" class="mf-link" @click="limit += 24">显示更多任务</button>
    <TaskFlow v-if="active" :key="JSON.stringify(active.item)" :chat="active.chat" :project="active.project"
              :task="active.task" :heading="active.task.title" :initial-actor-id="active.item.actorId"
              :initial-steps="active.item.count===0" @close="picked=undefined"/>
  </section>
</template>

<style scoped>
.agent-tasks { display:grid; gap:12px; min-width:0; padding:10px 0; }
.mf-controls { flex-wrap:wrap; }
.filter,select { background:var(--panel,#fff); color:inherit; border:1px solid var(--line); border-radius:7px; padding:8px; min-width:0; max-width:100%; }
.filter { flex:1 1 150px; }
.entry { width:100%; display:flex; align-items:center; text-align:left; gap:12px; font-size:13px; padding:12px 14px; }
.entry:hover { background:var(--tint); }
.entry+.entry { border-top:1px solid var(--line); }
.title { flex:1; min-width:0; overflow-wrap:anywhere; }
.meta { color:var(--accent); text-align:right; }
small { display:block; font-size:12px; color:var(--muted); margin-top:4px; }
</style>
