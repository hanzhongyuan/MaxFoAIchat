<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { LoaderCircle, MessageCircle, Search, UserCheck, UserPlus, UserRoundSearch } from 'lucide-vue-next'
import type { FriendSearchResult } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import Face from './Face.vue'
import Sheet from './Sheet.vue'

const props = defineProps<{ username?:string }>()
const emit = defineEmits<{ close:[] }>()
const { command, notify, state, me, created, createChat } = useDesk()
const query = ref(props.username ?? '')
const username = computed(() => query.value.trim().normalize('NFC'))
const result = ref<FriendSearchResult>()
const error = ref('')
const searching = ref(false)
const busy = ref(false)
const op = operationId()
let generation = 0

// The lookup is local to this dialog. Editing (even A → B → A) invalidates any slow reply.
function reset() {
  generation++
  result.value = undefined
  searching.value = false
  error.value = ''
}
watch(query, reset, {flush:'sync'})
watch(() => state.value.online, online => { if (!online) reset() })
onBeforeUnmount(reset)
const card = computed(() => {
  const hit = result.value
  if (!hit || hit.status === 'notFound' || hit.username !== username.value) return
  if (hit.accountId === me) return { ...hit, status:'self' as const }
  if (state.value.friends.some(f => f.accountId === hit.accountId)) return { ...hit, status:'friend' as const }
  return hit
})
const descriptions = {
  self: '这是你自己的账号',
  friend: '已是好友',
  incoming: '对方已向你发送好友申请',
  outgoing: '已发送申请，等待对方同意',
  available: '对方同意后即可私聊'
}
async function search() {
  if (!state.value.online || !username.value || searching.value || busy.value) return
  reset()
  const current = generation
  const name = username.value
  if (Array.from(name).length > 64 || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M}._-]*$/u.test(name)) {
    error.value = '请输入完整的用户名，最多 64 个字符。'
    return
  }
  searching.value = true
  try {
    const match = await command('friend.search', { username:name }) as FriendSearchResult
    if (current !== generation) return
    if (!match || (match.status !== 'notFound' && match.username !== name)) throw new Error('搜索结果已变化，请重新搜索')
    result.value = match
  } catch (e) {
    if (current === generation) error.value = errorText(e)
  } finally {
    if (current === generation) searching.value = false
  }
}
onMounted(() => { if (props.username) void search() })

async function act() {
  const person = card.value
  if (!person || busy.value || searching.value || !state.value.online) return
  const {accountId, status, requestId} = person
  busy.value = true
  error.value = ''
  try {
    if (status === 'friend') {
      const input = {kind:'direct', memberIds:[accountId], requestId:op.for(['direct',accountId])}
      if (createChat) {
        if (!createChat(input)) {
          error.value = '正在打开此会话，请稍候。'
          return
        }
      } else {
        await command('create', input)
        created()
      }
    } else if (status === 'incoming' && requestId) {
      await command('friend.respond', {requestId,accept:true})
      notify('已添加 ' + person.username + ' 为好友')
    } else if (status === 'available') {
      const updated = await command('friend.request', { accountId }) as FriendSearchResult
      if (updated.status === 'notFound' || updated.accountId !== accountId) throw new Error('账号状态已变化，请重新搜索')
      if (updated.status !== 'outgoing') { result.value = updated; return }
      notify('好友申请已发送')
    } else return
    emit('close')
  } catch (e) { error.value = errorText(e) }
  finally { busy.value = false }
}
</script>
<template>
  <Sheet title="添加好友" :busy="busy" @close="emit('close')">
    <div class="m-form">
      <form class="m-row" role="search" @submit.prevent="search">
        <input v-model="query" class="m-input m-grow" data-focus type="search" placeholder="输入完整账号"
          aria-label="对方的用户名" autocomplete="off" autocapitalize="off" spellcheck="false" :disabled="busy">
        <button type="submit" :class="card ? 'm-btn' : 'm-primary'" :disabled="!username || searching || busy || !state.online">
          <LoaderCircle v-if="searching" class="m-spinner" :size="16"/><Search v-else :size="16"/>
          {{ searching ? '搜索中' : '搜索' }}
        </button>
      </form>
      <p v-if="!state.online" class="m-muted" role="status">当前离线，连接恢复后可重新搜索。</p>
      <div v-else aria-live="polite">
        <div v-if="card" class="person m-row">
          <Face :name="card.username" :seed="card.accountId" :size="44"/>
          <div class="m-grow m-wrap"><strong>{{ card.username }}</strong><p class="m-muted">{{ descriptions[card.status] }}</p></div>
          <button v-if="['available','friend','incoming'].includes(card.status)" class="m-primary" type="button"
            :disabled="busy || (card.status==='incoming' && !card.requestId)" @click="act">
            <LoaderCircle v-if="busy" class="m-spinner" :size="16"/>
            <MessageCircle v-else-if="card.status==='friend'" :size="16"/>
            <UserCheck v-else-if="card.status==='incoming'" :size="16"/>
            <UserPlus v-else :size="16"/>
            {{ card.status==='friend' ? '发消息' : card.status==='incoming' ? '接受申请' : '发送申请' }}
          </button>
        </div>
        <div v-else-if="result?.status==='notFound'" class="empty m-row" role="status">
          <UserRoundSearch :size="22"/><span>未找到该账号，请核对完整用户名和大小写。</span>
        </div>
        <p v-else-if="!error" class="m-muted">{{ searching ? '正在查找账号…' : '按完整用户名搜索，确认是对方后再发送申请。' }}</p>
      </div>
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
    </div>
  </Sheet>
</template>
<style scoped>
form button { min-height: 42px; }
.person, .empty { border: 1px solid var(--line); padding: 15px; border-radius: 12px; gap: 12px; }
.person strong { font-size: 16px; }
.person p { margin-top: 3px; }
.empty { background: var(--soft); color: var(--muted); }
@media (max-width: 420px) {
  .person { flex-wrap: wrap; }
  .person button { width: 100%; }
}
</style>
