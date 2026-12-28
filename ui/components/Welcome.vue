<script setup lang="ts">
import { computed } from 'vue'
import { Bot, FolderPlus, UserPlus, LockKeyhole, MessageSquareText, Network } from 'lucide-vue-next'
import Meet from './Meet.vue'
import { useDesk } from '../desk.ts'
const { state, page, create, settings } = useDesk()
const welcome = computed(() => !state.value.conversations.length)
</script>
<template>
  <div class="welcome m-scroll">
    <div class="inside">
      <template v-if="state.session?.locked">
        <div class="lock"><LockKeyhole :size="32"/></div>
        <h2>此设备上的历史尚未解锁</h2>
        <p>请使用历史恢复密钥解锁。不会自动接管其他设备上的任务。</p>
        <button class="m-primary" @click="settings('account')">前往账号与设备</button>
      </template>
      <template v-else>
        <Meet class="art"/>
        <h2>{{ welcome ? '欢迎使用 MaxFoAIchat' : '选择会话，继续协作' }}</h2>
        <p v-if="welcome">添加一位好友，或创建你的第一个智能体。</p>
        <p v-else-if="page==='groups'">在项目群讨论目标，在任务小群跟进细节。</p>
        <p v-else>在左侧选择会话，也可以从这里开始。</p>
        <div class="actions">
          <button class="m-primary" @click="create('newAgent')"><Bot :size="17"/>创建智能体</button>
          <button v-if="page==='agent'" class="m-btn" @click="create('link')"><Network :size="17"/>建立 AI 好友关系</button>
          <button v-else-if="page==='groups'" class="m-btn" @click="create('group')"><MessageSquareText :size="17"/>创建真人群</button>
          <button v-else class="m-btn" @click="create('friend')"><UserPlus :size="17"/>添加好友</button>
          <button class="m-btn" @click="create('project')"><FolderPlus :size="17"/>新建项目群</button>
        </div>
      </template>
    </div>
  </div>
</template>
<style scoped>
.welcome { display: flex; flex: 1; min-width: 0; padding: 24px; background: radial-gradient(ellipse 80% 53% at 50% 44%,#f0f8f6,#fbfcfc); }
.inside { margin: auto; text-align: center; }
.art { max-width: 290px; margin: 0 auto 20px; }
.lock { margin: 0 auto 22px; width: 70px; height: 70px; background: var(--tint); color: var(--accent); border-radius: 24px; display: grid; place-items: center; }
h2 { font-size: 22px; }
p { font-size: 14px; color: var(--muted); margin: 9px auto 23px; }
.actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
.actions button { font-size: 13px; }
</style>
