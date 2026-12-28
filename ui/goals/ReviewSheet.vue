<script setup lang="ts">
import { computed, ref } from 'vue'
import type { TaskView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { dateLabel, timeOfDay } from '../view.ts'
import Sheet from '../components/Sheet.vue'
import { useDecision, type DecisionProps } from './index.ts'

const props=defineProps<DecisionProps & {task:TaskView}>()
const emit=defineEmits<{close:[],select:[id:string]}>()
const { state, me }=useDesk()
const { name, others, messages, submit, busy, error }=useDecision(props)
const titles={list:'交期与复核',risk:'提示延期风险',open:'提出专业分歧',review:'登记独立复核',resolve:'群主裁定分歧'}
const labels={independent:'待独立复核',owner:'待群主裁定',resolved:'已解决'}
const mode=ref<keyof typeof titles>('list')
const selected=ref('')
const version=ref<string>()
const text=ref('')
const reviewer=ref('')
const message=ref('')
const result=ref<boolean>()
const disputes=computed(()=>props.project.disputes?.filter(d=>d.taskId===props.task.id).reverse() ?? [])
const active=computed(()=>disputes.value.find(d=>d.id===selected.value))
const evidence=computed(()=>messages.value.filter(m=>m.senderId===active.value?.reviewerId && m.createdAt>=(active.value.openedAt ?? 0)))
const quote=computed(()=>evidence.value.find(m=>m.id===message.value))
const reviewers=computed(()=>others.value.filter(id=>id!==props.task.assigneeId))
const live=computed(()=>props.writable && !['cancelled','delivered'].includes(props.task.status) &&
  !['已关联修订任务','原交付待核对'].includes(props.task.reason ?? ''))
const candidate=computed(()=>live.value && !!props.task.version && ['submitted','accepted'].includes(props.task.status)
  && state.value.agents.some(a=>a.id===props.task.assigneeId && a.ownerId===me && !a.manager))
const valid=computed(()=>{
  if (!live.value) return false
  if (mode.value==='risk') return !!text.value.trim()
  if (version.value!==props.task.version) return false
  if (mode.value==='open') return candidate.value && !!text.value.trim() && (!reviewer.value || reviewers.value.includes(reviewer.value))
  if (active.value?.version!==version.value || result.value===undefined) return false
  if (mode.value==='review') return active.value?.status==='independent' && !!quote.value
  return mode.value==='resolve' && active.value?.status==='owner' && !!text.value.trim()
})
function open(next:typeof mode.value,id='') {
  mode.value=next
  selected.value=id
  version.value=props.task.version
  result.value=undefined
  error.value=text.value=reviewer.value=message.value=''
}
async function save() {
  if(!valid.value)return
  const taskId=props.task.id
  const disputeId=selected.value
  const note=text.value.trim()
  let ok=false
  if(mode.value==='risk') ok=await submit('reportRisk',{taskId,reason:note},'已提示延期风险，原交付要求不变')
  if(mode.value==='open') ok=await submit('openDispute',{taskId,version:version.value,issue:note,
    ...(reviewer.value && {reviewerId:reviewer.value})},'已登记分歧，候选稿仅供预览',reply=>{
      if(reply && typeof reply==='object' && 'taskId' in reply && typeof reply.taskId==='string' && reply.taskId!==taskId)
        emit('select',reply.taskId)
    })
  if(mode.value==='review') ok=await submit('reviewDispute',{disputeId,messageId:message.value,resolved:result.value},'已登记独立复核意见')
  if(mode.value==='resolve') ok=await submit('resolveDispute',{disputeId,decision:note,needsRevision:result.value},'已记录裁定，候选稿仍须验收')
  if(ok)open('list')
}
</script>
<template>
  <Sheet :title="titles[mode]" :width="530" :busy="busy" @close="emit('close')">
    <div class="m-form">
      <section class="topic">
        <strong class="m-wrap">{{ task.title }}</strong>
        <div class="m-row m-muted">
          <span v-if="task.version" class="m-tag">{{ task.version }}</span>
          <span v-if="task.dueAt">交期 · {{ dateLabel(task.dueAt) }} {{ timeOfDay(task.dueAt) }}</span>
          <span v-if="task.riskReportedAt">已于 {{ dateLabel(task.riskReportedAt) }} {{ timeOfDay(task.riskReportedAt) }} 提示延期风险</span>
        </div>
      </section>
      <template v-if="mode==='list'">
        <div class="m-end" v-if="live">
          <button class="m-btn" @click="open('risk')">提示延期风险</button>
          <button v-if="candidate" class="m-primary" @click="open('open')">提出专业分歧</button>
        </div>
        <p v-if="!disputes.length" class="m-muted">暂无专业分歧。可对本群自有智能体提交、尚未交付的候选稿申请复核。</p>
        <p v-else-if="disputes.some(d=>d.status!=='resolved')" class="m-tip">分歧解决前，候选稿仅供预览。解决后仍需重新验收。</p>
      </template>
      <section v-for="d in (mode==='list'?disputes:active?[active]:[])" :key="d.id" class="record">
        <div class="m-row">
          <strong class="m-grow m-wrap">{{ name(d.authorId) }} · {{ d.version }}</strong><span class="m-tag">{{ labels[d.status] }}</span>
        </div>
        <p class="m-wrap">{{ d.issue }}</p>
        <p v-if="d.reviewerId" class="m-muted m-wrap">复核人 · {{ name(d.reviewerId) }}</p>
        <p v-if="d.review" class="m-wrap">复核依据 · {{ d.review }}</p>
        <p v-else-if="d.status==='owner'" class="m-tip">暂无获准的独立复核人，请群主核实依据后裁定。</p>
        <p v-if="d.decision" class="m-wrap">群主裁定 · {{ d.decision }}</p>
        <p v-if="d.status==='resolved'" class="m-muted">{{ d.needsRevision?'要求修订后重新验收':'仍须核对验收记录' }}</p>
        <div class="m-end" v-if="mode==='list' && live && task.version===d.version">
          <button v-if="d.status==='independent'" class="m-primary" @click="open('review',d.id)">登记独立复核</button>
          <button v-if="d.status==='owner'" class="m-primary" @click="open('resolve',d.id)">裁定分歧</button>
        </div>
      </section>
      <template v-if="mode==='risk'">
        <label class="m-label">延期原因、预计影响和备选方案
          <textarea class="m-input" rows="4" v-model="text" maxlength="16000" :disabled="busy" placeholder="说明哪些内容可能晚交、预计何时补齐，以及能否先预览部分成果。"/>
        </label>
        <p class="m-muted">提示风险后，原交付要求不变。</p>
      </template>
      <template v-if="mode==='open'">
        <label class="m-label">分歧及待核对的依据
          <textarea class="m-input" rows="3" v-model="text" maxlength="16000" :disabled="busy" placeholder="请列出不一致的数据、口径和来源版本。"/>
        </label>
        <label class="m-label" v-if="reviewers.length">独立复核人
          <select class="m-input" v-model="reviewer" :disabled="busy">
            <option value="">自动选择获准的第三方</option>
            <option v-for="id in reviewers" :key="id" :value="id">{{ name(id) }}</option>
          </select>
        </label>
        <p v-else class="m-tip">本群缺少独立复核人，将交群主裁定。</p>
        <p class="m-muted">{{ task.status==='accepted'?'保留原验收记录，以同版副本复核。':'' }}提出分歧后暂停相关验收和交付。</p>
      </template>
      <template v-if="mode==='review' && active">
        <p class="m-muted">请选择复核人在本次分歧提出后发到本群的原话，核实复核结论和依据。</p>
        <label v-if="evidence.length" class="m-label">复核原话
          <select class="m-input" v-model="message" :disabled="busy" @change="result=undefined">
            <option value="">请选择</option>
            <option v-for="m in evidence" :key="m.id" :value="m.id">{{ dateLabel(m.createdAt) }} {{ timeOfDay(m.createdAt) }} · {{ m.text.slice(0,45) }}</option>
          </select>
        </label>
        <p v-else class="m-tip">尚未找到复核人的文字消息。可在聊天窗口加载更早消息。</p>
        <template v-if="quote">
          <p class="topic m-wrap">{{ quote.text }}</p>
          <label class="m-check"><input type="radio" v-model="result" :value="false" :disabled="busy">仍有分歧，交群主裁定</label>
          <label class="m-check"><input type="radio" v-model="result" :value="true" :disabled="busy">复核已解决分歧，重新验收</label>
        </template>
      </template>
      <template v-if="mode==='resolve' && active">
        <label class="m-label">裁定意见及依据
          <textarea class="m-input" rows="3" v-model="text" maxlength="16000" :disabled="busy" placeholder="说明采用的口径、依据及需要修订的内容。"/>
        </label>
        <label class="m-check"><input type="radio" v-model="result" :value="true" :disabled="busy">全部分歧解决后安排修订，重新验收</label>
        <label class="m-check"><input type="radio" v-model="result" :value="false" :disabled="busy">本项无需修订，仍须重新验收</label>
      </template>
      <p v-if="mode!=='list' && (!live || mode!=='risk' && task.version!==version)" class="m-tip">任务版本或权限已变化，请返回列表重新核对。</p>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
    </div>
    <template #footer v-if="mode!=='list'">
      <div class="m-end">
        <button class="m-btn" :disabled="busy" @click="open('list')">返回列表</button>
        <button class="m-primary" :disabled="busy || !valid" @click="save">
          {{ {risk:'确认提示',open:'确认提出',review:'确认登记',resolve:'确认裁定'}[mode] }}
        </button>
      </div>
    </template>
  </Sheet>
</template>
<style scoped>
.topic,.record { display:grid; gap:8px; padding:12px; border-radius:9px; }
.topic { background:var(--soft); }
.record { border:1px solid var(--line); }
.topic .m-row { flex-wrap:wrap; }
</style>
