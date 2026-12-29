<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Laptop, ShieldCheck } from 'lucide-vue-next'
import type { ProjectView, Conversation, TakeoverPreview, SavedProgress } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { nameFor, taskLabels } from '../view.ts'
import { scheduleTime } from '../schedules/index.ts'
import { ProjectReceipts } from '../project-receipts/index.ts'
import Sheet from './Sheet.vue'
const props=defineProps<{chat:Conversation,control: NonNullable<ProjectView['control']>}>()
const emit = defineEmits<{close:[]}>()
const { state, command, notify } = useDesk()
const device = ref(props.control.backupDeviceId || '')
const busy = ref(false)
const error = ref('')
const op = operationId()
const devices = computed(()=>state.value.devices.filter(d=>!d.revoked&&d.trusted&&!d.current))
const mine = computed(()=>props.control.holderId===state.value.session?.deviceId)
const holder = computed(()=>state.value.devices.find(d=>d.id===props.control.holderId))
const managed = computed(()=>state.value.projects.find(p=>p.conversationId===props.chat.id)?.managerReview)
// A handover summary does not contain a live approval record.
const snapshotLabels = computed(()=>managed.value ? {...taskLabels,submitted:'已提交'} : taskLabels)
const cadenceLabels={daily:'每天',weekly:'每周',monthly:'每月'}
const preview=ref<TakeoverPreview>()
const saved=ref<SavedProgress[]>()
const loading=ref(false)
watch(()=>[props.control.holderId,props.chat.id,state.value.session?.accountId,props.control.reviewRecovery] as const,
  (next,prev)=>{ if(next.some((v,i)=>v!==prev[i])) {preview.value=undefined;saved.value=undefined} })
