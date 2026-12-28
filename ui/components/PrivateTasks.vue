<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowUpRight, ClipboardCheck, Pause, Send } from 'lucide-vue-next'
import type { Conversation } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { canReplyToTask, needsSupplement, taskStatusLabel, titleFor } from '../view.ts'
import Sheet from './Sheet.vue'
import TaskReconnect from './TaskReconnect.vue'

const props=defineProps<{chat:Conversation}>()
const {state,command,open,me,notify}=useDesk()
const op=operationId()
const busy=ref(false)
const error=ref('')
const agentId=computed(()=>props.chat.agentIds[0])
const work=computed(()=>state.value.projects.flatMap(project=>{
  const group=state.value.conversations.find(c=>c.id===project.conversationId)
  if(!group || project.status==='closed' || project.progressPending) return []
  const owner=group.ownerId===me
  return project.tasks.filter(t=>t.assigneeId===agentId.value && (needsSupplement(t) ||
    ['waiting','assigned','running','paused','awaitingReply'].includes(t.status)))
    .map(task=>({
      group, project, task, owner, relay:task.status==='paused' && task.reason==='本人工作已暂停，等待转达确认',
      key:JSON.stringify([group.id,task.id,task.title,task.status,task.reason,task.version,task.assigneeId])
    }))
}))
type Work=typeof work.value[number]
const choice=ref<Work>()
const current=computed(()=>work.value.find(row=>row.key===choice.value?.key && row.owner))
function choose(row:Work) { choice.value=row; error.value='' }
async function update() {
  const row=current.value
  if(busy.value || !row) return
  busy.value=true
  error.value=''
  try {
    const action=row.relay?'project.relayPause':'project.pausePrivate'
    const input={conversationId:row.group.id,taskId:row.task.id,privateConversationId:props.chat.id,agentId:agentId.value}
    await command(action,{...input,requestId:op.for({action,...input})})
    op.clear()
    choice.value=undefined
    notify(row.relay?'已在原群转达暂停指令':'已暂停本项工作，并向管理员询问影响')
  } catch(e) { error.value=errorText(e) }
  finally { busy.value=false }
}
</script>
<template>
  <div class="private-tasks m-scroll">
    <div v-if="!work.length" class="m-empty"><ClipboardCheck :size="28"/>没有在途的项目任务</div>
    <template v-else>
      <p class="m-muted">只处理你选中的一项工作，私聊内容不会转发到项目群。</p>
      <article v-for="item in work" :key="item.key" class="m-col">
        <div class="m-row">
          <button class="m-text m-grow" @click="open(item.group.id,item.task.id)">
            <span class="m-clip">{{ titleFor(state,item.group) }}</span><ArrowUpRight :size="13"/>
          </button>
          <span class="m-tag">{{ taskStatusLabel(item.task) }}</span>
        </div>
        <strong class="m-wrap">{{ item.task.title }}</strong>
        <TaskReconnect v-if="item.task.reconnecting || item.task.thinking" :chat="item.group" :project="item.project" :task="item.task"/>
        <p v-if="item.task.reason" class="m-muted m-wrap">{{ item.task.reason }}</p>
        <button v-if="item.task.status==='awaitingReply'" class="m-btn accent" @click="open(item.group.id,item.task.id)">
          {{ canReplyToTask(state,item.group,item.project,item.task) ? '查看问题并回复' : '查看问题' }}
        </button>
        <button v-else-if="needsSupplement(item.task)" class="m-btn accent" @click="open(item.group.id,item.task.id)">
          {{ canReplyToTask(state,item.group,item.project,item.task) ? '补充信息后继续' : '查看受阻原因' }}
        </button>
        <button v-else-if="item.owner && item.task.status!=='paused'" class="m-btn" @click="choose(item)"><Pause :size="15"/>暂停本项</button>
        <button v-if="item.owner && item.relay" class="m-btn" @click="choose(item)"><Send :size="15"/>转达暂停指令</button>
      </article>
    </template>
    <Sheet v-if="choice" :title="choice.relay?'向项目群转达暂停指令':'暂停本项工作'" :busy="busy" @close="choice=undefined">
      <div class="m-form">
        <strong class="m-wrap">{{ titleFor(state,choice.group) }} · {{ choice.task.title }}</strong>
        <p v-if="choice.relay">只在原群告知「经群主同意，暂停该任务」，不转发私聊内容。</p>
        <p v-else>该智能体将先停下本项工作，在原群 @管理员 询问影响和确认要求，不会转发私聊内容。其他独立工作照常进行。</p>
        <p v-if="!current && !busy" class="m-tip">任务状态已变化，请关闭后重新查看。</p>
        <p v-else-if="error" class="m-error" role="alert">{{ error }}</p>
        <div class="m-end">
          <button class="m-btn" :disabled="busy" @click="choice=undefined">取消</button>
          <button class="m-primary" :disabled="busy || !current" @click="update">{{ choice.relay?'同意转达':'确认暂停' }}</button>
        </div>
      </div>
    </Sheet>
  </div>
</template>
<style scoped>
.private-tasks { padding:16px; }
article { margin-top:12px; border:1px solid var(--line); padding:13px; gap:10px; border-radius:12px; }
.m-text { justify-content:start; }
.m-text svg { flex:none; }
.m-btn { min-height:32px; font-size:13px; }
</style>
