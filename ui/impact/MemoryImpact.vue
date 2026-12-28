<script setup lang="ts">
import { computed } from 'vue'
import { ChevronRight } from 'lucide-vue-next'
import type { ProjectView, TaskView } from '../../src/shared/api.ts'

const props=defineProps<{task:TaskView,project:ProjectView,navigable:boolean}>()
const emit=defineEmits<{select:[id:string]}>()
const impact=computed(()=>props.task.impact)
const diff=computed(()=>props.task.revisionDiff)
const changes={added:'新增',updated:'修订',removed:'删除'}
const evidence={text:'文字线索',reference:'正文标注来源',section:'章节引用'}
const sources=computed(()=>new Map(impact.value?.changes.map((change,i)=>[change.id,i+1])))
const upstream=computed(()=>impact.value?.upstream.map(id=>props.project.tasks.find(t=>t.id===id)))
</script>

<template>
  <details v-if="impact" class="impact">
    <summary>
      <ChevronRight :size="15"/>记忆变更与重验
      <span class="m-tag">{{ impact.coverage==='whole'?'整份复核':impact.locations.length+' 条定位线索' }}</span>
    </summary>
    <div class="review">
      <p class="m-wrap" :class="{'m-tip':impact.coverage==='whole'}">{{ impact.reason }}</p>
      <section v-if="upstream?.length" aria-label="联查前置任务">
        <h4>联查前置任务</h4>
        <template v-for="(prior,i) in upstream" :key="impact.upstream[i]">
          <button v-if="prior && navigable" type="button" class="m-text" @click="emit('select',prior.id)">
            <span class="m-wrap">{{ prior.title }}{{ prior.version?' · '+prior.version:'' }}</span><ChevronRight :size="14"/>
          </button>
          <p v-else class="m-wrap">{{ prior?.title ?? '前置任务待核实' }} {{ prior?.version }}</p>
        </template>
      </section>
      <section v-if="impact.locations.length" aria-label="需复核的位置">
        <h4>需复核的位置 · {{ task.version }}</h4>
        <p class="m-muted">行号对应此版正文。引用和文字匹配仅供定位，请对照来源判断是否需要修改。</p>
        <article v-for="(loc,i) in impact.locations" :key="i">
          <div class="m-row">
            <strong class="m-wrap">{{ loc.label }} · 第 {{ loc.line }} 行</strong>
            <span class="m-tag">{{ evidence[loc.evidence] }}</span>
            <span class="m-muted">{{ sources.has(loc.sourceId)?'记忆 '+sources.get(loc.sourceId):'来源待核实' }}</span>
          </div>
          <p class="m-wrap">{{ loc.excerpt }}</p>
        </article>
      </section>
      <section aria-label="可核对的记忆版本">
        <h4>可核对的记忆版本</h4>
        <p v-if="!impact.changes.length" class="m-muted">暂无可核对的版本明细，请核实项目依据。</p>
        <article v-for="(change,i) in impact.changes" :key="change.id">
          <strong>记忆 {{ i+1 }} · {{ changes[change.kind] }}</strong>
          <p v-if="change.kind==='removed'" class="m-muted">{{ change.from?'原第 '+change.from+' 版':'记忆' }}已删除，无法核对原文。</p>
          <template v-else>
            <p v-if="change.from" class="m-muted m-wrap">变更前 · 第 {{ change.from }} 版 · {{ change.before || '暂无可见摘录' }}</p>
            <p v-if="change.to" class="m-wrap">当前 · 第 {{ change.to }} 版 · {{ change.after || '暂无可见摘录' }}</p>
          </template>
        </article>
      </section>
      <p v-if="impact.reaccept" class="m-muted">可保留核实无误的内容。提交后须重新验收。</p>
    </div>
  </details>
  <details v-if="diff" class="impact">
    <summary>
      <ChevronRight :size="15"/>修订前后对照
      <span class="m-tag versions">{{ diff.beforeVersion }} → {{ diff.afterVersion }}</span>
    </summary>
    <div class="review">
      <section v-if="diff.changed.length" aria-label="实际改动">
        <h4>实际改动</h4>
        <p v-for="(part,i) in diff.changed" :key="i" class="m-wrap">{{ part }}</p>
      </section>
      <p v-else>两版正文相同</p>
      <p v-if="diff.unchanged" class="m-muted">保留原文 {{ diff.unchanged }} 处，按章节或段落比较。</p>
    </div>
  </details>
</template>

<style scoped>
.impact { border:1px solid var(--line); border-radius:10px; font-size:13px; }
summary { display:flex; align-items:center; gap:6px; cursor:pointer; color:var(--accent-hover); padding:10px; font-weight:500; }
summary .m-tag { margin-left:auto; background:#fff1d9; color:#815616; }
summary .versions { background:var(--soft); color:var(--ink); }
.impact[open] summary svg { transform:rotate(90deg); }
.review,section,article { display:grid; grid-template-columns:minmax(0,1fr); }
.review { gap:14px; padding:0 12px 12px; }
section { gap:6px; }
article { background:var(--soft); padding:9px 11px; border-radius:7px; gap:4px; }
.m-row { flex-wrap:wrap; gap:5px 8px; }
.m-text { justify-self:start; text-align:left; max-width:100%; }
</style>
