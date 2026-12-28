<script setup lang="ts">
import { computed } from 'vue'
import { Archive, ArchiveRestore, Copy, History, Pencil, Play } from 'lucide-vue-next'
import type { AppState, SkillDetail } from '../../src/shared/api.ts'
import { scopeName, sourceNames, type Change, type Revision } from './index.ts'

const props = defineProps<{ state:AppState, skill:SkillDetail, disabled:boolean }>()
const emit = defineEmits<{ edit:[], change:[action:Change, target:Revision], view:[revision:number] }>()
const history = computed(() => props.skill.history.toSorted((a,b) => b.revision - a.revision))
const current = computed(() => history.value.find(item => item.revision === props.skill.revision)!)
const latest = computed(() => history.value[0].revision === props.skill.revision)
const source = computed(() => {
  const origin = props.skill.copiedFrom
  if (origin) {
    const original = props.state.skills.find(row => row.id === origin.skillId)
    return '复制自' + (original ? '《' + original.name + '》' : '原技能') + ' v' + origin.revision
  }
  return sourceNames[props.skill.source]
})
</script>

<template>
  <div class="mf-form">
    <div class="mf-line">
      <h3>{{ skill.name }} <span class="mf-note">{{ skill.version }}</span></h3>
      <span class="mf-chip" :class="{amber:skill.status !== '已启用'}">{{ skill.status }}</span>
    </div>
    <p class="mf-note">{{ scopeName(state,skill) }} · {{ source }}
      <template v-if="skill.activeRevision && skill.activeRevision !== skill.revision"> · 选用 v{{ skill.activeRevision }}</template>
    </p>
    <p class="mf-text">{{ skill.description }}</p>
    <div v-if="skill.origin" class="mf-note skill-source">
      <p>参考 {{ skill.origin.source }} · {{ skill.origin.name }} · 版本 <span :title="skill.origin.version">{{ skill.origin.version.slice(0,12) }}</span></p>
      <p v-if="skill.origin.url">{{ skill.origin.url }}</p>
      <p v-if="skill.origin.license">许可说明 {{ skill.origin.license }}</p>
    </div>
    <div class="mf-controls skill-actions">
      <button v-if="!latest" class="mf-btn" :disabled="disabled" @click="emit('view',history[0].revision)">返回最新版</button>
      <button v-if="skill.canEdit" class="mf-btn" :disabled="disabled" @click="emit('edit')"><Pencil :size="14" />起草新版</button>
      <button v-if="skill.canCopy" class="mf-btn" :disabled="disabled" @click="emit('change','copy',current)"><Copy :size="14" />复制技能</button>
      <button v-if="skill.canArchive" class="mf-link" :disabled="disabled" @click="emit('change','archive',current)">
        <component :is="skill.archived ? ArchiveRestore : Archive" :size="15" />
        {{ skill.archived ? '恢复技能' : '归档技能' }}
      </button>
    </div>
  </div>
  <div class="mf-box">
    <div class="mf-block">
      <h4>操作步骤</h4>
      <p class="mf-text">{{ skill.instructions }}</p>
      <p v-if="skill.tools.length" class="mf-note">需要工具 {{ skill.tools.join('、') }}。调用时仍需核对任务权限。</p>
      <p v-if="skill.source === 'learned'" class="mf-note">智能体根据经验维护此技能。<template v-if="skill.canCopy">需要自行调整时，可先复制。</template></p>
    </div>
    <div class="mf-block">
      <div class="mf-line">
        <h4>试跑验证</h4>
        <button v-if="skill.canTrial" class="mf-btn primary" :disabled="disabled || !state.online" @click="emit('change','trial',current)">
          <Play :size="14" />{{ skill.status === '试跑未完成' ? '重新试跑并启用' : '试跑并启用' }}
        </button>
      </div>
      <div v-if="skill.sample || skill.expected" class="mf-columns">
        <div><p class="mf-note">试跑输入</p><p class="mf-preview">{{ skill.sample }}</p></div>
        <div><p class="mf-note">预期输出</p><p class="mf-preview">{{ skill.expected }}</p></div>
      </div>
      <div v-for="(check,index) in skill.checks" :key="index" class="mf-line">
        <p>{{ check.label }}</p>
        <span class="mf-chip" :class="{amber:!check.passed}">{{ check.passed === null ? '待验证' : check.passed ? '通过' : '未通过' }}</span>
      </div>
      <p v-if="skill.trialHint" class="mf-note">{{ skill.trialHint }}</p>
    </div>
  </div>
  <div>
    <h3 class="mf-controls mf-heading"><History :size="17" />版本记录</h3>
    <div class="mf-box">
      <div v-for="item in history" :key="item.revision" class="mf-row">
        <div class="mf-copy">
          <h4>v{{ item.revision }} · {{ item.name }} <span class="mf-note">{{ item.status }}</span></h4>
          <p v-if="item.retainedBy.length">{{ item.retainedBy.join(' · ') }}</p>
        </div>
        <div class="mf-controls skill-actions">
          <span v-if="item.revision === skill.revision" class="mf-note">正在查看</span>
          <button v-else-if="item.status !== '已清理'" class="mf-link" :aria-label="'查看 v' + item.revision"
                  :disabled="disabled" @click="emit('view',item.revision)">查看</button>
          <button v-if="item.canRollback" class="mf-link" :disabled="disabled" @click="emit('change','rollback',item)">
            {{ item.revision < (skill.activeRevision ?? skill.revision) ? '回退到' : '选用' }} v{{ item.revision }}
          </button>
          <button v-if="item.canPrune" class="mf-link danger" :disabled="disabled" @click="emit('change','prune',item)">
            清理 v{{ item.revision }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.skill-actions { flex-wrap: wrap; }
.skill-source { user-select: text; overflow-wrap: anywhere; }
.mf-preview { margin-top: 5px; font-size: 13px; }
</style>
