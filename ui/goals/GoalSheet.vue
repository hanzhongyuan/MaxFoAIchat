<script setup lang="ts">
import { computed, ref } from 'vue'
import Sheet from '../components/Sheet.vue'
import { dateLabel, timeOfDay } from '../view.ts'
import { affectedWork, useDecision, type DecisionProps } from './index.ts'

const props=defineProps<DecisionProps>()
const emit=defineEmits<{close:[]}>()
const { name, others, messages, submit, error, busy }=useDecision(props)
const titles={list:'目标变更',editors:'目标编辑权限',propose:'登记目标变更',decide:'群主裁定目标'}
const labels={suggested:'建议',pending:'待核对',conflict:'有分歧',resolved:'已裁定'}
const mode=ref<keyof typeof titles>('list')
const pending=computed(()=>props.project.goals?.filter(g=>g.status!=='resolved') ?? [])
const history=computed(()=>props.project.goals?.filter(g=>g.decision).reverse() ?? [])
const tasks=computed(()=>props.project.tasks.filter(t=>t.status!=='cancelled' && t.status!=='delivered'))
const editor=ref('')
const allowed=computed(()=>props.project.editors?.includes(editor.value))
const goal=ref('')
const base=ref(props.project.goalVersion)
const source=ref('')
const available=computed(()=>messages.value.filter(m=>!props.project.goals?.some(g=>g.id===m.id)))
const quote=computed(()=>available.value.find(m=>m.id===source.value))
const limited=ref(false)
const affected=ref<string[]>([])
const validProposal=computed(()=>!!props.project.goalVersion && !!base.value && Number.isSafeInteger(base.value)
  && base.value>=1 && base.value<=props.project.goalVersion && (source.value ? !!quote.value : !!goal.value.trim())
  && (!limited.value || affected.value.length && affected.value.every(id=>tasks.value.some(t=>t.id===id))))

const choice=ref('')
const keep=ref<string[]>([])
const outcome=computed(()=>choice.value==='current'?props.project.goal:
  choice.value==='write'?goal.value.trim():pending.value.find(g=>g.id===choice.value)?.goal)
const changing=computed(()=>!!outcome.value && outcome.value!==props.project.goal)
const work=computed(()=>affectedWork(props.project.tasks,pending.value))
const removed=computed(()=>changing.value ? work.value.filter(t=>!keep.value.includes(t.id)) : [])
const broken=computed(()=>work.value.find(t=>keep.value.includes(t.id) && t.dependsOn.some(id=>removed.value.some(r=>r.id===id))))
// Polling may add another request or change the scope while the owner considers a ruling.
const snapshot=computed(()=>JSON.stringify([props.project.goalVersion,pending.value,
  work.value.map(t=>[t.id,t.title,t.dependsOn,t.status==='delivered'])]))
