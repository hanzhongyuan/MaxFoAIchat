<script setup lang="ts">
import { computed, ref } from 'vue'
import { Plus, Trash2 } from 'lucide-vue-next'
import type { Conversation } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import Sheet from './Sheet.vue'

const props = defineProps<{ chat:Conversation, onHold?:boolean }>()
const emit = defineEmits<{close:[],info:[]}>()
const { state, me, notify, command } = useDesk()
const members = computed(()=>state.value.agents.filter(a=>!a.manager && a.ownerId===me && props.chat.agentIds.includes(a.id)))
const op=operationId()
const busy=ref(false)
const error=ref('')
function emptyScope() {
  return {object:'',version:'',period:'',operation:'',output:'',kind:'named',range:'',first:'',last:'',role:'',independentResult:''}
}
type Scope = ReturnType<typeof emptyScope>
function scopeProblem(s:Scope) {
  if(s.kind==='rows' && (s.first || s.last) &&
    (![s.first,s.last].every(n=>/^\d+$/.test(n) && Number.isSafeInteger(Number(n)) && Number(n)>0) ||
      Number(s.first)>Number(s.last))) return '请填写正整数行号，起始行不能大于结束行。'
  if((s.role.trim() || s.independentResult.trim()) && (!s.object.trim() || !s.version.trim()))
    return '请为这项职责或独立成果补充处理对象和版本。'
  if(s.role.trim() && !s.output.trim())return '请说明这项职责对应的预期成果。'
  return ''
}
function comparisonFor(s:Scope) {
  const fields = ['object','version','period','operation','output'] as const
  const known = Object.fromEntries(fields.filter(key=>s[key].trim()).map(key=>[key,s[key].trim()]))
  const range = s.kind==='rows' ? s.first && {first:Number(s.first),last:Number(s.last)} : s.range.trim()
  const role = s.role.trim(), independentResult = s.independentResult.trim()
  if (!Object.keys(known).length && !range && !role && !independentResult) return
  return { ...known, ...(range && {range}),
    ...((role || independentResult) && {division:{...(role && {role}),...(independentResult && {independentResult})}}) }
}
function summary(s:Scope) {
  if (scopeProblem(s)) return '待补充'
  const range = s.kind==='rows' ? s.first && '第 '+s.first+'–'+s.last+' 行' : s.range.trim()
  return [s.object.trim(),range,s.role.trim()].filter(Boolean).join(' · ') || (comparisonFor(s) ? '已填写' : '')
}
function row() {
  return {id:crypto.randomUUID() as string,title:'',assigneeId:members.value[0]?.id || '',dependsOn:[] as string[],due:'',scope:emptyScope()}
}
const steps=ref([row()])
const ready=computed(()=>!props.onHold && steps.value.every(step=>step.title.trim() &&
  !scopeProblem(step.scope) && (!step.due || new Date(step.due).getTime()>0) && members.value.some(a=>a.id===step.assigneeId)))
