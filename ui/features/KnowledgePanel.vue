<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { BookOpenText, FileText, Plus, Search, Trash2 } from 'lucide-vue-next'
import { personalAccess, snapshot, useAction, type FeatureProps } from './actions.ts'
import { modelSelection } from '../../src/shared/model-catalog.ts'
import KnowledgeSync from '../knowledge-sync/KnowledgeSync.vue'

import Sheet from './Sheet.vue'

interface Hit {title:string, text:string, level:number, confidence:string}
const props = defineProps<FeatureProps>()
const { busy, error, success, run, notify } = useAction(props)
const query = ref('')
const results = ref<Hit[]>()
const coverage = ref('')
const adding = ref(false)
const importing = ref(false)
const resuming = ref('')
const sync = computed(() => {
  if (props.state.standalone===true) return
  const { online, session, devices, knowledgeSync } = props.state
  if (online && session && !session.locked &&
      devices.some(d => d.current && d.id === session.deviceId && d.trusted && !d.revoked)) return knowledgeSync
})
const model = computed(() => {
  const profile = props.state.settings?.model
  if (!profile) return
  const selected = modelSelection(profile, 'knowledge')
  if (selected.provider === 'demo' || profile.roles.includes('knowledge')) return selected
})
const permitted = computed(() => props.state.online && !!model.value)
const searchable = computed(() => personalAccess(props.state))
const method = computed(() => {
  if (!props.state.online) return searchable.value
    ? '离线时可检索本机资料。添加、精读或移除资料需要连接协作服务。'
    : '离线授权不可用，连接协作服务后可检索资料。'
  const current = model.value
  if (!current || !permitted.value) return '请在「设置 → 岗位」启用知识精读，再添加或续读资料。已有资料仍可检索。'
  if (current.provider === 'demo') return '演示模式使用本机规则逐章提炼，不调用模型。'
  const name = current.model
  if (current.provider === 'api') return '精读时会将正文逐章发送至所选 API 服务，由 ' + name + ' 提炼并核查。'
  if (current.provider === 'codex') return '本机 Codex 将逐章精读并核查正文，使用' +
    (name === 'codex-default' ? ' Codex 默认模型' : '模型 ' + name) + (props.state.standalone===true ? '，计入 Codex 用量。' : '，计入当前登录账号用量。')
  return '本机模型 ' + name + ' 将逐章精读并核查资料，检索结果附带来源与置信度。'
})
const removing = ref<string>()
const target = computed(() => props.state.knowledge.find(k => k.id === removing.value))
const title = ref('')
const text = ref('')
const index = computed(() => snapshot(props.state.knowledge))
const status:Record<string,string> = {
  ready:'可检索', complete:'已完成', completed:'已完成', pending:'待处理', reading:'精读中', failed:'未完成',
  processing:'处理中', review:'待核对', partial:'部分可用', active:'已启用', deleted:'已删除', revoked:'已撤销',
}
const confidence:Record<string,string> = {low:'低', medium:'中', high:'高'}
watch([index, query, searchable], () => { results.value = undefined; coverage.value = '' })
watch(target, item => { if (!item) removing.value = undefined })
function close() {
  adding.value = false
  removing.value = undefined
  title.value = ''
  text.value = ''
  error.value = ''
}
async function lookup() {
  if (!searchable.value) return
  const term = query.value.trim()
  const origin = index.value
  if (!term) { results.value = undefined; return }
  await run('knowledge.search', { query: term, includeCoverage: true }, response => {
    if (!searchable.value || query.value.trim() !== term || index.value !== origin) return
    const wrapped = response && typeof response === 'object' ? response as {items?:unknown,gaps?:unknown} : undefined
    const items = Array.isArray(response) ? response : wrapped?.items
    if (!Array.isArray(items)) throw new Error('未能读取检索结果')
    coverage.value = Array.isArray(wrapped?.gaps) ? wrapped.gaps.filter((gap:unknown) =>
      gap === '语义检索不可用，仅检索关键词' || gap === '语义检索未启用，仅检索关键词').join('。') : ''
    results.value = items
  })
}
async function importText(event: Event) {
  const picker = event.target as HTMLInputElement
  const file = picker.files?.[0]
  picker.value = ''
  if (!file || importing.value || text.value) return
  importing.value = true
  error.value = ''
  try {
    if (file.size > 4_000_000) throw new Error()
    const decoded = new TextDecoder('utf-8', { fatal:true }).decode(await file.arrayBuffer())
    if (!decoded.trim() || decoded.includes('\0') || decoded.length > 1_000_000) throw new Error()
    text.value = decoded
    if (!title.value.trim()) title.value = file.name.slice(0,256)
  } catch {
    error.value = '请选用 UTF-8 文本或 Markdown，正文不超过 100 万字符。'
  } finally {
    importing.value = false
  }
}
async function submit() {
  if (!props.state.online) return
  if (adding.value) {
    if (!permitted.value) return
    await run('knowledge.add', { title:title.value.trim(), text:text.value }, () => {
      close()
      query.value = ''
      notify('资料已加入知识库，可在列表中查看精读状态')
    })
  } else if (removing.value && target.value) {
    await run('knowledge.remove', { id: removing.value }, () => { close(); notify('已移出知识库') })
  }
}
async function resume(id:string) {
  if (!permitted.value || busy.value) return
  resuming.value = id
  await run('knowledge.resume', { id }, result => {
    notify(result && typeof result === 'object' && 'status' in result && result.status === 'partial'
      ? '仍有章节未完成，请检查模型与资料后重试。' : '精读进度已更新')
  })
  resuming.value = ''
}
</script>