async function viewSaved(){
  if(busy.value)return
  busy.value=true
  error.value=''
  const conversationId=props.chat.id
  try {
    const rows=await command('control.savedProgress',{conversationId,requestId:crypto.randomUUID()}) as SavedProgress[]
    if(props.chat.id===conversationId)saved.value=rows
  } catch(e) {error.value=errorText(e)}
  finally {busy.value=false}
}
async function review() {
  if(busy.value) return
  const holderId=props.control.holderId
  const conversationId=props.chat.id
  preview.value=undefined
  busy.value=loading.value=true
  error.value=''
  try {
    const data=await command('control.preview',{conversationId:props.chat.id,requestId:crypto.randomUUID()}) as TakeoverPreview
    if(holderId!==props.control.holderId || conversationId!==props.chat.id || mine.value!==!!data?.conflict ||
      data?.conflict && (!data.conflict.token || !Array.isArray(data.conflict.localTasks) || !props.control.reviewRecovery))
      throw new Error('调度设备已变更，请重新核对')
    if(!data || !Number.isSafeInteger(data.expectedFence) || !(data.headHash===null || typeof data.headHash==='string')
      || !Number.isSafeInteger(data.pending) || !Array.isArray(data.tasks) || !Array.isArray(data.schedules)) {
      throw new Error('未取得完整的交接清单，请重新核对')
    }
    preview.value=data
  } catch(e) { error.value=errorText(e) }
  finally { busy.value=loading.value=false }
}
async function run(action:'takeover'|'backup'|'withdraw'|'pause'|'resume'|'cancel'|'adoptProgress'|'abandonTakeover') {
  const resolve=action==='adoptProgress'||action==='abandonTakeover'
  if (busy.value || action==='takeover' && (!preview.value || mine.value || preview.value.conflict) ||
    resolve && (!mine.value || !preview.value?.conflict || !props.control.reviewRecovery ||
      action==='adoptProgress' && !preview.value.conflict.canAdopt)) return
  busy.value=true
  error.value=''
  try {
    const input = {conversationId:props.chat.id,
      ...(action==='takeover' && {confirmed:true,expectedFence:preview.value!.expectedFence,headHash:preview.value!.headHash}),
      ...(resolve && {confirmed:true,token:preview.value!.conflict!.token}),
      ...(action==='backup' && {deviceId:device.value || null})}
    await command('control.'+action, { ...input,requestId:op.for([action,input]) })
    op.clear()
    notify('已提交调度请求，请以项目状态为准')
  } catch(e) { error.value=errorText(e) }
  finally {busy.value=false;preview.value=undefined}
}
</script>
<template>
  <Sheet title="项目调度" :busy="busy" @close="emit('close')">
    <div class="m-form">
      <p class="m-muted">控制范围包括整个项目及其全部任务小群。</p>
      <div class="current m-form">
        <div class="m-row">
          <Laptop :size="19"/><strong class="m-grow">{{ mine ? '本机调度' : holder?.name || (control.holderId ? '其他设备调度' : '等待调度') }}</strong>
          <span class="m-tag" v-if="control.canRun">可执行</span>
        </div>
        <p>{{ control.label || (control.pending?'暂停尚未生效':control.paused?'已暂停':control.canRun?'项目正常运行':'请核实当前设备的调度资格') }}</p>
        <ProjectReceipts :key="chat.id" :chat="chat" :pending="control.pendingReceipts" :disabled="busy" @resolved="preview=undefined"/>
        <div class="m-row choices" v-if="!preview&&!saved">
          <button class="m-btn" v-if="control.pending" @click="run('withdraw')" :disabled="busy">撤回暂停申请</button>
          <button class="m-btn" v-else-if="control.paused" @click="run('resume')" :disabled="busy">恢复整个项目</button>
          <button class="m-btn" v-else @click="run('pause')" :disabled="busy">申请暂停整个项目</button>
          <button v-if="control.transfer" class="m-btn" :disabled="busy" @click="run('cancel')">撤销移交</button>
          <button class="m-primary" v-if="!mine" @click="review" :disabled="busy">{{ loading?'正在获取交接清单…':'本机接管' }}</button>
          <button class="m-primary" v-else-if="control.reviewRecovery" @click="review" :disabled="busy">核对两端进度</button>
          <button class="m-btn" v-if="control.hasSavedProgress" @click="viewSaved" :disabled="busy">查看本机保留记录</button>
        </div>
      </div>
      <div v-if="saved" class="m-form">
        <strong>本机保留记录</strong>
        <p class="m-muted">仅供核对。这里的候选和验收记录不会参与调度或交付。</p>
        <div class="handover m-scroll">
          <section v-for="(row,i) in saved" :key="i">
            <strong>{{new Date(row.savedAt).toLocaleString('zh-CN')}}</strong>
            <details v-for="t in row.tasks" :key="JSON.stringify([t.conversationId,t.id])" class="m-wrap">
              <summary>{{t.group}} · {{t.title}} {{t.status==='awaitingReply'?'':t.version}} · {{snapshotLabels[t.status]}}</summary>
              <p class="preserved">{{ t.text || '没有候选正文' }}</p>
            </details>
          </section>
        </div>
        <button class="m-btn" @click="saved=undefined">返回调度</button>
      </div>
      <div class="m-form" v-if="preview && (!mine || preview.conflict)">
        <section v-if="preview.conflict" aria-label="本机未同步进度">
          <strong>本机保留的任务 · {{ preview.conflict.localTasks.length }}</strong>
          <div class="handover m-scroll">
            <div class="m-row" v-for="t in preview.conflict.localTasks" :key="JSON.stringify([t.conversationId,t.id])">
              <div class="m-grow m-wrap"><p class="m-muted">{{t.group}}</p>{{t.title}}</div>
              <span class="m-tag">{{snapshotLabels[t.status] || '待核对'}}</span>
            </div>
          </div>
        </section>
        <div>
          <strong>上次同步的在途任务 · {{ preview.tasks.length }}</strong>
          <p class="m-muted">{{ preview.syncedAt?'同步于 '+new Date(preview.syncedAt).toLocaleString('zh-CN'):'还没有可确认的同步时间' }}</p>
        </div>
        <div v-if="preview.tasks.length" class="handover m-scroll">
          <div class="m-row" v-for="t in preview.tasks" :key="JSON.stringify([t.conversationId,t.id])">
            <div class="m-grow m-wrap"><p class="m-muted">{{ t.group }}</p>{{ t.title }}</div>
            <span class="m-tag">{{ snapshotLabels[t.status] || '待核对' }}</span>
          </div>
        </div>
        <section v-if="preview.schedules.length" aria-label="待接管的周期任务">
          <strong>周期任务 · {{ preview.schedules.length }}</strong>
          <div class="handover m-scroll">
            <div v-for="s in preview.schedules" :key="s.id" class="m-row schedule">
              <div class="m-grow m-wrap">
                <p class="m-muted">{{ s.group }} · {{ cadenceLabels[s.cadence] }} · {{ nameFor(state,s.assigneeId) }}</p>
                <p>{{ s.title }}</p>
                <p class="m-muted">已派发 {{ s.issued }} 期 · {{ s.nextAt<=Date.now()?'待补做起点':'下期' }}
                  {{ scheduleTime(s,s.nextAt) }}（{{ s.timeZone }}）</p>
              </div>
              <span class="m-tag" :class="{paused:s.status==='paused'}">{{ s.status==='paused'?'已暂停':'已启用' }}</span>
            </div>
          </div>
          <p class="m-muted reminder">接管后，核实权限再按原时区补齐缺期。已暂停的安排仍需手动恢复。</p>
        </section>
        <p v-if="preview.pending>0" class="m-tip">{{ preview.pending }} 项外部操作待核对，不会自动重发。{{ managed?'请先核对这些操作的回执':'正式交付前请先确认回执' }}，其他独立工作可继续。</p>
        <template v-if="preview.conflict">
          <p class="m-tip">{{ preview.conflict.reason || '采用后，整个项目按上次同步进度继续。本机原有任务和候选会保留为只读记录，原件和目录权限不变。'+(managed?'自动保存文件仍需本机授权。':'正式交付需另行确认。') }}</p>
          <p class="m-muted">放弃本次接管会保留本机工作并释放调度权。请在最近完成同步的设备核对并接管。</p>
        </template>
        <p v-else class="m-tip">请确认上次同步的进度。接管后旧设备将停止调度，未同步的工作和本机原件可能缺失。继续接管？</p>
        <div class="m-end choices"><button class="m-btn" :disabled="busy" @click="preview=undefined">取消</button>
          <button class="m-btn" :disabled="busy" @click="review">刷新清单</button>
          <template v-if="preview.conflict">
            <button class="m-btn" :disabled="busy" @click="run('abandonTakeover')">确认放弃本次接管</button>
            <button class="m-primary" v-if="preview.conflict.canAdopt" :disabled="busy" @click="run('adoptProgress')">保留本机记录并采用已同步进度</button>
          </template>
          <button v-else class="m-primary" :disabled="busy" @click="run('takeover')">确认接管</button></div>
      </div>
      <template v-if="state.standalone!==true && mine&&!preview&&!saved&&!control.reviewRecovery">
        <label class="m-label">备用调度设备
          <select class="m-input" v-model="device"><option value="">不设备用设备</option>
            <option v-for="d in devices" :key="d.id" :value="d.id">{{ d.name }}</option></select>
        </label>
        <span class="m-muted">旧资格失效后，备用设备才可代为调度。主动移交时请在目标设备点击接管。</span>
        <button class="m-btn" @click="run('backup')" :disabled="busy || device===(control.backupDeviceId||'')"><ShieldCheck :size="17"/>保存备用安排</button>
      </template>
      <p class="m-error" role="alert" v-if="error">{{ error }}</p>
    </div>
  </Sheet>
</template>
<style scoped>
.current { background: var(--soft); padding:14px; gap:12px; border-radius:12px; }
.choices { flex-wrap:wrap; }
.preserved { white-space:pre-wrap; }
details { padding:8px 0; }
summary { cursor:pointer; }
.handover { max-height:32dvh; }
.handover .m-row { padding:8px 0; border-bottom:1px solid var(--line); }
.schedule { align-items:flex-start; }
.schedule .m-tag.paused { color:#916120; background:#fff1d9; }
.reminder { margin-top:8px; }
</style>