function remove(i:number) {
  const [discard]=steps.value.splice(i,1)
  for(const row of steps.value) row.dependsOn=row.dependsOn.filter(d=>d!==discard.id)
}
async function publish() {
  if (!ready.value || busy.value) return
  busy.value=true
  error.value=''
  try {
    const input={conversationId:props.chat.id,steps:steps.value.map(({due,scope,...s})=>{
      const comparison=comparisonFor(scope)
      return {...s,title:s.title.trim(),...(due && {dueAt:new Date(due).getTime()}),...(comparison && {comparison})}
    })}
    await command('project.plan',{...input,requestId:op.for(input)})
    notify('计划已提交，请在群内查看分工和执行进度')
    emit('close')
  } catch(e) {error.value=errorText(e)}
  finally {busy.value=false}
}
</script>
<template>
  <Sheet title="发布分工计划" :width="580" :busy="busy" @close="emit('close')">
    <form id="plan-form" class="m-form" @submit.prevent="publish">
      <template v-if="members.length">
        <p class="m-muted">向本群的智能体分配工作。发布后，获得授权且前置条件齐全的工作将开始执行。</p>
        <fieldset v-for="(step,i) in steps" :key="step.id" :disabled="busy">
          <div class="m-row">
            <strong class="m-grow">任务 {{ i+1 }}</strong>
            <button type="button" class="m-icon" :aria-label="'删除任务 '+(i+1)" v-if="steps.length>1" @click="remove(i)"><Trash2 :size="16"/></button>
          </div>
          <textarea :data-focus="i===0 || undefined" :aria-label="'任务 '+(i+1)+' 的工作要求'" v-model="step.title" required maxlength="16000" rows="2" class="m-input" placeholder="工作要求和验收方式"></textarea>
          <label class="m-row">执行者
            <select v-model="step.assigneeId" class="m-input m-grow" required>
              <option v-for="a in members" :key="a.id" :value="a.id">{{ a.name }} · {{ a.role }}</option>
            </select>
          </label>
          <label class="m-label">交期（可选，按本机时间）
            <input type="datetime-local" class="m-input" :aria-label="'任务 '+(i+1)+' 的交期'" v-model="step.due">
          </label>
          <p v-if="step.due && !(new Date(step.due).getTime()>0)" class="m-error">请填写有效交期。</p>
          <details class="scope">
            <summary>细化分工（可选）<span v-if="summary(step.scope)" class="m-tag m-clip">{{ summary(step.scope) }}</span></summary>
            <div class="scope-fields">
              <p class="m-muted">分工会提供给本项执行者。填写对象和版本后，系统可按范围、职责或独立成果核对分工。</p>
              <div class="pair">
                <label class="m-label">处理对象<input v-model="step.scope.object" class="m-input" maxlength="1024" placeholder="如销售明细表"></label>
                <label class="m-label">对象版本<input v-model="step.scope.version" class="m-input" maxlength="1024" placeholder="如第 3 版"></label>
              </div>
              <div class="pair">
                <label class="m-label">所属期间<input v-model="step.scope.period" class="m-input" maxlength="1024" placeholder="如 2026 年 12 月"></label>
                <label class="m-label">操作类别<input v-model="step.scope.operation" class="m-input" maxlength="1024" placeholder="如核对金额"></label>
              </div>
              <div class="pair">
                <label class="m-label">范围类型<select v-model="step.scope.kind" class="m-input">
                  <option value="named">名称或编号</option><option value="rows">表格行段</option>
                </select></label>
                <label v-if="step.scope.kind==='named'" class="m-label">负责范围<input v-model="step.scope.range" class="m-input" maxlength="1024" placeholder="如门店 A、第三章"></label>
                <div v-else class="row-span">
                  <label class="m-label">起始行<input v-model.trim="step.scope.first" class="m-input" inputmode="numeric" maxlength="16" placeholder="1"></label>
                  <label class="m-label">结束行<input v-model.trim="step.scope.last" class="m-input" inputmode="numeric" maxlength="16" placeholder="100"></label>
                </div>
              </div>
              <div class="pair">
                <label class="m-label">分工职责<input v-model="step.scope.role" class="m-input" maxlength="192" placeholder="如校对"></label>
                <label class="m-label">预期成果<input v-model="step.scope.output" class="m-input" maxlength="1024" placeholder="如差异清单"></label>
              </div>
              <label class="m-label">独立成果<input v-model="step.scope.independentResult" class="m-input" maxlength="1024" placeholder="要求独立复核时，填写本项须单独提交的结果"></label>
              <div class="m-end"><button type="button" class="m-text" @click="step.scope=emptyScope()">清空分工信息</button></div>
            </div>
          </details>
          <p v-if="scopeProblem(step.scope)" class="m-error" role="alert">{{ scopeProblem(step.scope) }}</p>
          <div v-if="i" class="dependencies">
            <p class="m-muted">需等待的前置任务（可选）</p>
            <label class="m-check" v-for="(other,n) in steps.slice(0,i)" :key="other.id">
              <input type="checkbox" v-model="step.dependsOn" :value="other.id">
              <span class="m-clip">{{ n+1 }} · {{ other.title || '未命名任务' }}</span>
            </label>
          </div>
        </fieldset>
        <button type="button" class="m-text" :disabled="busy || steps.length>=200" @click="steps.push(row())"><Plus :size="16"/>添加任务</button>
      </template>
      <template v-else>
        <p>请先在群成员中添加一个自己的智能体。管理员负责派工，不替代执行者。</p>
        <button type="button" class="m-btn" @click="emit('info')">查看群成员</button>
      </template>
      <p v-if="error" role="alert" class="m-error">{{ error }}</p>
    </form>
    <template #footer v-if="members.length">
      <p class="m-tip" v-if="onHold">目标待裁定，暂缓发布计划。</p>
      <div class="m-end"><button class="m-btn" :disabled="busy" @click="emit('close')">取消</button>
        <button form="plan-form" type="submit" class="m-primary" :disabled="!ready||busy">发布计划</button></div>
    </template>
  </Sheet>
</template>
<style scoped>
fieldset { margin:0; display:grid; gap:10px; padding:13px; border:1px solid var(--line); border-radius:10px; min-width:0; }
.dependencies { display:grid; gap:7px; }
.scope { min-width:0; font-size:13px; }
.scope summary { cursor:pointer; color:var(--accent-hover); padding:4px 0; font-weight:500; }
.scope .m-tag { display:inline-block; max-width:min(55%,300px); vertical-align:middle; }
.scope-fields { display:grid; gap:10px; padding:12px; margin-top:6px; border-radius:8px; background:var(--soft); }
.pair, .row-span { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
@media(max-width:460px) { .pair { grid-template-columns:minmax(0,1fr); } }
</style>