<template>
  <div class="mf-stack">
    <div class="mf-line">
      <p class="mf-note m-wrap">{{ method }}</p>
      <div class="mf-buttons">
        <KnowledgeSync v-if="sync" :state="state" :command="command" :view="sync" :disabled="busy" @saved="notify" />
        <button class="mf-btn primary" :disabled="busy || !permitted" @click="close(); adding = true"><Plus :size="16" />添加资料</button>
      </div>
    </div>
    <form class="mf-controls" @submit.prevent="lookup">
      <label class="mf-find"><Search :size="16" /><input v-model="query" type="search" aria-label="检索知识" placeholder="输入问题或关键词" maxlength="1024"></label>
      <button class="mf-btn" :disabled="busy || !searchable || !query.trim()">{{ busy && !adding && !removing && !resuming ? '检索中…' : '检索' }}</button>
    </form>
    <p v-if="error && !adding && !removing" class="mf-warning" role="alert">{{ error }}</p>
    <p v-if="success" class="mf-feedback" role="status">{{ success }}</p>
    <div v-if="results">
      <div class="mf-line mf-heading">
        <h3>检索结果 · {{ results.length }}</h3>
        <button class="mf-link" @click="query = ''">返回资料列表</button>
      </div>
      <p v-if="coverage" class="mf-warning" role="status">{{ coverage }}。未命中的资料仍可能包含同义表述。</p>
      <div v-if="results.length" class="mf-box">
        <div v-for="(hit,i) in results" :key="i" class="mf-block">
          <div class="mf-line"><h4>{{ hit.title }}</h4>
            <span class="mf-chip" :class="{amber:hit.confidence === 'low'}">
              {{ hit.level }} 级 · {{ confidence[hit.confidence] || hit.confidence }}置信度
            </span>
          </div>
          <p class="mf-text">{{ hit.text }}</p>
        </div>
      </div>
      <div v-else class="mf-empty"><Search :size="29" /><h3>没有找到匹配的内容</h3><p>换一个关键词，或确认资料的精读进度。</p></div>
    </div>
    <div v-else-if="state.knowledge.length" class="mf-box">
      <div v-for="source of state.knowledge" :key="source.id" class="mf-row">
        <FileText :size="18" />
        <div class="mf-copy"><h4>{{ source.title }}</h4><p>{{ source.chapters }} 章 · {{ status[source.status.toLowerCase()] || source.status }}</p></div>
        <button v-if="['partial','待补齐'].includes(source.status)" class="mf-link" :disabled="busy || !permitted"
                @click="resume(source.id)">{{ resuming === source.id ? '精读中…' : '继续精读' }}</button>
        <button class="mf-link danger" :disabled="busy || !state.online" @click="close(); removing = source.id"><Trash2 :size="15" />移除</button>
      </div>
    </div>
    <div v-else-if="!state.online" class="mf-empty"><BookOpenText :size="34" /><h3>本机暂无资料</h3><p>连接协作服务后可添加资料。</p></div>
    <div v-else-if="sync?.role === 'reader'" class="mf-empty">
      <BookOpenText :size="34" /><h3>本机暂无资料</h3><p>打开「跨设备资料」阅读其他设备发来的副本。检索仅限本机资料。</p>
    </div>
    <div v-else class="mf-empty"><BookOpenText :size="34" /><h3>添加第一份资料</h3><p>粘贴文本或导入 Markdown，保留标题和章节结构。</p></div>
    <Sheet v-if="adding || target" :title="adding ? '添加资料' : '移出知识库'" :busy="busy || importing" :error="error" @close="close">
      <div v-if="adding" class="mf-form">
        <label>资料标题<input v-model="title" type="text" autofocus :disabled="busy || importing" maxlength="256" placeholder="例如，年报编写指引"></label>
        <label>正文<textarea v-model="text" rows="8" :disabled="busy || importing" spellcheck="false" placeholder="粘贴正文，可用标题区分章节" maxlength="1000000"></textarea></label>
        <label v-if="!text">从文件填入正文<input type="file" accept=".md,.txt,text/plain,text/markdown" :disabled="busy || importing" @change="importText"></label>
        <p class="mf-note">仅提取 UTF-8 文字。确认导入后，正文将用于知识检索，不会附带原文件。</p>
        <p class="mf-note m-wrap">{{ method }}</p>
      </div>
      <p v-else-if="target" class="mf-note">移除《{{ target.title }}》后，知识库不再检索这份资料。工作区原件保留。</p>
      <p v-if="target && sync?.sharedIds.includes(target.id)" class="mf-warning">这份资料也将从跨设备清单撤回，其他设备下次成功同步后生效。</p>
      <p v-if="!state.online" class="mf-warning">协作服务已断开。请连接后再提交。</p>
      <template #actions>
        <button class="mf-btn" :disabled="busy || importing" @click="close">取消</button>
        <button class="mf-btn primary" :class="{danger:!adding}" :disabled="busy || importing || !state.online || (adding && (!permitted || !title.trim() || !text.trim()))" @click="submit">
          {{ busy ? '处理中…' : adding ? '加入知识库' : '确认移除' }}
        </button>
      </template>
    </Sheet>
  </div>
</template>
