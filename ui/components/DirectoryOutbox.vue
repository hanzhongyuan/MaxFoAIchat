<script lang="ts">
export const directoryStatus = { pending:'待同步', syncing:'同步中', blocked:'同步受阻' }

/** A connection can fail after a click. The receipt, not the online indicator,
 * tells us whether the server has actually confirmed this change. */
export function queuedDirectoryNotice(result:unknown, removing=false) {
  if (!result || typeof result!=='object' || !('queued' in result) || result.queued!==true) return
  return removing ? '移出操作已存本机，待同步。移出尚未生效，发消息前请核对接收人。'
    : '更改已存本机，待同步。服务器确认后生效。'
}
</script>
<script setup lang="ts">
import { computed, reactive, ref, useId } from 'vue'
import { AlertCircle, ChevronDown, ChevronUp, CloudUpload } from 'lucide-vue-next'
import type { DirectoryOutboxView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText } from '../host.ts'

const { state, command, notify, me } = useDesk()
const entries = computed(() => state.value.directoryOutbox ?? [])
const blocked = computed(() => entries.value.filter(row => row.status==='blocked').length)
const summary = computed(() => {
  const syncing = entries.value.filter(row => row.status==='syncing').length
  const pending = entries.value.length - syncing - blocked.value
  return [pending && pending+' 项待同步', syncing && syncing+' 项同步中', blocked.value && blocked.value+' 项受阻']
    .filter(Boolean).join(' · ')
})
const membersChanging = computed(() => entries.value.some(row => row.action==='group.member'))
const expanded = ref(false)
const panelId = useId()
const cancelling = reactive(new Set<string>())
const errors = reactive(new Map<string,string>())
async function cancel(row:DirectoryOutboxView) {
  const current = entries.value.find(item => item.id===row.id)
  if (!current?.canCancel || current.status==='syncing' || current.status!==row.status || cancelling.has(row.id)) return
  cancelling.add(row.id)
  errors.delete(row.id)
  try {
    await command('directory.cancel',{id:row.id})
    if (state.value.session?.accountId===me && !state.value.session.locked) {
      notify(row.status==='blocked' ? '已放弃这条受阻记录。' : '已从本机待同步列表移除这项更改。')
    }
  } catch (e) { errors.set(row.id,errorText(e)) }
  finally { cancelling.delete(row.id) }
}
</script>
<template>
  <section class="directory-outbox" aria-label="本机更改">
    <div class="summary m-row" :class="{attention:blocked || membersChanging}">
      <component :is="blocked || membersChanging ? AlertCircle : CloudUpload" :size="15" aria-hidden="true"/>
      <span role="status">{{ summary }}</span>
      <button class="m-link m-row" :aria-controls="expanded ? panelId : undefined" :aria-expanded="expanded" @click="expanded=!expanded">
        {{ expanded?'收起更改':'查看更改' }}<component :is="expanded?ChevronUp:ChevronDown" :size="14" aria-hidden="true"/>
      </button>
      <span class="recipients" v-if="membersChanging">群成员变更尚未确认，发消息前请核对接收人。</span>
    </div>
    <ul v-if="expanded" :id="panelId" class="m-scroll">
      <li v-for="(row,index) in entries" :key="row.id" class="m-row">
        <span class="status" :class="{blocked:row.status==='blocked'}">{{ directoryStatus[row.status] }}</span>
        <div class="m-grow m-wrap">
          <strong :id="panelId+'-'+index">{{ row.title }}</strong>
          <p v-if="row.issue">{{ row.issue }}</p>
          <p v-else-if="row.status==='blocked'">请核对当前权限和最新状态。</p>
          <p v-else-if="row.status==='pending' && !row.canCancel">正在核对服务器回执，暂时无法取消。</p>
          <p v-if="errors.has(row.id)" class="blocked" role="alert">{{ errors.get(row.id) }}</p>
        </div>
        <button v-if="row.canCancel && row.status!=='syncing'" class="m-text" :aria-describedby="panelId+'-'+index"
          :disabled="cancelling.has(row.id)" @click="cancel(row)">
          {{ cancelling.has(row.id)?'处理中…':row.status==='blocked'?'放弃记录':'取消同步' }}
        </button>
      </li>
    </ul>
    <p v-if="expanded && blocked" class="note">放弃记录只会清除本机待同步项，已生效的更改会保留。</p>
  </section>
</template>
<style scoped>
.directory-outbox { flex: none; min-width: 0; font-size: 13px; background: #fff; border-bottom: 1px solid var(--line); }
.summary { flex-wrap: wrap; padding: 4px 12px; gap: 3px 9px; color: var(--accent-hover); background: var(--tint); }
.summary.attention { color: #77531e; background: #fff7df; }
.summary button { gap: 3px; min-height: 24px; order: 1; margin-left: auto; }
ul { margin: 0 auto; padding: 0 14px; list-style: none; max-width: 900px; max-height: min(28vh, 240px); }
li { padding: 8px 0; }
li + li { border-top: 1px solid var(--line); }
.status { flex: none; color: var(--accent-hover); font-size: 12px; }
p { font-size: 12px; color: var(--muted); margin-top: 2px; }
.note { padding: 2px 12px 6px; text-align: center; }
.blocked { color: var(--danger); }
@media (max-width: 760px) { .recipients { order: 2; width: 100%; } }
</style>
