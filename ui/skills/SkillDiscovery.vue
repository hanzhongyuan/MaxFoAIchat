<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { Copy, RefreshCw, Search } from 'lucide-vue-next'
import type { FeaturedSkill, PublicSkill, PublicSkillDetail, PublicSkillPage } from '../../src/shared/featured.ts'
import { customizationOf } from '../../src/shared/customization.ts'
import { personalAccess, useAction, type FeatureProps } from '../features/actions.ts'
import { runFeatured } from '../features/run-featured.ts'
import { activeModel, planningModelLabel } from '../model-label.ts'
import Sheet from '../features/Sheet.vue'
import { ownedAgents, type SkillSeed, type SkillText } from './index.ts'

const props = defineProps<FeatureProps & { mode:'featured'|'online', query:string, featured:FeaturedSkill[], fallback:string }>()
const emit = defineEmits<{ select:[seed:SkillSeed] }>()
const { busy, error, run } = useAction(props)
const term = computed(() => props.query.trim())
const hasAgent = computed(() => !!ownedAgents(props.state).length)
const submitted = ref<string>()
const sources = computed(() => {
  const options = customizationOf(props.state.settings)
  return [options.skillSourceOpenai && 'openai', options.skillSourceAnthropic && 'anthropic',
    options.skillSourceCopilot && 'copilot'].filter(Boolean).join(',')
})
const disabled = computed(() => !sources.value || !props.state.online)
const page = shallowRef<PublicSkillPage>()
const reading = shallowRef<PublicSkill>()
const preview = shallowRef<FeaturedSkill | PublicSkillDetail>()
const copyStatus = ref('')
const adapting = shallowRef<AbortController>()
const adaptError = ref('')
const planner = computed(() => planningModelLabel(props.state.settings?.model))
const mayAdapt = computed(() => !!planner.value && hasAgent.value && !disabled.value)
const current = computed(() => submitted.value === term.value)
const cards = computed(() => props.mode === 'featured' ? props.featured : current.value ? page.value?.items ?? [] : [])
const unavailable = computed(() => !!page.value?.unavailable.length && !page.value.sources.length)

// Only the explicit online tab, a submitted search, or a manual refresh may fetch the directory.
function search(refresh = false) {
  if (busy.value || props.mode !== 'online' || disabled.value) return
  if (!current.value) page.value = undefined
  submitted.value = term.value
  reading.value = undefined
  return run('featured.search', { query:submitted.value, ...(refresh && {refresh:true}) }, result => {
    if (submitted.value === undefined || disabled.value) return
    const data = result as PublicSkillPage
    if (!Array.isArray(data?.items)) throw new Error('公开目录暂时无法读取')
    page.value = data
  })
}
onMounted(() => { if (props.mode === 'online') void search() })
defineExpose({ busy, search, disabled })

