<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { CalendarClock, Plus } from 'lucide-vue-next'
import type { Conversation, ProjectView, ScheduleView } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { nameFor } from '../view.ts'
import { scheduleTime } from './time.ts'

const props=defineProps<{chat:Conversation,project:ProjectView,writable:boolean}>()
const emit=defineEmits<{info:[]}>()
const {state,me,command,notify}=useDesk()
const labels={daily:'每天',weekly:'每周',monthly:'每月'}
const statuses={active:'已启用',paused:'已暂停',stopped:'已停止'}
const notices={create:'已创建周期任务',pause:'已暂停周期任务',resume:'已恢复周期任务',stop:'已停止周期任务'}
const rows=computed(()=>(props.project.schedules ?? []).toSorted((a,b)=>
  Number(a.status==='stopped')-Number(b.status==='stopped')))
const members=computed(()=>state.value.agents.filter(a=>a.ownerId===me && !a.manager &&
  a.id!==props.chat.managerId && props.chat.agentIds.includes(a.id)))
const eligible=(id:string)=>members.value.some(a=>a.id===id)
const blocked=computed(()=>props.project.status==='closed' ? '项目已结项，周期任务已停止。'
  : !state.value.online ? '当前离线，重新连接后可管理周期任务。'
  : props.project.status==='paused' || props.project.control?.paused ? '整个项目已暂停，恢复后可管理周期任务。'
  : !props.writable ? props.project.control?.label || '请先核对本机调度资格和项目状态。' : '')
const mode=ref<'list'|'create'>()
const busy=ref(false)
const error=ref('')
const stopping=ref('')
const op=operationId()
const title=ref('')
const titleField=ref<HTMLTextAreaElement>()
const assigneeId=ref('')
const cadence=ref<ScheduleView['cadence']>('weekly')
const first=ref('')
const timeZone=ref('')
const agreed=ref(false)
const now=ref(Date.now())
const firstAt=computed(()=>{
  const date=new Date(first.value)
  const at=date.getTime()
  if (!(at>0 && at<Date.UTC(9999,0,1))) return
  // A clock gap must not silently move the first dispatch to a different hour.
  const local=new Date(at-date.getTimezoneOffset()*60000).toISOString().slice(0,16)
  if (local===first.value) return at
})
const backdated=computed(()=>!!firstAt.value && firstAt.value<=now.value)
const ready=computed(()=>!blocked.value && !!title.value.trim() && !!firstAt.value && (!backdated.value || agreed.value)
  && eligible(assigneeId.value))
