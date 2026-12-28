<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChevronsRight, Megaphone } from 'lucide-vue-next'
import type { AppState } from '../../src/shared/api.ts'
import { customizationOf, numericOptions } from '../../src/shared/customization.ts'
import { useDesk } from '../desk.ts'
import { errorText } from '../host.ts'

const props = defineProps<{grant:AppState['collaborations'][number],authorized:boolean}>()
const busy = defineModel<boolean>('busy',{required:true})
const emit = defineEmits<{start:[],activate:[]}>()
const {state,me,command} = useDesk()
const room = computed(()=>state.value.conversations.find(c=>c.id===props.grant.conversationId))
const project = computed(()=>state.value.projects.find(p=>p.conversationId===props.grant.conversationId))
const card = computed(()=>state.value.agents.find(a=>a.id===props.grant.agentId && a.ownerId===props.grant.ownerId))
const invitation = computed(()=>project.value?.invitations?.find(i=>i.id===props.grant.id))
const waitMinutes = computed(()=>customizationOf(state.value.settings).inviteWaitMinutes)
// Existing recommendations keep their original wait, including pre-settings records.
const minimumWait = numericOptions.inviteWaitMinutes.min
const publishedWait = computed(()=>invitation.value?.inviteWaitMinutes ?? minimumWait)
const owner = computed(()=>room.value?.kind==='task' && !room.value.asAgentId && room.value.ownerId===me
  && props.grant.requesterId===me)
const waiting = computed(()=>invitation.value?.status==='publishing' || invitation.value?.status==='pending')
const canPublish = computed(()=>owner.value && !!project.value?.invitations && !invitation.value && props.grant.status==='pending'
  && state.value.online && project.value?.status==='active' && project.value.control?.canRun
  && card.value?.shared && !card.value.manager && room.value?.revision===props.grant.revision)
const canInvite = computed(()=>owner.value && props.grant.status==='pending' && props.authorized
  && !waiting.value && invitation.value?.status!=='joined')
const canStop = computed(()=>owner.value && props.grant.status==='pending' && (waiting.value || invitation.value?.status==='held'))
const status = {
  publishing:'正在发布推荐', pending:'已发布推荐', held:'已暂缓自动邀请',
  rejected:'已拒绝自动邀请', joined:'已邀请入群', ended:'推荐已结束'
}
const editing = ref(false)
const consent = ref<number|null>(null)
const error = ref('')
function reset() {
  consent.value = null
  editing.value = false
  error.value = ''
}
watch([canPublish,waitMinutes,()=>room.value?.title,()=>card.value?.name,()=>project.value?.goalVersion,()=>invitation.value?.status],reset)

async function submit(action:'recommend'|'hold'|'reject') {
  if (busy.value) return
  if (action==='recommend') {
    if (!canPublish.value || !editing.value || consent.value!==waitMinutes.value) return
  } else if (!canStop.value || (action==='hold' && !waiting.value)) return
  busy.value = true
  emit('start')
  error.value = ''
  try {
    const {conversationId,id} = props.grant
    await command('invitation.'+action,{conversationId,id,...(action==='recommend' && {
      confirmed:true,autoInvite:true,...(consent.value!==minimumWait && {inviteWaitMinutes:consent.value})
    })})
    reset()
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
</script>

<template>
  <template v-if="owner">
    <section v-if="invitation && (grant.status==='pending' || invitation.status==='joined' && grant.status==='active')"
      class="recommendation" aria-label="小群推荐">
      <div class="m-row">
        <strong role="status">{{ status[invitation.status] }}</strong>
        <span class="m-muted m-grow m-clip" :title="room?.title">{{ room?.title }}</span>
      </div>
      <p v-if="waiting" class="m-muted">
        发布满 {{ publishedWait }} 分钟后复核群消息、人选和五项授权，通过后自动邀请。
        <template v-if="invitation.dueAt">最早复核时间为 {{ new Date(invitation.dueAt).toLocaleString('zh-CN') }}。</template>
      </p>
      <p v-if="invitation.status==='rejected'" class="m-muted">五项授权齐备后仍可手动邀请，也可撤销协作。</p>
      <p v-else-if="invitation.reason" class="m-muted m-wrap">{{ invitation.reason }}</p>
      <template v-if="canStop">
        <p v-if="!state.online" class="m-muted">当前离线，暂缓和拒绝仅在本机生效。</p>
        <p v-if="waiting" class="m-muted">暂缓或拒绝后，本次申请只能手动邀请。</p>
        <div class="m-end">
          <button class="m-text danger" :disabled="busy" @click="submit('reject')">拒绝自动邀请</button>
          <button v-if="waiting" class="m-btn m-sm" :disabled="busy" @click="submit('hold')">暂缓邀请</button>
        </div>
      </template>
    </section>
    <section v-else-if="editing && canPublish" class="recommendation" aria-label="发布推荐">
      <p class="m-wrap">将在「{{ room?.title }}」公开智能体名「{{ card?.name }}」和任务编号「{{ grant.taskId }}」。入群后需另行派工。</p>
      <label class="m-check">
        <input type="checkbox" v-model="consent" :true-value="waitMinutes" :false-value="null" :disabled="busy">
        <span>允许推荐发布满 {{ waitMinutes }} 分钟后，五项授权齐备且群消息复核通过时自动邀请入群。</span>
      </label>
      <div class="m-end">
        <button class="m-btn m-sm" :disabled="busy" @click="reset">取消</button>
        <button class="m-primary m-sm" :disabled="busy || consent!==waitMinutes" @click="submit('recommend')">确认发布</button>
      </div>
    </section>
    <p v-if="error" role="alert" class="m-error">{{ error }}</p>
    <div v-if="!editing && (canPublish || canInvite)" class="m-end">
      <button v-if="canPublish" class="m-btn m-sm" :disabled="busy" @click="editing=true"><Megaphone :size="14"/>发布推荐</button>
      <button v-if="canInvite" class="m-primary m-sm" :disabled="busy || !state.online" @click="emit('activate')">邀请加入小群<ChevronsRight :size="16"/></button>
    </div>
  </template>
</template>
<style scoped>
.recommendation { display: grid; gap: 8px; padding: 12px; border-radius: 10px; background: var(--soft); font-size: 13px; }
.m-check { align-items: flex-start; }
.m-check input { margin-top: 2px; }
</style>
