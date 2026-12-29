<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowUpRight, FolderKanban, Search } from 'lucide-vue-next'
import type { AppState } from '../../src/shared/api.ts'
const props = defineProps<{ state:AppState }>()
const emit = defineEmits<{ select:[id:string] }>()
const query = ref('')
const rooms = computed(() => {
  const byId = new Map(props.state.conversations.map(row => [row.id, row]))
  const projects = new Map(props.state.projects.map(row => [row.conversationId, row]))
  const me = props.state.session?.accountId
  return props.state.conversations.filter(room => (room.kind === 'task' || room.kind === 'project') &&
    !room.asAgentId && !room.viewerMembershipStale && room.ownerId === me && me && room.memberIds.includes(me))
    .map(room => {
      const parent = room.parentId && byId.get(room.parentId)
      const title = parent ? parent.title + ' / ' + room.title : room.title
      return { room, title, project:projects.get(room.id) }
    })
})
const visible = computed(() => {
  const term = query.value.trim().toLowerCase()
  return rooms.value.filter(row => row.title.toLowerCase().includes(term))
})
</script>

<template>
  <div class="mf-stack">
    <div>
      <h3 class="mf-heading">我管理的项目</h3>
      <p class="mf-note">选中一个大群或小群，前往「任务」调整{{ state.standalone===true ? '' : '调度设备、' }}组件、交付授权或周期安排。各群沿用自己的权限与生效条件。</p>
      <p v-if="rooms.some(item=>typeof item.room.directInstall==='boolean')" class="mf-note">
        在群信息中开启「允许直接安装工具和技能」后，本项目大群和小群中核验通过的工具会直接安装并启用，天气和调研查询无需再次授权。其他项目与全局权限不变。
      </p>
    </div>
    <div v-if="rooms.length" class="mf-find"><Search :size="16"/><input v-model="query" type="search" aria-label="查找我的项目" placeholder="搜索项目或任务小群"></div>
    <div v-if="visible.length" class="mf-box">
      <div v-for="item in visible" :key="item.room.id" class="mf-row project-option">
        <FolderKanban :size="18"/>
        <div class="mf-copy">
          <strong>{{ item.title }}</strong>
          <small>
            {{ item.room.kind === 'task' ? '任务小群' : '项目大群' }} ·
            {{ item.project?.status === 'closed' ? '已结项' : item.project?.control?.paused ? '已暂停' : item.project?.control?.canRun ? '本机调度' : '待核对调度权' }}
            <template v-if="item.project?.components"> · {{ item.project.components.implementation === 'priority' ? '近期修订与交期优先' : '默认组件' }}</template>
          </small>
        </div>
        <button class="mf-link" type="button" :aria-label="'打开'+item.title+'的任务'" @click="emit('select',item.room.id)">打开任务<ArrowUpRight :size="14"/></button>
      </div>
    </div>
    <p v-else class="mf-note">{{ rooms.length ? '没有符合条件的项目。' : '暂时没有由你管理的项目。创建 AI 项目群后可在这里查看。' }}</p>
  </div>
</template>

<style scoped>
.project-option .mf-link { flex-shrink: 0; }
@media(max-width:500px) { .project-option > svg { display:none; } }
</style>