watch([first,cadence,assigneeId],()=>{ agreed.value=false; now.value=Date.now() })
function nextLabel(row:ScheduleView) {
  if (row.nextAt && row.nextAt<=Date.now()) return row.status==='paused' ? '恢复后补做起点' : '待补做起点'
  return row.status==='paused' ? '恢复后下期' : '下期'
}
function open(next?:typeof mode.value) {
  mode.value=next
  stopping.value=error.value=''
  if (next==='create') {
    title.value=first.value=''
    assigneeId.value=members.value[0]?.id ?? ''
    cadence.value='weekly'
    timeZone.value=Intl.DateTimeFormat().resolvedOptions().timeZone
    agreed.value=false
    void nextTick(()=>titleField.value?.focus())
  }
}
async function submit(action:keyof typeof notices,row?:ScheduleView) {
  if (busy.value || blocked.value || props.chat.ownerId!==me || props.chat.asAgentId ||
      props.project.conversationId!==props.chat.id) return
  now.value=Date.now()
  if (action==='create') {
    if (!ready.value) return
    if (timeZone.value!==Intl.DateTimeFormat().resolvedOptions().timeZone) {
      error.value='本机时区已变化，请返回列表后重新创建。'
      return
    }
  } else if (!row || !rows.value.includes(row) || row.status==='stopped' ||
      (action==='resume' && !eligible(row.assigneeId)) ||
      (action==='stop' && stopping.value!==row.id)) return
  const input={conversationId:props.chat.id,...(row ? {scheduleId:row.id} :
    {title:title.value.trim(),assigneeId:assigneeId.value,cadence:cadence.value,firstAt:firstAt.value,timeZone:timeZone.value})}
  busy.value=true
  error.value=''
  try {
    await command('schedule.'+action,{...input,requestId:op.for([action,input])})
    op.clear()
    open('list')
    notify(notices[action])
  } catch(e) { error.value=errorText(e) }
  finally { busy.value=false }
}
</script>
<template>
  <button class="m-btn" :class="{wide:chat.kind==='task'}" @click="open('list')"><CalendarClock :size="16"/>周期任务</button>
  <Sheet v-if="mode" :title="mode==='list'?'本群周期任务':'新建周期任务'" :width="510" :busy="busy" @close="open()">
    <div class="m-form">
      <p v-if="blocked" class="m-tip">{{ blocked }}</p>
      <p v-if="project.status!=='closed'" class="m-muted">由当前调度设备派工，客户端退出后暂停。重新上线或由其他设备接管并核对权限后，按原时区默认补做所有缺期。已派发的期次不重复创建。</p>
      <template v-if="mode==='list'">
        <p v-if="!rows.length" class="m-muted">本群还没有周期任务。</p>
        <article v-for="row in rows" :key="row.id">
          <div class="m-row">
            <strong class="m-grow m-wrap">{{ labels[row.cadence] }} · {{ nameFor(state,row.assigneeId) }}</strong>
            <span class="m-tag" :class="row.reason?'paused':row.status">{{ row.reason?'暂缓派工':statuses[row.status] }}</span>
          </div>
          <p class="m-wrap">{{ row.title }}</p>
          <div class="m-muted m-wrap">首次 · {{ scheduleTime(row,row.firstAt) }}（{{ row.timeZone }}）<br>
            <template v-if="row.nextAt">{{ nextLabel(row) }} · {{ scheduleTime(row,row.nextAt) }}<br></template>已派发 {{ row.issued }} 期
          </div>
          <p v-if="row.reason" class="m-tip">{{ row.reason }}</p>
          <p v-else-if="row.status==='paused' && !eligible(row.assigneeId)" class="m-tip">恢复前请核对执行者的群成员资格和授权。</p>
          <template v-if="!blocked && row.status!=='stopped'">
            <template v-if="stopping===row.id">
              <p class="m-tip">停止后无法恢复，缺期不再补做。已派发的任务不受影响。</p>
              <div class="m-end">
                <button class="m-btn m-sm" :disabled="busy" @click="stopping=''">取消</button>
                <button class="m-danger m-sm" :disabled="busy" @click="submit('stop',row)">确认停止</button>
              </div>
            </template>
            <div v-else class="m-end">
              <button class="m-text danger" :disabled="busy" @click="stopping=row.id">停止</button>
              <button v-if="row.status==='active'" class="m-btn m-sm" :disabled="busy" @click="submit('pause',row)">暂停</button>
              <button v-else class="m-btn m-sm" :disabled="busy || !eligible(row.assigneeId)" @click="submit('resume',row)">
                {{ row.nextAt && row.nextAt<=Date.now()?'恢复并补做':'恢复' }}
              </button>
            </div>
          </template>
        </article>
        <p v-if="!blocked && rows.some(s=>s.status!=='stopped')" class="m-muted">暂停只影响新派工，恢复后会补做暂停期间的所有缺期。</p>
      </template>
      <form v-else-if="members.length" id="schedule-form" class="m-form" @submit.prevent="submit('create')">
        <label class="m-label">每期工作要求
          <textarea ref="titleField" class="m-input" required maxlength="2000" rows="2" :disabled="busy" v-model="title" placeholder="例如，汇总本周进展和待解决的问题"></textarea>
        </label>
        <label class="m-label">执行者
          <select v-model="assigneeId" required class="m-input" :disabled="busy">
            <option v-for="agent in members" :key="agent.id" :value="agent.id">{{ agent.name }} · {{ agent.role }}</option>
          </select>
        </label>
        <label class="m-label">重复周期
          <select v-model="cadence" class="m-input" :disabled="busy">
            <option v-for="(name,key) in labels" :key="key" :value="key">{{ name }}</option>
          </select>
        </label>
        <label class="m-label">首次派工时间（{{ timeZone }}）
          <input class="m-input" type="datetime-local" step="60" required v-model="first" :disabled="busy">
        </label>
        <p v-if="first && !firstAt" class="m-error" role="alert">请填写当前时区有效的日期和时间。</p>
        <p v-if="cadence==='monthly'" class="m-muted">按首次日期重复。某月没有这一天时，当月改在最后一天派工。</p>
        <label v-if="backdated" class="m-check m-tip">
          <input type="checkbox" v-model="agreed" :disabled="busy">
          首次时间已过，确认从这一天起逐期补做所有缺期。
        </label>
      </form>
      <template v-else>
        <p>请先把自己的执行智能体加入本群并确认授权。管理员不能执行周期任务。</p>
        <button class="m-btn" @click="emit('info')">查看群成员</button>
      </template>
      <p v-if="error" role="alert" class="m-error">{{ error }}</p>
    </div>
    <template #footer v-if="mode==='create' || !blocked">
      <div class="m-end">
        <button v-if="mode==='list'" class="m-primary" :disabled="busy" @click="open('create')"><Plus :size="16"/>新建周期任务</button>
        <template v-else>
          <button class="m-btn" :disabled="busy" @click="open('list')">返回列表</button>
          <button v-if="members.length" form="schedule-form" type="submit" class="m-primary" :disabled="!ready || busy">确认创建</button>
        </template>
      </div>
    </template>
  </Sheet>
</template>
<style scoped>
.wide { flex-basis:100%; }
article { display:grid; gap:8px; padding:13px; border:1px solid var(--line); border-radius:10px; }
.paused { color:#916120; background:#fff1d9; }
.stopped { color:var(--muted); background:var(--soft); }
</style>
