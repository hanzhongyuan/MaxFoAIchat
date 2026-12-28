<script setup lang="ts">
import { computed, ref } from 'vue'
import type { McpRequest } from '../../src/shared/mcp-market.ts'
import { useDesk } from '../desk.ts'
import { skillRequest, type McpDataPermission } from '../mcp-requests.ts'
import McpRequestCard from './McpRequestCard.vue'

const props=withDefaults(defineProps<{requests:McpRequest[],manage?:boolean}>(),{manage:true})
const {state,command,settings}=useDesk()
const selected=ref('')
const active=computed(()=>props.requests.find(r=>r.id===selected.value) ?? props.requests[0])
const room=computed(()=>state.value.conversations.find(c=>c.id===active.value?.conversationId))
const openPermission=(key:McpDataPermission)=>settings('mcp',key)
const needsSetup=computed(()=>active.value?.status==='failed' || active.value?.status==='unavailable')
</script>
<template>
  <div v-if="active" class="requests">
    <label v-if="requests.length>1" class="m-label">
      安装申请 · {{ requests.length }} 项
      <select class="m-input" :value="active.id" @change="selected=($event.target as HTMLSelectElement).value">
        <option v-for="item in requests" :key="item.id" :value="item.id">{{ item.actorName }} · {{ item.query }}</option>
      </select>
    </label>
    <McpRequestCard :key="active.id" :request="active" :command="command" :weather-access="state.mcpWeatherAccess"
                    :research-access="state.mcpResearchAccess" :open-permission="manage ? openPermission : undefined" :room="room"/>
    <template v-if="manage && needsSetup">
      <button v-if="skillRequest(active)" type="button" class="m-text" @click="settings('skills')">前往技能管理</button>
      <button v-else-if="active.offers.length" type="button" class="m-text" @click="settings('mcp')">前往 MCP 管理</button>
      <button v-else type="button" class="m-text" @click="settings('tools')">前往工具目录</button>
    </template>
  </div>
</template>
<style scoped>
.requests { width:100%; min-width:0; max-width:600px; margin-inline:auto; }
.requests .m-label { margin-bottom:8px; color:var(--accent-hover); font-size:13px; }
.requests .m-text { margin-top:5px; }
</style>
