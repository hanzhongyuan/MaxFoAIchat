<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Blocks } from 'lucide-vue-next'
import type { Conversation, ProjectView } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { errorText } from '../host.ts'

const props = defineProps<{chat:Conversation, project:ProjectView}>()
const { state, me, command, notify } = useDesk()
const options = {
  scan: {
    name:'默认方案', memory:'hybrid',
    description:'记忆使用混合检索。已就绪的任务按计划顺序执行。'
  },
  priority: {
    name:'近期修订与交期优先', memory:'recent',
    description:'混合检索保留精确匹配和置顶顺序，其余记忆优先显示近期修订。已就绪的任务按交期从早到晚执行，同期按计划顺序，未设交期的排在最后。'
  }
} as const
const current = computed(()=>{
  const c = props.project.components
  if (c && Number.isSafeInteger(c.generation) && c.generation>=0
    && Object.hasOwn(options,c.implementation) && options[c.implementation].memory===c.memory) return c
})
const target = computed(()=>current.value?.implementation==='scan'?'priority':'scan')
const problem = computed(()=>{
  const { chat, project } = props
  const { online, session, activeId } = state.value
  const { control } = project
  if (!session || session.locked || session.accountId!==me || chat.ownerId!==me || chat.asAgentId
    || activeId!==chat.id || project.conversationId!==chat.id) return '仅群主本人可更换当前群的组件。'
  if (!online) return '当前离线，请重新连接后再更换。'
  if (!current.value) return '无法核对当前组件，请刷新后再试。'
  if (control?.paused || project.status==='paused') return '项目已暂停，请先恢复运行。'
  if (project.status!=='active' || !control?.canRun || control.pending || control.transfer
    || control.holderId && control.holderId!==session.deviceId) return '请先在「整个项目的调度」中核对本机调度权。'
  if (project.tasks.some(t=>t.status==='running')) return '请等本群正在运行的任务结束或暂停后再更换。'
  return ''
})
const open = ref(false)
const busy = ref(false)
const confirmed = ref(false)
const error = ref('')
// Repeated state polls leave consent intact. A different revision or authority requires a fresh review.
watch([open, problem, ()=>current.value?.generation, ()=>current.value?.implementation, ()=>props.chat.title, ()=>props.chat.revision,
  ()=>props.project.control?.holderId, ()=>state.value.session?.deviceId], ()=>{
  confirmed.value = false
  error.value = ''
})
onBeforeUnmount(()=>{open.value=false})
async function replace() {
  if (!open.value || busy.value || problem.value || !confirmed.value || !current.value) return
  const { generation } = current.value
  const implementation = target.value
  busy.value = true
  error.value = ''
  try {
    await command('components.replace',{conversationId:props.chat.id,implementation,generation,confirmed:true})
    if (!open.value) return
    if (current.value?.implementation!==implementation || current.value.generation!==generation+1) {
      throw new Error('尚未核实更换结果，请先刷新本群的组件设置。')
    }
    open.value = false
    notify('本群已切换到「'+options[implementation].name+'」')
  } catch (e) {
    confirmed.value = false
    error.value = errorText(e)
  } finally { busy.value = false }
}
</script>

<template>
  <button class="m-text" type="button" aria-haspopup="dialog" @click="open=true"><Blocks :size="15"/>本群组件</button>
  <Sheet v-if="open" title="记忆与调度组件" :busy="busy" @close="open=false">
    <div class="m-form">
      <p class="m-wrap">仅在此设备的{{ chat.kind==='task'?'任务小群':'项目群' }}「{{ chat.title }}」生效。原有任务和授权保留。</p>
      <template v-if="current">
        <div v-for="id in [current.implementation,target]" :key="id" class="option">
          <div class="m-row">
            <span class="m-tag" :class="{active:id===current.implementation}">{{ id===current.implementation?'当前':'更换为' }}</span>
            <strong>{{ options[id].name }}</strong>
          </div>
          <p>{{ options[id].description }}</p>
        </div>
      </template>
      <p v-if="problem" role="alert" class="m-tip">{{ problem }}</p>
      <template v-else>
        <p v-if="!project.control?.holderId" class="m-tip">本机将同时取得整个项目的调度权。</p>
        <label class="m-check">
          <input type="checkbox" v-model="confirmed" :disabled="busy">
          我确认同时更换两项组件，启用「{{ options[target].name }}」
        </label>
      </template>
      <p v-if="error" role="alert" class="m-error">{{ error }}</p>
    </div>
    <template #footer>
      <div class="m-end">
        <button type="button" class="m-btn" :disabled="busy" @click="open=false">取消</button>
        <button type="button" class="m-primary" :disabled="busy || !!problem || !confirmed" @click="replace">{{ busy?'正在更换…':'确认更换' }}</button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.m-form { gap:12px; }
.option { border:1px solid var(--line); border-radius:10px; padding:12px; }
.option p { margin-top:6px; font-size:13px; color:#506466; }
.m-tag.active { background:var(--soft); color:#506466; }
</style>
