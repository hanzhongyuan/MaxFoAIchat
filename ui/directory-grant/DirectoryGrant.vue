<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { FolderCheck, FolderOpen } from 'lucide-vue-next'
import type { Conversation, ProjectView } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { chosenDirectory, currentGrant, deliveryWorkspace, directoryError, displayDirectory } from './index.ts'

const props = defineProps<{ chat:Conversation, project:ProjectView }>()
const { state, command, me, notify } = useDesk()
const desktop = window.maxfoDesktop
const workspace = computed(()=>deliveryWorkspace(state.value,me,props.chat,props.project))
const grant = computed(()=>currentGrant(props.project))
const open = ref(false)
const busy = ref(false)
const error = ref('')
const confirmed = ref(false)
const directory = ref('')
const type = ref<'md'|'txt'>('md')
const op = operationId()
const invalid = computed(()=>directoryError(directory.value))
const target = computed(()=>{
  const current = grant.value
  if (current && !current.available) return current.directory==='.' ? '原工作区根目录' : '原工作区子目录 · '+current.directory
  return displayDirectory(workspace.value ?? '',current?.directory ?? directory.value)
})

// A poll with identical data may keep the dialog open. A changed target always needs a fresh decision.
onBeforeUnmount(()=>{open.value=false})
watch([workspace,()=>state.value.session?.deviceId,()=>props.chat.id,()=>props.chat.revision,()=>props.chat.title],()=>{
  open.value = false
})
watch([open,()=>grant.value?.id],()=>{
  directory.value = ''
  type.value = 'md'
  confirmed.value = false
  error.value = ''
  op.clear()
})
watch([directory,type],()=>{
  confirmed.value = false
  error.value = ''
})
async function choose() {
  if (!workspace.value || busy.value || !desktop) return
  confirmed.value = false
  busy.value = true
  error.value = ''
  try {
    const selected = await desktop.chooseFolder()
    if (selected && open.value && workspace.value && !grant.value) directory.value = chosenDirectory(workspace.value,selected)
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
async function save() {
  if (!workspace.value || busy.value || !open.value) return
  const current = grant.value
  if (!current && (!confirmed.value || invalid.value)) return
  const conversationId = props.chat.id
  const directoryName = directory.value.replaceAll('\\','/') || '.'
  const fileType = type.value
  const input = current ? {conversationId,deliveryGrantId:current.id}
    : {conversationId,workspace:workspace.value,directory:directoryName,type:fileType,operation:'create',confirmed:true}
  busy.value = true
  error.value = ''
  try {
    const result = await command(current?'project.revokeDelivery':'project.preauthorize',{...input,requestId:op.for(input)})
    if (!open.value || !workspace.value) return
    const latest = grant.value
    const status = result && typeof result==='object' && 'status' in result && result.status
    if (current ? status!=='revoked' || !!latest
      : status!=='authorized' || !latest?.available || latest.directory!==directoryName || latest.type!==fileType) {
      throw new Error('尚未核实授权结果，请刷新后查看本群交付设置。')
    }
    open.value = false
    if (props.project.managerReview) notify(current?'已停止自动保存，已交付的成果和已有文件保留':'AI 管理员验收通过后将自动保存到工作区')
    else notify(current?'已撤销本群授权，恢复逐次确认':'本群验收通过后将自动新建正式文件')
  } catch (e) {
    confirmed.value = false
    error.value = errorText(e)
  } finally { busy.value = false }
}
</script>

<template>
  <button v-if="workspace" class="m-text" type="button" aria-label="本群交付" aria-haspopup="dialog" :disabled="busy" @click="open=true">
    <FolderCheck :size="15"/>本群交付<span v-if="grant" class="m-tag" :class="{inactive:!grant.available}">{{ grant.available?'自动新建 .'+grant.type:'授权待核对' }}</span>
  </button>
  <Sheet v-if="open && workspace" title="本群交付" :width="496" :busy="busy" @close="open=false">
    <div class="m-form">
      <div class="m-wrap"><strong>{{ chat.title }}</strong>
        <p v-if="grant && !grant.available" role="alert" class="m-tip">原授权目录不可用，已暂停{{ project.managerReview?'自动保存':'自动交付' }}。请核对本机目录，或撤销授权。</p>
        <p v-else-if="project.managerReview" class="m-muted">{{ grant?'已授权本群自动保存。撤销后仍由 AI 管理员验收并交付，已有文件保留。':'AI 管理员验收通过后，成果直接在任务里交付。可选授权本群自动保存到工作区。' }}</p>
        <p v-else class="m-muted">{{ grant?'已授权本机自动新建。撤销后恢复逐次确认，已交付文件保留。':'默认逐次确认。可为本群预先授权，验收通过后自动新建正式文件。' }}</p>
      </div>
      <template v-if="!grant">
        <div class="m-label">
          <label for="delivery-directory">工作区子目录（可选）</label>
          <div class="m-row">
            <input id="delivery-directory" data-focus v-model="directory" class="m-input" maxlength="1024" :disabled="busy"
              autocomplete="off" spellcheck="false" placeholder="留空用根目录">
            <button v-if="desktop" class="m-btn" type="button" :disabled="busy" @click="choose"><FolderOpen :size="16"/>选择目录</button>
          </div>
        </div>
        <label class="m-label">文件类型
          <select class="m-input" v-model="type" :disabled="busy">
            <option value="md">Markdown（.md）</option>
            <option value="txt">纯文本（.txt）</option>
          </select>
        </label>
      </template>
      <p v-if="invalid" class="m-tip" role="alert">{{ invalid }}</p>
      <div v-else class="destination">
        <strong>{{ grant && !grant.available?'原授权范围 · ':'' }}仅在本机新建 .{{ grant?.type ?? type }} 文件</strong>
        <p class="m-wrap">{{ target }}</p>
        <p>仅限本群，不覆盖、不外发、不备份。<span>可随时撤销。</span></p>
      </div>
      <label v-if="!grant" class="m-check">
        <input type="checkbox" v-model="confirmed" :disabled="busy || !!invalid">
        我已核对目录和文件类型，允许本群验收后{{ project.managerReview?'自动保存到工作区':'自动交付' }}
      </label>
      <p v-if="error" role="alert" class="m-error">{{ error }}</p>
    </div>
    <template #footer>
      <div class="m-end">
        <button type="button" class="m-btn" :disabled="busy" @click="open=false">取消</button>
        <button v-if="grant" type="button" class="m-danger" :disabled="busy" @click="save">撤销授权</button>
        <button v-else type="button" class="m-primary" :disabled="busy || !!invalid || !confirmed" @click="save">确认授权</button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.m-form { gap:14px; }
.destination { background:var(--soft); border-radius:10px; padding:12px; font-size:13px; }
.destination p,.m-muted { margin-top:5px; }
.destination p:last-child { color:#506466; }
.destination span { white-space:nowrap; }
.inactive { color:#736033; background:#fff7df; }
</style>