function inspect(item: FeaturedSkill | PublicSkill) {
  if (busy.value) return
  copyStatus.value = ''
  adaptError.value = ''
  if ('instructions' in item) {
    preview.value = item
    return
  }
  if (disabled.value) return
  reading.value = item
  return run('featured.read', { id:item.id, version:item.version }, result => {
    if (!current.value || disabled.value || reading.value !== item) return
    const data = result as PublicSkillDetail
    if (data?.id !== item.id || data.version !== item.version || !data.body?.trim()) {
      throw new Error('未读到所选版本的说明，请刷新目录。')
    }
    preview.value = data
    reading.value = undefined
  })
}
async function copyUrl(item: PublicSkill) {
  const active = () => (preview.value ?? reading.value) === item
  try {
    await navigator.clipboard.writeText(item.url)
    if (active()) copyStatus.value = '链接已复制'
  } catch {
    if (active()) copyStatus.value = '请选中上方链接手动复制'
  }
}
function select(adapted?: SkillText) {
  if (!preview.value || !hasAgent.value) return
  emit('select', {item:preview.value, adapted})
  preview.value = undefined
}
function stop() {
  const controller = adapting.value
  adapting.value = undefined
  controller?.abort()
}
function close() {
  stop()
  preview.value = undefined
}
watch(sources, () => {
  if (props.mode !== 'online') return
  // A response started under the old selection must never reopen its preview.
  submitted.value = undefined
  page.value = reading.value = undefined
  error.value = copyStatus.value = adaptError.value = ''
  close()
}, { flush: 'sync' })
watch([() => JSON.stringify(activeModel(props.state.settings?.model, 'planning')), mayAdapt], stop)
onBeforeUnmount(stop)
async function adapt(item: PublicSkillDetail) {
  if (!mayAdapt.value || adapting.value) return
  const controller = new AbortController()
  adapting.value = controller
  adaptError.value = ''
  try {
    const result = await runFeatured<SkillText>(props.command, 'featured.adapt',
      { id:item.id, version:item.version, confirmed:true }, controller.signal)
    if (controller.signal.aborted || preview.value !== item || !mayAdapt.value) return
    if (!result?.name || !result.description || !result.instructions || !result.sample || !result.expected) {
      throw new Error('模型未返回完整草稿，可直接选用原文编辑。')
    }
    select(result)
  } catch (e) {
    if (!controller.signal.aborted) adaptError.value = e instanceof Error ? e.message : '整理未完成，可直接选用原文编辑。'
  } finally {
    if (adapting.value === controller) adapting.value = undefined
  }
}
</script>

