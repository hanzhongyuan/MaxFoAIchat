<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Bell, ChevronDown, FolderOpen, Power } from 'lucide-vue-next'
import { snapshot, useAction, type OptionProps } from './actions.ts'
import PatchPanel from '../patches/PatchPanel.vue'

const props = defineProps<OptionProps>()
const { busy, error, success, run, notify } = useAction(props)
const desktop = window.maxfoDesktop
const startup = ref<boolean>()
const changingStartup = ref(false)
const startupProblem = ref('')
const browseProblem = '无法打开目录选择器，可手动输入路径。'
const defaultRecommendationOffset = 2
const options = [
  { id: 'retentionDays', label: '临时副本保留天数', min: 0, max: 3650, unit: '天', detail: '任务结束后开始计算。正式成果和已确认的记忆不受影响。' },
  { id: 'retryCount', label: '工具重试次数', min: 0, max: 20, unit: '次', detail: '仅重试已确认可安全重试的临时故障，填 0 关闭重试。' },
  { id: 'skillDepth', label: '技能最大嵌套深度', min: 1, max: 64, unit: '层', detail: '最外层计为第 1 层，不允许递归调用。' },
] as const
function read() {
  const { model: _, customization: _personal, recommendationOffset, ...rest } = props.settings
  return { ...rest, recommendationOffset: recommendationOffset ?? defaultRecommendationOffset }
}
const baseline = ref(snapshot(read()))
const draft = ref(read())
const invalidOffset = computed(() => !Number.isFinite(draft.value.recommendationOffset) || draft.value.recommendationOffset < 0)
const dirty = computed(() => snapshot(draft.value) !== baseline.value)
const conflict = computed(() => snapshot(read()) !== baseline.value && dirty.value)
function reset() {
  draft.value = read()
  baseline.value = snapshot(read())
  error.value = ''
}
watch(() => snapshot(read()), () => { if (!dirty.value) reset() })
let disposed = false
onBeforeUnmount(() => { disposed = true })
onMounted(async () => {
  if (!desktop) return
  try { startup.value = await desktop.getAutoStart() }
  catch { startupProblem.value = '无法确认系统的开机启动状态。' }
})
async function toggleStartup(event: Event) {
  if (!desktop || startup.value === undefined || changingStartup.value) return
  // A rejected change leaves the reactive value unchanged, so Vue won't undo the native toggle.
  const control = event.currentTarget as HTMLInputElement
  control.checked = startup.value
  changingStartup.value = true
  startupProblem.value = ''
  success.value = ''
  try {
    startup.value = await desktop.setAutoStart(!startup.value)
    if (!disposed) notify(startup.value ? '已开启开机启动' : '已关闭开机启动')
  } catch { startupProblem.value = '需要安装版 Windows 客户端和开机启动权限。' }
  finally { changingStartup.value = false }
}
async function browse() {
  if (!desktop) return
  if (error.value === browseProblem) error.value = ''
  try {
    const path = await desktop.chooseFolder()
    if (path && !disposed) draft.value.workspace = path
  } catch { if (!disposed) error.value = browseProblem }
}
async function save() {
  if (conflict.value || !dirty.value || invalidOffset.value) return
  const settings = { model:props.settings.model, ...draft.value, workspace: draft.value.workspace.trim() }
  await run('settings.save', { settings }, () => {
    reset()
    notify('通用设置已保存')
  })
}
</script>

