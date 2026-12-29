<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { ArrowRight, CornerDownRight, GitBranch } from 'lucide-vue-next'
import { partFlows, taskFlows } from './flows.ts'

const props = defineProps<{ name: string }>()
const emit = defineEmits<{ select: [name: string] }>()
const heading = ref<HTMLElement>()
const showTask = ref(false)
const tasks = Object.entries(taskFlows)
const taskKey = ref(tasks[0][0])
const task = computed(() => taskFlows[taskKey.value])
const part = computed(() => partFlows[props.name])
const related = computed(() => tasks.filter(([, row]) => row[2].some(step => step[2].includes(props.name))))

watch(() => props.name, () => { showTask.value = false })
function openTask(key: string) {
  taskKey.value = key
  showTask.value = true
  void nextTick(() => heading.value?.scrollIntoView({ block: 'start' }))
}
function openPart(name: string) {
  showTask.value = false
  emit('select', name)
  void nextTick(() => heading.value?.scrollIntoView({ block: 'start' }))
}
</script>

<template>
  <section ref="heading" class="flow-map" aria-label="内置实现流程图">
    <div class="mode" role="group" aria-label="流程类型">
      <button type="button" class="mf-btn" :aria-pressed="!showTask" @click="showTask=false">部件内部</button>
      <button type="button" class="mf-btn" :aria-pressed="showTask" @click="showTask=true">任务执行</button>
      <span class="mf-note">内置实现</span>
    </div>

    <template v-if="showTask">
      <label class="choose">任务类型
        <select v-model="taskKey">
          <option v-for="[key, row] in tasks" :key="key" :value="key">{{ row[0] }}</option>
        </select>
      </label>
      <p class="mf-note" aria-live="polite">{{ task[1] }}</p>
      <ol class="route" :aria-label="task[0] + '执行流程'">
        <li v-for="([title, text, names, , branch], index) in task[2]" :key="index">
          <div class="stage" :class="{ matched: names.includes(name) }">
            <span class="mark">{{ index + 1 }}</span>
            <div class="step-body">
              <strong>{{ title }}</strong>
              <p>{{ text }}</p>
              <div v-if="names.length" class="links">
                <button v-for="item in names" :key="item" type="button"
                        :aria-current="item===name?'true':undefined" :title="item" @click="openPart(item)">
                  {{ partFlows[item]?.[0] ?? item }}<ArrowRight :size="13" aria-hidden="true"/>
                </button>
              </div>
            </div>
          </div>
          <aside v-if="branch"><CornerDownRight :size="15" aria-hidden="true"/>{{ branch }}</aside>
        </li>
      </ol>
    </template>

    <template v-else-if="part">
      <ol class="route compact" :aria-label="part[0] + '内部流程'">
        <li v-for="(step, index) in part[3]" :key="index">
          <div class="stage">
            <span class="mark">{{ index + 1 }}</span><span>{{ step }}</span>
          </div>
        </li>
      </ol>
      <p class="note"><GitBranch :size="16" aria-hidden="true"/>{{ part[4] }}</p>
      <div v-if="related.length" class="links" aria-label="关联任务">
        <span class="mf-note">关联任务</span>
        <button v-for="[key, row] in related" :key="key" type="button" @click="openTask(key)">
          {{ row[0] }}<ArrowRight :size="13" aria-hidden="true"/>
        </button>
      </div>
      <p class="source">内置源码 <code>{{ part[2] }}</code></p>
    </template>
    <p v-else class="mf-note">此部件暂无流程图。</p>
  </section>
</template>

<style scoped>
.flow-map {
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px;
  container-type: inline-size; min-width: 0; overflow-wrap: anywhere; scroll-margin-top: 12px;
}
.mode, .links { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
.mode .mf-note { margin-left: auto; }
.choose { font-size: 13px; }
.route {
  --spacing: 22px; --line-x: 22px; --wire: #7eb2aa;
  display: grid; gap: var(--spacing); list-style: none; margin: 0; padding: 0;
}
.route.compact { --spacing: 17px; }
.route li { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; align-items: center; }
.stage {
  display: flex; align-items: flex-start; gap: 10px; position: relative;
  background: white; border: 1px solid var(--line); border-radius: 10px; padding: 12px;
}
.compact .stage { padding-block: 8px; align-items: center; }
.compact li:first-child .stage, .compact li:last-child .stage, .stage.matched {
  border-color: #b5dad5; background: #f4fbf9;
}
.mark {
  display: grid; place-items: center; flex: none; width: 21px; height: 21px;
  font-size: 12px; font-variant-numeric: tabular-nums; font-weight: 600;
  border-radius: 50%; background: var(--tint); color: var(--accent-hover);
}
.compact li:first-child .mark, .compact li:last-child .mark, .matched .mark { background: var(--accent); color: white; }
li + li .stage::before, li + li .stage::after {
  position: absolute; content: ""; left: var(--line-x); bottom: 100%; background: var(--wire);
}
li + li .stage::before { height: var(--spacing); width: 1.5px; }
li + li .stage::after { width: 9px; height: 6px; margin-left: -4px; clip-path: polygon(0 0,100% 0,50% 100%); }
.step-body { min-width: 0; display: grid; gap: 5px; }
.step-body p { color: #53666c; font-size: 13px; }
.note, aside {
  display: flex; gap: 7px; align-items: flex-start; padding: 9px 11px; font-size: 13px;
  line-height: 1.65; border-radius: 8px; color: #805120; background: #fff7e9;
}
.note svg, aside svg { margin-top: 3px; }
aside { margin-left: 35px; border-radius: 0 0 8px 8px; }
.links button {
  display: inline-flex; gap: 5px; align-items: center; font-size: 12px;
  text-align: left; color: var(--accent-hover); padding: 5px 8px; background: var(--soft); border-radius: 6px;
}
.links button:hover, .links button[aria-current] { background: var(--tint); text-decoration: underline; }
.source { color: var(--muted); font-size: 12px; user-select: text; }
.source code { font-size: inherit; }
@container (min-width: 520px) {
  .route li:has(aside) { grid-template-columns: minmax(0, 1fr) 30%; gap: 22px; }
  aside { position: relative; margin-left: 0; border-radius: 8px; }
  aside::before {
    content: ""; position: absolute; left: -22px; width: 22px; top: 50%; border-top: 1px dashed #bd8c54;
  }
}
@media (pointer: coarse) { .links button { min-height: 42px; } }
</style>
