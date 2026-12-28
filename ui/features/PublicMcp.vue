<script setup lang="ts">
import { inject, ref, watch } from 'vue'
import { Copy, Search } from 'lucide-vue-next'
import { useAction, type FeatureProps } from './actions.ts'

interface Result {
  items: { name: string, version: string, kind: string, description: string, source?: string }[]
  more: boolean
}
const props = defineProps<FeatureProps>()
const openMcp = inject<(() => void)|null>('openMcp',null)
const { run, busy, error, success, notify } = useAction(props)
const keyword = ref('')
const results = ref<Result>()
let copyTicket = 0
function clearResults() {
  copyTicket++
  results.value = undefined
  error.value = success.value = ''
}
watch(keyword, clearResults)

async function search() {
  const query = keyword.value.trim()
  if (!query || busy.value) return
  clearResults()
  await run('featured.mcp', { query }, value => {
    const result = value as Result
    if (!Array.isArray(result?.items) || typeof result.more !== 'boolean') {
      throw new Error('未能读取目录结果，请稍后重试。')
    }
    results.value = result
  })
}

async function copy(source: string) {
  const ticket = ++copyTicket
  error.value = success.value = ''
  try {
    await navigator.clipboard.writeText(source)
    if (ticket === copyTicket) notify('已复制仓库地址')
  } catch {
    if (ticket === copyTicket) error.value = '无法写入剪贴板，请选中仓库地址手动复制。'
  }
}
</script>

<template>
  <section class="mf-block public-mcp" aria-label="官方 MCP 目录">
    <div>
      <h4>查询官方 MCP 目录</h4>
      <p class="mf-note">提交后，只把输入的关键词发给官方 MCP 目录。请勿填写密钥或私人信息。</p>
    </div>
    <form class="mf-controls" role="search" @submit.prevent="search">
      <label class="mf-find">
        <Search :size="16" />
        <input v-model="keyword" type="search" maxlength="80" autocomplete="off" spellcheck="false"
          aria-label="MCP 目录关键词" placeholder="输入服务名称或关键词" :disabled="busy">
      </label>
      <button class="mf-btn primary" type="submit" :disabled="!keyword.trim() || busy">{{ busy ? '查询中…' : '在线查询' }}</button>
    </form>
    <div class="examples">
      <span class="mf-note">填入示例</span>
      <button v-for="word in ['filesystem', 'Excel', 'PDF']" :key="word" type="button"
        class="mf-link" :disabled="busy" @click="keyword = word">{{ word }}</button>
    </div>
    <p class="mf-note">在线目录仅供查阅。可在下方手动接入已启动的本机只读服务，也可请工具管理员比较并推荐精选工具。
      <button v-if="openMcp" type="button" class="mf-link" @click="openMcp()">前往 MCP 管理</button>
    </p>
    <p v-if="error" class="mf-warning" role="alert">{{ error }}</p>
    <p v-if="success" class="mf-feedback" role="status">{{ success }}</p>
    <template v-if="results">
      <p class="mf-note" role="status">
        {{ results.items.length ? '显示 ' + results.items.length + ' 项' : '未找到匹配项，请换个关键词。' }}
        {{ results.more ? '还有更多结果，可用更具体的关键词缩小范围。' : '' }}
      </p>
      <ul v-if="results.items.length">
        <li v-for="item in results.items" :key="item.name" class="mf-copy">
          <h4>{{ item.name }} <span class="mf-note">· {{ item.version }}</span></h4>
          <p v-if="item.description">{{ item.description }}</p>
          <p class="kind">{{ item.kind }}</p>
          <div v-if="item.source" class="mf-line">
            <small class="mf-text">{{ item.source }}</small>
            <button class="mf-link" type="button" :aria-label="'复制 ' + item.name + ' 的仓库地址'" @click="copy(item.source)">
              <Copy :size="14" />复制地址
            </button>
          </div>
        </li>
      </ul>
    </template>
  </section>
</template>

<style scoped>
.examples { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
ul { list-style: none; padding: 0; margin: 0; }
li { border-top: 1px solid var(--line); padding: 12px 0; user-select: text; }
li:last-child { padding-bottom: 0; }
.mf-copy .kind { color: var(--accent-hover); }
.mf-text { min-width: 0; }
</style>