const seen=ref('')
const validDecision=computed(()=>!!outcome.value && !!pending.value.length && seen.value===snapshot.value && !broken.value)
function open(next:typeof mode.value) {
  error.value=''
  mode.value=next
  editor.value=source.value=goal.value=choice.value=''
  base.value=props.project.goalVersion
  limited.value=false
  affected.value=[]
  if (next==='decide') {
    seen.value=snapshot.value
    keep.value=work.value.map(t=>t.id)
  }
}
async function save() {
  let ok=false
  if (mode.value==='editors' && others.value.includes(editor.value)) {
    ok=await submit('grantGoalEditor',{editorId:editor.value,allowed:!allowed.value},allowed.value?'已撤销目标编辑权限':'已授予目标编辑权限')
  } else if (mode.value==='propose' && validProposal.value) {
    ok=await submit('proposeGoal',{baseVersion:base.value,...(source.value?{messageId:source.value}:{goal:goal.value.trim()}),
      ...(limited.value && {affected:affected.value})},'已登记变更，目标尚未改变')
  } else if (mode.value==='decide' && validDecision.value) {
    ok=await submit('decideGoal',{ids:pending.value.map(g=>g.id),expectedVersion:props.project.goalVersion,
      goal:outcome.value,...(changing.value && {keep:keep.value})},'已记录群主裁定')
  }
  if (ok) open('list')
}
</script>
<template>
  <Sheet :title="titles[mode]" :width="540" :busy="busy" @close="emit('close')">
    <div class="m-form">
      <section class="current">
        <p class="m-muted">{{ chat.kind==='task'?'小群':'项目' }}目标 · 第 {{ project.goalVersion }} 版</p>
        <p class="m-wrap">{{ project.goal }}</p>
      </section>
      <template v-if="mode==='list' || mode==='decide'">
        <p v-if="pending.some(g=>g.status!=='suggested')" class="m-tip">目标待裁定。受影响的工作暂缓，候选稿仍可预览。</p>
        <section v-for="g in pending" :key="g.id" class="proposal">
          <div class="m-row"><strong class="m-grow m-wrap">{{ name(g.authorId) }}</strong>
            <span class="m-muted">依据第 {{ g.baseVersion }} 版</span><span class="m-tag">{{ labels[g.status] }}</span>
          </div>
          <p class="m-wrap">{{ g.goal }}</p>
          <p class="m-muted m-wrap">{{ g.affected ? '涉及 '+g.affected.map(id=>project.tasks.find(t=>t.id===id)?.title || '原任务').join('、')+' 及后续依赖' : '涉及本群全部任务' }}</p>
        </section>
      </template>
      <template v-if="mode==='list'">
        <p v-if="!pending.length" class="m-muted">暂无待核对的要求。</p>
        <div class="m-end" v-if="writable">
          <button class="m-text" @click="open('editors')">编辑权限</button>
          <button class="m-btn" @click="open('propose')">登记变更</button>
          <button v-if="pending.length" class="m-primary" @click="open('decide')">裁定目标</button>
        </div>
        <details v-if="history.length">
          <summary>裁定记录</summary>
          <section class="proposal" v-for="g in history" :key="g.id">
            <p class="m-muted m-wrap">第 {{ g.baseVersion }} 版 · {{ name(g.authorId) }} 提出「{{ g.goal }}」</p>
            <p class="m-wrap" v-if="g.decision">第 {{ g.decision.version }} 版 · {{ name(g.decision.ownerId) }} 裁定「{{ g.decision.goal }}」</p>
          </section>
        </details>
      </template>
      <template v-else-if="mode==='editors'">
        <p class="m-muted">获准的真人成员可在本群提出目标变更。遇到分歧，由群主裁定。</p>
        <p v-if="!others.length" class="m-tip">本群暂无其他真人成员。</p>
        <label v-else class="m-label">群成员
          <select class="m-input" v-model="editor" :disabled="busy">
            <option value="">请选择</option>
            <option v-for="id in others" :key="id" :value="id">{{ name(id) }} · {{ project.editors?.includes(id)?'已授权':'未授权' }}</option>
          </select>
        </label>
      </template>
      <template v-else-if="mode==='propose'">
        <label class="m-label">要求来源
          <select class="m-input" v-model="source" :disabled="busy">
            <option value="">群主本人填写</option>
            <option v-for="m in available" :key="m.id" :value="m.id">{{ m.senderName }} · {{ dateLabel(m.createdAt) }} {{ timeOfDay(m.createdAt) }} · {{ m.text.slice(0,45) }}</option>
          </select>
        </label>
        <p class="m-muted">可引用本群真人成员的文字消息。找不到原话时，请先在聊天窗口加载更早消息。</p>
        <template v-if="source">
          <p class="m-wrap current" v-if="quote">{{ quote.text }}</p>
          <p v-if="!quote" class="m-error">原消息已不可用，请重新选择。</p>
          <p class="m-tip" v-else-if="!project.editors?.includes(quote.senderId)">该成员未获编辑权限，仅登记为建议。原任务继续进行。</p>
        </template>
        <label v-else class="m-label">拟议目标<textarea v-model="goal" maxlength="16000" rows="3" class="m-input" :disabled="busy"/></label>
        <label class="m-label">依据的目标版本
          <input class="m-input" type="number" min="1" :max="project.goalVersion" v-model.number="base" :disabled="busy">
        </label>
        <label class="m-check" v-if="tasks.length"><input type="checkbox" v-model="limited" :disabled="busy">仅影响指定任务及其后续依赖</label>
        <div v-if="limited" class="choices">
          <label v-for="t in tasks" :key="t.id" class="m-check"><input type="checkbox" v-model="affected" :value="t.id" :disabled="busy"><span class="m-wrap">{{ t.title }}</span></label>
        </div>
        <p v-else-if="tasks.length" class="m-muted">默认影响本群全部任务。</p>
      </template>
      <template v-else>
        <p v-if="seen!==snapshot" role="alert" class="m-error">目标、要求或任务已更新。请返回列表重新核对。</p>
        <div class="choices">
          <strong>一并裁定以上 {{ pending.length }} 项要求</strong>
          <label class="m-check"><input type="radio" v-model="choice" value="current" :disabled="busy">保留当前目标</label>
          <label v-for="g in pending.filter(g=>g.goal!==project.goal)" :key="g.id" class="m-check">
            <input type="radio" v-model="choice" :value="g.id" :disabled="busy"><span class="m-wrap">采用 {{ name(g.authorId) }} 的要求「{{ g.goal }}」</span>
          </label>
          <label class="m-check"><input type="radio" v-model="choice" value="write" :disabled="busy">另写最终目标</label>
          <textarea v-if="choice==='write'" aria-label="最终目标" v-model="goal" maxlength="16000" rows="3" class="m-input" :disabled="busy"/>
        </div>
        <div v-if="changing && work.length" class="choices">
          <strong>保留仍适用的工作</strong>
          <p class="m-tip">未勾选的任务将被取消。已交付的成果会保留。</p>
          <label class="m-check" v-for="t in work" :key="t.id">
            <input type="checkbox" v-model="keep" :value="t.id" :disabled="busy || t.status==='delivered'"><span class="m-wrap">{{ t.title }}</span>
          </label>
          <p class="m-error" v-if="broken">保留「{{ broken.title }}」还需保留其前置任务。</p>
        </div>
      </template>
      <p v-if="!writable && mode!=='list'" class="m-tip">当前只可查看，请核对项目状态及调度权限。</p>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
    </div>
    <template #footer v-if="mode!=='list'">
      <div class="m-end">
        <button class="m-btn" :disabled="busy" @click="open('list')">返回列表</button>
        <button v-if="mode==='editors'" class="m-primary" :disabled="busy || !writable || !others.includes(editor)" @click="save">{{ allowed?'撤销授权':'确认授权' }}</button>
        <button v-if="mode==='propose'" class="m-primary" :disabled="busy || !writable || !validProposal" @click="save">确认登记</button>
        <button v-if="mode==='decide'" :class="removed.length?'m-danger':'m-primary'" :disabled="busy || !writable || !validDecision" @click="save">
          {{ removed.length?'裁定并取消 '+removed.length+' 项任务':'确认裁定' }}
        </button>
      </div>
    </template>
  </Sheet>
</template>
<style scoped>
.current { background:var(--soft); padding:12px; border-radius:9px; }
.proposal,.choices { display:grid; gap:7px; min-width:0; }
.proposal { border-bottom:1px solid var(--line); padding-bottom:11px; }
details .proposal { padding-top:12px; }
summary { color:var(--accent-hover); cursor:pointer; }
</style>
