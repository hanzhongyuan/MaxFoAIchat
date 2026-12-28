<script setup lang="ts">
import { computed, ref } from 'vue'
import type { TaskView } from '../../src/shared/api.ts'
import Sheet from '../components/Sheet.vue'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'

const props = defineProps<{ conversationId:string, task:TaskView, writable:boolean, managed?:boolean }>()
const emit = defineEmits<{ abandoned:[version:string] }>()
const { command } = useDesk()
const op = operationId()
const current = computed(() => {
  const { id, status, pendingCreate, version } = props.task
  if (!props.writable || status!=='accepted' && !(props.managed && status==='delivered' && !props.task.path) ||
    !pendingCreate || !version) return
  return { conversationId:props.conversationId, taskId:id, version,
    operationId:pendingCreate.operationId, path:pendingCreate.path }
})
const original = ref<typeof current.value>()
const stale = computed(() => !current.value || JSON.stringify(current.value)!==JSON.stringify(original.value))
const evidence = ref('')
const confirmed = ref(false)
const busy = ref(false)
const error = ref('')
const ready = computed(() => !stale.value && !busy.value && confirmed.value &&
  !!evidence.value.trim() && evidence.value.length<=1000)

function close() {
  original.value = undefined
  evidence.value = ''
  confirmed.value = false
  error.value = ''
  op.clear()
}
async function abandon() {
  if (!ready.value || !original.value) return
  const { conversationId, taskId, version, operationId } = original.value
  const input = { conversationId, taskId, version, operationId, evidence:evidence.value.trim(), confirmed:true }
  busy.value = true
  error.value = ''
  try {
    const result = await command('project.abandonCreate',{ ...input, requestId:op.for(input) })
    if (!result || typeof result!=='object' || !('status' in result) || result.status!=='abandoned') {
      throw new Error('未收到放弃记录，请重新核对原交付。')
    }
    close()
    emit('abandoned',version)
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
</script>

<template>
  <div v-if="current" class="m-row target">
    <span class="m-muted m-grow m-wrap">待核对文件 · {{ current.path }}</span>
    <button class="m-text danger" @click="original=current">{{ managed?'放弃本次写入':'放弃原交付' }}</button>
  </div>
  <Sheet v-if="original" :title="managed?'放弃本次写入':'放弃原交付'" :width="520" :busy="busy" @close="close">
    <div class="m-form">
      <div class="m-wrap">
        <strong>{{ original.path }} · {{ original.version }}</strong>
        <p class="m-muted">原操作号 · {{ original.operationId }}</p>
      </div>
      <p v-if="stale" role="alert" class="m-error">原操作或权限已变化，请返回详情重新核对。</p>
      <template v-else>
        <p v-if="managed" class="m-tip">写入结果未知。请先核对工作区和原操作。放弃后原请求不能再用，已交付的任务成果保留。</p>
        <p v-else class="m-tip">写入结果未知。请先核对目标目录和原操作。放弃后，原请求不能再用，也不会记为已交付。若仍需交付，请发起新请求。</p>
        <label class="m-label">核对依据
          <textarea class="m-input" rows="3" v-model="evidence" required maxlength="1000" data-focus
            placeholder="说明核对了什么，以及放弃的原因" :disabled="busy"></textarea>
        </label>
        <label class="m-check">
          <input type="checkbox" v-model="confirmed" :disabled="busy">我已核对原操作，确认放弃此次{{ managed?'写入':'交付' }}
        </label>
        <p v-if="error" role="alert" class="m-error">{{ error }}</p>
      </template>
    </div>
    <template #footer>
      <div class="m-end">
        <button class="m-btn" :disabled="busy" @click="close">取消</button>
        <button class="m-danger" :disabled="!ready" @click="abandon">{{ managed?'确认放弃本次写入':'确认放弃原交付' }}</button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.target { flex-wrap:wrap; }
.target span { flex-basis:145px; }
</style>