<template>
  <form class="mf-stack" @submit.prevent="save">
    <div>
      <h3 class="mf-heading">通知与启动</h3>
      <div class="mf-box">
        <label class="mf-row">
          <Bell :size="18" />
          <span class="mf-copy"><strong>消息通知</strong><small>新消息、待办和任务状态提醒</small></span>
          <input v-model="draft.notifications" type="checkbox" class="mf-toggle" role="switch" aria-label="消息通知">
        </label>
        <div class="mf-row">
          <Power :size="18" />
          <div class="mf-copy">
            <h4>开机自动启动</h4>
            <p>{{ startupProblem || (desktop ? '仅影响这台设备，修改立即生效。' : '请在桌面客户端中设置。') }}</p>
          </div>
          <input type="checkbox" class="mf-toggle" role="switch" aria-label="开机自动启动"
                 :disabled="startup === undefined || changingStartup" :checked="startup" @change="toggleStartup">
        </div>
      </div>
    </div>

    <div>
      <h3 class="mf-heading"><label for="mf-workspace">正式成果目录</label></h3>
      <div class="mf-controls">
        <input id="mf-workspace" v-model="draft.workspace" required maxlength="1024" spellcheck="false" autocomplete="off" placeholder="本机已有目录的完整路径">
        <button v-if="desktop" type="button" class="mf-btn" @click="browse"><FolderOpen :size="16" />选择目录</button>
      </div>
      <p class="mf-caption">仅使用本机现有目录。更改位置后，已交付的文件不会自动移动。</p>
      <PatchPanel :key="settings.workspace" v-bind="props" :workspace-changed="busy || draft.workspace !== settings.workspace" />
    </div>

    <div>
      <h3 class="mf-heading">任务与工具</h3>
      <div class="mf-box">
        <label v-for="option in options" :key="option.id" class="mf-row">
          <span class="mf-copy"><strong>{{ option.label }}</strong><small>{{ option.detail }}</small></span>
          <input v-model.number="draft[option.id]" type="number" :aria-label="option.label" required :min="option.min" :max="option.max" step="1">
          <span>{{ option.unit }}</span>
        </label>
        <details class="experience">
          <summary class="mf-row">
            <strong class="mf-copy">经验推荐排序</strong>
            <ChevronDown :size="16" />
          </summary>
          <div class="mf-block">
            <div class="mf-line">
              <label for="mf-experience-k">经验推荐参数 K</label>
              <div class="mf-controls">
                <input id="mf-experience-k" v-model.number="draft.recommendationOffset" type="number" required min="0" step="any"
                       :disabled="busy" :aria-invalid="invalidOffset" aria-describedby="mf-experience-note">
                <button type="button" class="mf-link" :disabled="busy || draft.recommendationOffset === defaultRecommendationOffset"
                        @click="draft.recommendationOffset = defaultRecommendationOffset">恢复默认值 {{ defaultRecommendationOffset }}</button>
              </div>
            </div>
            <p id="mf-experience-note" class="mf-note">
              推荐分 = 成功 / (成功 + 2 × 失败 + K)<br>
              K 越大，越看重成功次数。仅影响{{ state.standalone===true ? '本机' : '本账号' }}的经验排序。
            </p>
          </div>
        </details>
      </div>
    </div>
    <div class="mf-save">
      <p v-if="conflict" class="mf-warning" role="alert">配置已在其他位置更新。请还原后重新编辑。</p>
      <p v-else-if="invalidOffset" class="mf-warning" role="alert">经验推荐参数 K 需填写大于或等于 0 的有限数值。</p>
      <p v-else-if="error" class="mf-warning" role="alert">{{ error }}</p>
      <p v-else-if="success && !dirty" class="mf-feedback" role="status">{{ success }}</p>
      <div class="mf-buttons">
        <button class="mf-btn" type="button" :disabled="busy || !dirty" @click="reset">还原</button>
        <button class="mf-btn primary" :disabled="busy || !dirty || conflict || invalidOffset || !draft.workspace.trim()">{{ busy ? '保存中…' : '保存设置' }}</button>
      </div>
    </div>
  </form>
</template>

<style scoped>
.experience summary { cursor: pointer; }
.experience summary svg { display: block; }
.experience[open] summary svg { transform: rotate(180deg); }
.experience .mf-block { padding-top: 0; }
.experience input[type=number] { max-width: 110px; }
</style>
