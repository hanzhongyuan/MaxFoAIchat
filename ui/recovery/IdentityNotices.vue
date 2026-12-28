<script setup lang="ts">
import { computed, ref } from 'vue'
import { ShieldAlert, X } from 'lucide-vue-next'
import type { Command } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import Fingerprints from './Fingerprints.vue'

const { state, command, notify } = useDesk()
// Workspace is keyed by account, device and lock state. Dismissal survives
// polls and reconnects in this window, without writing identities to web storage.
const dismissed = ref(new Map<string, number>())
const notices = computed(() => {
  const s = state.value
  if (!s.online || !s.session || s.session.locked || !s.identityNotices?.length ||
      !s.devices.some(d => d.current && d.trusted && !d.revoked)) return []
  const titles = new Map(s.conversations.map(r => [r.id, r.title]))
  return s.identityNotices.filter(n => dismissed.value.get(n.accountId) !== n.identityVersion)
    .map(n => ({
      ...n,
      // A new version or a lost relationship must also close an open review.
      key: JSON.stringify([n.accountId, n.identityVersion, n.friend, n.groupIds]),
      groups: n.groupIds.map(id => titles.get(id)).filter(Boolean).join('、'),
    }))
})
const review: Command = async (action, input) => {
  const result = await command(action, input)
  // If the last outstanding action removed the row, its sheet also closed.
  if (!notices.value.some(n => n.accountId === input?.accountId)) {
    if (action === 'identity.verify') notify('指纹已核实。')
    if (action === 'identity.renew') notify('已授权该会话的后续消息。待发消息仍需手动选择。')
  }
  return result
}
</script>

<template>
  <section v-if="notices.length" class="notices m-scroll" aria-label="身份变化提示">
    <div v-for="person in notices" :key="person.key" class="notice m-row">
      <ShieldAlert :size="18" aria-hidden="true"/>
      <div class="m-grow" role="status">
        <div class="m-row">
          <strong>{{ person.renewal ? '会话待恢复' : '身份已变化' }}</strong>
          <span class="m-clip" :title="person.username">{{ person.friend ? '好友' : '群成员' }} {{ person.username }}</span>
        </div>
        <div class="m-clip" :title="person.groups">
          第 {{ person.identityVersion }} 版<span v-if="person.groups"> · {{ person.groups }}</span>
        </div>
      </div>
      <Fingerprints :command="review" :peer-id="person.accountId">{{ person.renewal ? '查看授权' : '核对指纹' }}</Fingerprints>
      <button type="button" class="m-icon" :aria-label="'关闭 ' + person.username + ' 的身份提示'"
        title="本次登录不再提示此版本，仍可在账号设置中核对"
        @click="dismissed.set(person.accountId, person.identityVersion)"><X :size="15"/></button>
    </div>
  </section>
</template>

<style scoped>
.notices { flex: none; max-height: min(24vh, 124px); color: #785617; background: #fff7df; }
.notice { font-size: 13px; padding: 6px 14px; }
.notice + .notice { border-top: 1px solid #f1e5c2; }
.notice strong { flex: none; }
.notice .m-icon { width: 26px; height: 26px; }
@media (max-width: 460px) {
  .notice { padding-inline: 8px; gap: 5px; }
  .notice > svg { display: none; }
}
</style>
