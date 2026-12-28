<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { ReceiptText } from 'lucide-vue-next'
import type { Conversation, ProjectReceiptConfirmation, ProjectReceiptView } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { errorText } from '../host.ts'

const props = defineProps<{chat:Conversation, pending?:number, disabled?:boolean}>()
const emit = defineEmits<{resolved:[]}>()
const { state, me, command, notify } = useDesk()
const open = ref(false)
const busy = ref(false)
const error = ref('')
const rows = shallowRef<ProjectReceiptView[]>([])
const selected = ref(0)
const row = computed(()=>rows.value[selected.value])
const result = ref<'' | 'completed' | 'rejected'>('')
const evidence = ref('')
const confirmed = ref(false)
const keyClosed = ref(false)
const owner = computed(()=>props.chat.ownerId===me && !props.chat.asAgentId && state.value.session?.accountId===me)
const groups = computed(()=>{
  const root = props.chat.parentId ?? props.chat.id
  return new Map(state.value.conversations.filter(c=>c.ownerId===me && !c.asAgentId &&
    (c.kind==='project' && c.id===root || c.kind==='task' && c.parentId===root)).map(c=>[c.id,c]))
})
const source = computed(()=>groups.value.get(row.value?.conversationId))
const problem = computed(()=>{
  const { session, activeId, devices, online } = state.value
  if (!owner.value || session?.locked || activeId!==props.chat.id ||
      devices.some(d=>d.current && (d.revoked || d.trusted===false))) return '请在已解锁的受信设备上，由群主本人核对。'
  if (row.value && !source.value) return '原群或权限已变化，请关闭后重新核对。'
  if (!online) return '当前离线，请联网后重新读取回执。'
  return ''
})
const ready = computed(()=>open.value && row.value && !busy.value && !error.value && !problem.value &&
  /[^\s\p{C}]/u.test(evidence.value) && evidence.value.length<=2000 && confirmed.value &&
  (result.value==='completed' || result.value==='rejected' && keyClosed.value))

function reset() {
  evidence.value = result.value = ''
  confirmed.value = keyClosed.value = false
}
function close() {
  open.value = false
  rows.value = []
  reset()
}
watch([selected, problem, ()=>source.value?.revision], reset)
watch([result,evidence], ()=>{ confirmed.value = keyClosed.value = false })
watch(()=>props.pending, ()=>{
  if (open.value && !busy.value && row.value && !error.value) {
    reset()
    error.value = '待核对清单已变化，请重新读取。'
  }
})
watch([()=>state.value.session?.deviceId, ()=>props.chat.id, owner], close)
onBeforeUnmount(close)

async function review(save = false) {
  if (busy.value || props.disabled || !owner.value || (save && !ready.value)) return
  open.value = true
  if (problem.value) return
  busy.value = true
  error.value = ''
  const conversationId = props.chat.id
  const original = row.value
  try {
    if (save) {
      const input = {
        ...original, confirmed:true, evidence:evidence.value.trim(),
        ...(result.value==='completed' ? {result:'completed'} : {result:'rejected',keyClosed:true})
      } satisfies ProjectReceiptConfirmation
      const reply = await command('projectReceipt.confirm',input) as {decisionId:string,result:string}
      if (!open.value) return
      if (reply?.decisionId!==original.decisionId || reply.result!==input.result) {
        throw new Error('未能核实登记结果，请重新读取清单。')
      }
    }
    const latest = await command('projectReceipt.list',{conversationId}) as ProjectReceiptView[]
    if (!open.value) return
    if (!Array.isArray(latest) || latest.some(item=>!groups.value.has(item?.conversationId) ||
      !item.decisionId || !item.operationId || !item.attemptId || !item.recipientId || !item.endpointId ||
      !item.inputVersion || !item.releaseRevision || !item.contentHash || !Number.isSafeInteger(item.releasedAt))) {
      throw new Error('未取得完整的回执清单，请重新读取。')
    }
    if (save && latest.some(item=>item.conversationId===original.conversationId && item.decisionId===original.decisionId)) {
      throw new Error('原操作仍待核对，请重新读取清单。')
    }
    rows.value = latest
    selected.value = 0
    reset()
    if (save) emit('resolved')
    if (!latest.length) close()
    if (save || !latest.length) notify(save?'已登记原回执，未外发。':'本项目暂无待核对的回执。')
  } catch (e) {
    confirmed.value = keyClosed.value = false
    error.value = errorText(e)
  } finally { busy.value = false }
}
</script>