<template>
  <div class="mf-form">
    <p v-if="mode === 'online' && !sources" class="mf-note" role="status">
      公开技能来源已全部关闭。请在「设置 → 个性化 → 工具与邀请」开启需要的技能目录。本机精选仍可使用。
    </p>
    <template v-else-if="mode === 'online'">
      <p class="mf-note">{{ fallback }}联网读取公开目录，关键词只在本机匹配，不上传任务。</p>
      <p v-if="!current" class="mf-note" role="status">{{ busy ? '正在完成上一次查找…' : '按回车或点击「查找」查看结果。' }}</p>
      <template v-else>
        <div v-if="busy" role="status" class="mf-note">{{ reading ? '正在读取技能说明…' : '正在查找公开技能…' }}</div>
        <div v-else-if="error" class="mf-line">
          <div class="mf-copy">
            <p class="mf-warning" role="alert">{{ error }}</p>
            <template v-if="reading">
              <p class="mf-text">{{ reading.url }}</p>
              <button class="mf-link" @click="copyUrl(reading)"><Copy :size="14" />复制链接</button>
              <span role="status" class="mf-note">{{ copyStatus }}</span>
            </template>
          </div>
          <button class="mf-btn" @click="reading ? inspect(reading) : search(true)">重试</button>
        </div>
        <div v-if="page" class="mf-line">
          <div class="mf-copy" role="status">
            <h3>{{ unavailable ? '公开目录暂时不可用' : '公开技能 · ' + cards.length }}
              <span v-if="page.cached" class="mf-chip amber">缓存</span>
            </h3>
            <p v-if="page.sources.length">来源 {{ page.sources.join('、') }}</p>
            <p v-if="page.unavailable.length">暂不可用 {{ page.unavailable.join('、') }}</p>
            <p v-if="page.more">仅显示部分结果，可缩小查找范围。</p>
          </div>
          <button v-if="!error || reading" class="mf-link" :disabled="busy" @click="search(true)">
            <RefreshCw :size="14" />{{ unavailable ? '重试' : '刷新目录' }}
          </button>
        </div>
      </template>
    </template>
    <div v-else>
      <h3>精选技能 · {{ cards.length }}</h3>
      <p v-if="fallback" class="mf-note" role="status">{{ fallback }}</p>
    </div>
    <div v-if="cards.length" class="skill-cards">
      <article v-for="item in cards" :key="item.id" class="mf-block">
        <h4>{{ item.name }}</h4>
        <p>{{ item.description }}</p>
        <div class="mf-line">
          <span v-if="'version' in item" class="mf-note">{{ item.source }} · 版本
            <span :title="item.version">{{ item.version.slice(0, 12) }}</span>
          </span>
          <span v-else class="mf-note">{{ item.keywords.slice(0, 2).join(' · ') }}</span>
          <button class="mf-btn" :disabled="busy" :aria-description="item.name" @click="inspect(item)">
            {{ 'version' in item ? '查看说明' : '预览' }}
          </button>
        </div>
      </article>
    </div>
    <div v-else-if="mode === 'featured' || (current && page && !unavailable && !busy && !error)" class="mf-empty" role="status">
      <Search :size="26" /><h3>没有匹配的技能</h3>
      <p v-if="mode === 'featured' && state.online && !sources">公开技能来源已全部关闭，可在「设置 → 个性化 → 工具与邀请」启用。</p>
      <p v-else-if="mode === 'featured' && state.online">按回车继续联网查找。关键词只在本机匹配，不上传任务。</p>
      <p v-else>试试其他关键词。</p>
    </div>
  </div>

  <Sheet v-if="preview" :title="preview.name" class="skill-preview" :error="adaptError" @close="close">
    <p>{{ preview.description }}</p>
    <template v-if="'body' in preview">
      <div class="mf-copy">
        <p>来源 {{ preview.source }} · 版本 {{ preview.version }}</p>
        <p>依赖 {{ preview.dependencies.join('、') || '未注明' }}</p>
        <p v-if="preview.license">许可 {{ preview.license }}</p>
        <p class="mf-text">{{ preview.url }}</p>
        <button class="mf-link" @click="copyUrl(preview)"><Copy :size="14" />复制链接</button>
        <span class="mf-note" role="status">{{ copyStatus }}</span>
      </div>
      <p class="mf-preview" tabindex="0" aria-label="技能说明">{{ preview.body }}</p>
      <p v-if="preview.body.length > 4000" class="mf-warning">说明共 {{ preview.body.length }} 字，操作步骤需精简到 4000 字以内。</p>
      <p class="mf-note">选用原文后可手动编辑并填写试跑样例。只导入文字，不运行脚本或安装依赖。</p>
      <p v-if="mayAdapt" class="mf-note">点击整理，仅将这篇公开说明交给已授权的规划模型「{{ planner }}」生成步骤和虚构样例，计入模型用量。</p>
      <p v-else-if="hasAgent" class="mf-note">{{ !state.online ? '重新连接后可用模型整理。' : '用模型整理草稿需在「设置 → 岗位」中启用「任务规划」。' }}</p>
      <p v-if="adapting" class="mf-note" role="status">正在整理草稿…</p>
    </template>
    <template v-else>
      <p class="mf-preview" tabindex="0" aria-label="操作步骤">{{ preview.instructions }}</p>
      <div class="mf-columns">
        <div><h4>试跑输入</h4><p class="mf-text">{{ preview.sample }}</p></div>
        <div><h4>预期输出</h4><p class="mf-text">{{ preview.expected }}</p></div>
      </div>
    </template>
    <p v-if="!hasAgent" class="mf-note">先创建自己的智能体，再选用技能。</p>
    <p v-else-if="!('body' in preview)" class="mf-note">选用后可编辑并保存草稿。试跑使用「经验整理」的模型，默认沿用「任务规划」。</p>
    <template #actions>
      <button class="mf-btn" @click="close">取消</button>
      <button v-if="adapting" class="mf-btn" @click="stop">停止整理</button>
      <button v-else-if="'body' in preview" class="mf-btn" :disabled="!mayAdapt" @click="adapt(preview)">用规划模型整理草稿</button>
      <button class="mf-btn primary" :disabled="!hasAgent || !!adapting || !personalAccess(state)" @click="select()">选用</button>
    </template>
  </Sheet>
</template>

<style scoped>
.skill-cards { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 278px), 1fr)); }
.skill-cards article { grid-template-rows: auto 1fr auto; border-radius: 12px; border: 1px solid var(--line); background: white; }
.skill-cards article > p { font-size: 13px; line-height: 1.65; color: var(--muted); }
.skill-preview { width: min(620px, calc(100vw - 32px)); }
.skill-preview .mf-preview { font-size: 13px; max-height: 34vh; }
</style>
