<script setup lang="ts">
import { computed, ref } from 'vue'
import { Bot, FolderPlus, UserPlus, LockKeyhole, MessageSquareText, Network, Plug } from 'lucide-vue-next'
import Meet from './Meet.vue'
import Sheet from './Sheet.vue'
import ModelConnection from '../features/ModelConnection.vue'
import { useDesk } from '../desk.ts'
const { state, page, create, settings, command, notify } = useDesk()
const demo=computed(()=>state.value.standalone && state.value.settings?.model.provider==='demo')
const canConfigure=computed(()=>demo.value && !state.value.settings?.model.routes &&
  state.value.modelCatalog?.profiles.every(p=>p.provider==='demo'))
const connecting=ref(false)
const saving=ref(false)
function connect(){
  if(canConfigure.value)connecting.value=true
  else settings('models')
}
function configured(){
  connecting.value=false
  notify('模型与岗位已保存在本机，可在设置中调整。')
}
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
        <h2>{{ welcome ? '欢迎使用 MaxFoAIchat' : '选择会话，继续协作' }}<span v-if="state.standalone" class="local">单机版</span></h2>
        <p v-if="demo">当前为离线演示。连接本机 Codex、本地模型服务或 API 后即可处理真实任务。</p>
        <p v-else-if="welcome">{{ state.standalone===true ? '创建智能体，或新建项目群开始协作。' : '添加一位好友，或创建你的第一个智能体。' }}</p>
        <p v-else-if="page==='groups'">在项目群讨论目标，在任务小群跟进细节。</p>
        <p v-else>在左侧选择会话，也可以从这里开始。</p>
        <div class="actions">
          <button v-if="demo" class="m-primary" @click="connect"><Plug :size="17"/>连接模型</button>
          <button :class="demo?'m-btn':'m-primary'" @click="create('newAgent')"><Bot :size="17"/>创建智能体</button>
          <button v-if="page==='agent'" class="m-btn" @click="create('link')"><Network :size="17"/>建立 AI 好友关系</button>
          <button v-else-if="page==='groups' && state.standalone!==true" class="m-btn" @click="create('group')"><MessageSquareText :size="17"/>创建真人群</button>
          <button v-else-if="state.standalone!==true" class="m-btn" @click="create('friend')"><UserPlus :size="17"/>添加好友</button>
          <button class="m-btn" @click="create('project')"><FolderPlus :size="17"/>新建项目群</button>
        </div>
      </template>
    </div>
  </div>
  <Sheet v-if="connecting && state.settings" title="连接模型" :width="575" :busy="saving" @close="connecting=false">
    <ModelConnection :model="state.settings.model" :command="command" standalone @busy="saving=$event" @saved="configured"/>
  </Sheet>
</template>
<style scoped>
.welcome { display: flex; flex: 1; min-width: 0; padding: 24px; background: radial-gradient(ellipse 80% 53% at 50% 44%,#f0f8f6,#fbfcfc); }
.inside { margin: auto; text-align: center; }
.art { max-width: 290px; margin: 0 auto 20px; }
.lock { margin: 0 auto 22px; width: 70px; height: 70px; background: var(--tint); color: var(--accent); border-radius: 24px; display: grid; place-items: center; }
h2 { font-size: 22px; }
.local { display:inline-block; vertical-align:middle; margin-left:9px; color:var(--accent-hover); padding:2px 8px; font-size:12px; background:var(--tint); border-radius:6px; }
.inside { width:min(100%,540px); }
p { font-size: 14px; color: var(--muted); margin: 9px auto 23px; }
.actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
.actions button { font-size: 13px; }
</style>