<template>
  <button v-if="owner && pending && pending>0" type="button" class="m-btn accent" :disabled="disabled"
    aria-haspopup="dialog" @click="review()"><ReceiptText :size="16"/>核对外部回执 · {{ pending }}</button>
  <Sheet v-if="open" title="核对外部操作回执" :width="520" :busy="busy" @close="close">
    <div class="m-form receipt">
      <p class="m-tip">只登记原回执，不会外发或重发。结果不明时请保留待核对状态。</p>
      <label v-if="rows.length>1" class="m-label">待核对的操作
        <select class="m-input" v-model="selected" :disabled="busy || !!error">
          <option v-for="(item,i) in rows" :key="JSON.stringify([item.conversationId,item.decisionId])" :value="i">
            {{ i+1 }} · {{ groups.get(item.conversationId)?.title }} · {{ item.operationId }}
          </option>
        </select>
      </label>
      <template v-if="row && source">
        <dl class="m-wrap">
          <dt>所属群</dt><dd>{{ source.title }}</dd>
          <dt>操作号</dt><dd>{{ row.operationId }}</dd>
          <dt>决策号</dt><dd>{{ row.decisionId }}</dd>
          <dt>尝试号</dt><dd>{{ row.attemptId }}</dd>
          <dt>接收方</dt><dd>{{ row.recipientId }}</dd>
          <dt>原服务</dt><dd>{{ row.endpointId }}</dd>
          <dt>输入版本</dt><dd>{{ row.inputVersion }}</dd>
          <dt>正文摘要</dt><dd>{{ row.contentHash }}</dd>
          <dt>放行时间</dt><dd>{{ new Date(row.releasedAt).toLocaleString('zh-CN',{hour12:false}) }}</dd>
        </dl>
        <template v-if="!error && !problem">
          <label class="m-label">原服务回单编号或核对依据
            <textarea v-model="evidence" class="m-input" rows="2" maxlength="2000" :disabled="busy" autocomplete="off"/>
            <span class="m-muted">核对依据仅同步摘要，请勿填写密码或密钥。</span>
          </label>
          <div role="radiogroup" aria-label="原回执结果" class="m-row results">
            <label class="m-check"><input type="radio" name="receipt-result" v-model="result" value="completed" :disabled="busy">原服务已完成</label>
            <label class="m-check"><input type="radio" name="receipt-result" v-model="result" value="rejected" :disabled="busy">原服务已拒绝</label>
          </div>
          <label v-if="result==='rejected'" class="m-check">
            <input type="checkbox" v-model="keyClosed" :disabled="busy">我已核实原服务已关闭该操作号，不会再执行。
          </label>
          <label class="m-check">
            <input type="checkbox" v-model="confirmed" :disabled="busy || !result">我已对照原回执核实操作号、接收方、版本或正文摘要及处理结果。
          </label>
        </template>
      </template>
      <p v-if="problem || error" class="m-error" role="alert">{{ problem || error }}</p>
      <p v-else-if="busy" class="m-muted" role="status">正在核对回执…</p>
    </div>
    <template #footer>
      <div class="m-end">
        <button type="button" class="m-btn" :disabled="busy" @click="close">稍后核对</button>
        <button v-if="error || !row || problem" type="button" class="m-primary" :disabled="busy || !!problem" @click="review()">重新读取清单</button>
        <button v-else type="button" class="m-primary" :disabled="!ready" @click="review(true)">登记回执</button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.receipt { gap:13px; }
dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:5px 12px; margin:0; font-size:13px; }
dt { color:var(--muted); }
dd { margin:0; }
.results { flex-wrap:wrap; gap:8px 18px; }
</style>
