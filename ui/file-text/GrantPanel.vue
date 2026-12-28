<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import type { Conversation, Message } from '../../src/shared/api.ts'
import type { FileTextCopy, FileTextOptions } from '../../src/shared/file-text.ts'
import { useDesk } from '../desk.ts'
import { asCopy, eligibleReplies, type Run } from './index.ts'

const props = defineProps<{
  chat: Conversation, history: Message[], options: FileTextOptions, busy: boolean,
  run: Run, name: (id: string) => string
}>()
const { me } = useDesk()
const roles = { delegate: '委托提交', submit: '提交候选', read: '只读' }
const grantId = ref('')
const grant = computed(() => props.options.grants.find(g => g.grantId === grantId.value))
const target = ref('')
const writers = computed(() => props.options.applications.filter(a => a.right === 'write'))
const writer = computed(() => writers.value.find(a => a.applicationId === target.value))
const replies = computed(() => eligibleReplies(props.history, props.chat, me))
const reply = computed(() => replies.value.find(r => r.id === target.value))
const copy = shallowRef<FileTextCopy>()
const confirmed = ref(false)
const revoking = ref(false)
watch([grantId, revoking], () => {
  target.value = ''
  confirmed.value = false
  copy.value = undefined
})
watch(grantId, () => { revoking.value = false })
watch([target, () => reply.value?.text], () => { confirmed.value = false })

function proceed() {
  const chosen = grant.value
  if (!chosen) return
  const { grantId, version, mine, role } = chosen
  if (revoking.value && props.chat.ownerId === me) return props.run('revoke', { grantId, confirmed: true })
  if (!mine) return
  if (role === 'read' && version) {
    return props.run('read', { grantId, version }, result => { copy.value = asCopy(result, version) })
  }
  if (!confirmed.value) return
  if (role === 'delegate' && writer.value) {
    return props.run('delegate', { grantId, applicationId: writer.value.applicationId, confirmed: true })
  }
  if (role === 'submit' && reply.value) {
    return props.run('submit', { grantId, replyId: reply.value.id, confirmed: true })
  }
}
</script>

<template>
  <div class="m-form">
    <label class="m-label">已有授权
      <select class="m-input" v-model="grantId" :disabled="busy">
        <option value="">请选择授权</option>
        <option v-for="g in options.grants" :key="g.grantId" :value="g.grantId">
          {{ roles[g.role] }} · {{ g.mine ? '本机' : name(g.accountId) }} · {{ g.fileCode.slice(0, 10) }}
          {{ g.version ? ' · 版本 ' + g.version.slice(0, 10) : '' }} · {{ g.deviceId.slice(0, 10) }}
        </option>
      </select>
    </label>
    <template v-if="grant">
      <div class="m-muted">
        <p>{{ roles[grant.role] }} · 文件编号 {{ grant.fileCode }}</p>
        <p>{{ name(grant.accountId) }} · 设备 {{ grant.deviceId }}</p>
        <p v-if="grant.version">只读版本 {{ grant.version }}</p>
        <p>有效至 {{ new Date(grant.expiresAt).toLocaleString('zh-CN') }}</p>
      </div>
      <template v-if="revoking">
        <p class="m-tip">将撤销该授权及其下级委托。其他独立授权保留，已读内容无法收回。</p>
        <div class="m-end">
          <button class="m-btn" :disabled="busy" @click="revoking = false">取消</button>
          <button class="m-danger" :disabled="busy" @click="proceed">确认撤销</button>
        </div>
      </template>
      <template v-else>
        <template v-if="grant.mine && grant.role === 'delegate'">
          <label v-if="writers.length" class="m-label">已登记的提交设备
            <select class="m-input" v-model="target" :disabled="busy">
              <option value="">请选择提交设备</option>
              <option v-for="w in writers" :key="w.applicationId" :value="w.applicationId">{{ name(w.accountId) }} · {{ w.deviceId }}</option>
            </select>
          </label>
          <p v-else class="m-muted">请让提交人在本群登记提交设备，再刷新清单。</p>
          <label v-if="writer" class="m-check"><input type="checkbox" v-model="confirmed" :disabled="busy">
            允许 {{ name(writer.accountId) }} 的设备 {{ writer.deviceId }} 提交候选，不授予读取或覆盖原稿的权限。
          </label>
        </template>
        <template v-if="grant.mine && grant.role === 'submit'">
          <label v-if="replies.length" class="m-label">本人已发送的文字回复
            <select class="m-input" v-model="target" :disabled="busy">
              <option value="">请选择群内回复</option>
              <option v-for="r in replies" :key="r.id" :value="r.id">{{ r.seq }} · {{ r.text.slice(0, 48) }}</option>
            </select>
          </label>
          <p v-else class="m-muted">请在本群引用群主本人的普通文字消息，回复候选全文。较早的消息需先在聊天里加载。</p>
          <template v-if="reply">
            <pre tabindex="0" class="m-wrap">{{ reply.text }}</pre>
            <label class="m-check"><input type="checkbox" v-model="confirmed" :disabled="busy">
              确认由本机签名提交这条回复，交给群主验收。原稿不会自动更改。
            </label>
          </template>
        </template>
        <pre v-if="copy" class="m-wrap" tabindex="0">{{ copy.text || '（空文件）' }}</pre>
        <div class="m-end">
          <button v-if="chat.ownerId === me" class="m-text danger" :disabled="busy" @click="revoking = true">撤销授权</button>
          <button v-if="copy" class="m-btn" :disabled="busy" @click="copy = undefined">收起正文</button>
          <button v-else-if="grant.mine && grant.role === 'read' && grant.version" class="m-primary" :disabled="busy" @click="proceed">查看此版</button>
          <button v-else-if="grant.mine && target" class="m-primary" :disabled="busy || !confirmed" @click="proceed">
            {{ grant.role === 'delegate' ? '确认委托' : '提交候选' }}
          </button>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
pre { max-height:32dvh; overflow:auto; margin:0; padding:10px; border-radius:8px; background:var(--soft); font-size:13px }
</style>
