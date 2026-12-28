<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { Folder, RefreshCw } from 'lucide-vue-next'
import type { BackupRestoreItem, BackupRestorePlan, BackupRestoreRename } from '../../src/shared/backup-restore.ts'
import type { FeatureProps } from '../features/actions.ts'
import { fileSize } from '../view.ts'
import Sheet from '../components/Sheet.vue'

const props = defineProps<FeatureProps>()
defineEmits<{ close:[] }>()
const statuses = [
  {key:'conflict', label:'文件冲突'},
  {key:'failed', label:'未能恢复'},
  {key:'missing', label:'待补齐'},
  {key:'restored', label:'已恢复到本机'},
  {key:'newer', label:'已保留本机新版'},
  {key:'same', label:'本机已有同版'},
] as const
const busy = ref(false)
const error = ref('')
const plan = shallowRef<BackupRestorePlan>()
const names = ref<Record<string,string>>(Object.create(null))
const unsuccessful = shallowRef(new Map<string,string>())
const groups = computed(()=>statuses.map(group=>({
  ...group, items:plan.value?.items.filter(item=>item.status===group.key) ?? [],
})).filter(group=>group.items.length))

function suffix(name:string) {
  const dot = name.lastIndexOf('.')
  return dot>0 ? name.slice(dot).toLowerCase() : ''
}
// The host checks SHA-256 versions against the original backup. No project revision is inferred.
function versionLabel(version:string) {
  return /^[a-f0-9]{64}$/.test(version) ? 'SHA-256' : '备份版本'
}
const key = (name:string)=>name.normalize('NFC').toUpperCase()
const selection = computed(()=>{
  const items = plan.value?.items ?? []
  const occupied = new Set(items.map(item=>key(item.destination ?? item.name)))
  const renames: BackupRestoreRename[] = []
  const issues = new Map<string,string>()
  let count = 0
  for (const item of items) {
    if (item.status==='missing' || item.status==='failed') count++
    const name = names.value[item.id]
    if (item.status!=='conflict' || !name) continue
    if (!name.trim() || /[\\/:*?"<>|\p{Cc}\p{Cf}]|[. ]$/u.test(name) || suffix(name)!==suffix(item.name)) {
      issues.set(item.id,'请只填写文件名，并保留原后缀。')
    } else if (occupied.has(key(name))) {
      issues.set(item.id,'清单中已有这个名称，请换个文件名。')
    } else {
      occupied.add(key(name))
      renames.push({id:item.id,name})
    }
  }
  return {renames,issues,count:count+renames.length}
})

function valid(item:BackupRestoreItem) {
  return [item?.id,item?.name,item?.version].every(s=>typeof s==='string' && s) &&
    Number.isSafeInteger(item.size) && item.size>=0 && statuses.some(s=>s.key===item.status) &&
    (item.destination===undefined || typeof item.destination==='string' && !!item.destination) &&
    (item.reviewLinks===undefined || typeof item.reviewLinks==='boolean')
}
let disposed = false
onBeforeUnmount(()=>{ disposed = true })
onMounted(()=>run(false))
async function run(apply:boolean) {
  const prior = plan.value
  const {renames,issues,count} = selection.value
  if (busy.value || !props.state.online || !props.state.session || props.state.session.locked ||
      (apply && (!prior || issues.size || !count))) return
  busy.value = true
  error.value = ''
  if (!apply) plan.value = undefined
  unsuccessful.value = new Map()
  try {
    const result = await (apply
      ? props.command('restore.apply',{planId:prior!.planId,confirmed:true,renames})
      : props.command('restore.preview',{})) as BackupRestorePlan
    if (disposed) return
    const session = props.state.session
    if (!session || result?.accountId!==session.accountId || result.deviceId!==session.deviceId ||
        typeof result.planId!=='string' || !result.planId || typeof result.directory!=='string' || !result.directory ||
        typeof result.partial!=='boolean' || !Array.isArray(result.items) || !result.items.every(valid) ||
        new Set(result.items.map(item=>item.id)).size!==result.items.length) throw new Error()
    if (apply && prior) {
      const originals = new Map(prior.items.map(item=>[item.id,item]))
      if (result.directory!==prior.directory || (!result.partial && result.items.length!==originals.size) ||
          result.items.some(item=>{
        const original = originals.get(item.id)
        return original?.name!==item.name || original.version!==item.version || original.size!==item.size
      })) throw new Error()
      for (const item of result.items) {
        if (item.status==='conflict' && names.value[item.id]) unsuccessful.value.set(item.id,names.value[item.id])
      }
    }
    plan.value = result
    names.value = Object.create(null)
  } catch {
    if (disposed) return
    // A lost reply may follow a successful write. Only a fresh preview can resolve that uncertainty.
    plan.value = undefined
    names.value = Object.create(null)
    error.value = apply ? '未能核实写入结果，请重新预览本机文件。' : '暂时无法预览，请检查工作区和设备权限后重试。'
  } finally { busy.value = false }
}
</script>

<template>
  <Sheet title="批量恢复成果备份" :width="580" :busy="busy && !!plan" @close="$emit('close')">
    <div class="m-form">
      <p v-if="error" class="m-error" role="alert">{{ error }}</p>
      <p v-else-if="!plan" class="mf-note" role="status">正在核对本机文件…</p>
      <template v-else>
        <div>
          <p class="m-row directory"><Folder :size="17"/><bdi>{{ plan.directory }}</bdi></p>
          <p class="mf-caption">仅列出可用备份。<strong>最新交付可能尚未备份</strong>，请先核对原交付记录。</p>
          <p class="mf-note">确认后只补缺项，不覆盖本机文件。</p>
        </div>
        <p v-if="plan.partial" class="m-tip" role="status">部分备份无法核实或恢复。已撤回或无权访问的文件会跳过。</p>
        <p v-if="!plan.items.length" class="mf-note">暂无可恢复的成果备份。</p>
        <section v-for="group in groups" :key="group.key" :aria-label="group.label">
          <h3 class="m-row">{{ group.label }} <span class="m-muted">{{ group.items.length }} 项</span></h3>
          <p v-if="group.key==='conflict'" class="mf-caption">留空跳过。要另存副本，请填写新文件名并保留原后缀。</p>
          <p v-if="group.key==='failed'" class="mf-caption">请检查连接和本机目录，再次确认即可重试。</p>
          <article v-for="item in group.items" :key="item.id">
            <strong><bdi>{{ item.name }}</bdi></strong>
            <details>
              <summary>{{ versionLabel(item.version) }} {{ item.version.length>16 ? item.version.slice(0,12)+'…' : item.version }} · {{ fileSize(item.size) }}</summary>
              <code>{{ item.version }}</code>
            </details>
            <p v-if="item.destination" class="mf-note">另存为 <bdi>{{ item.destination }}</bdi></p>
            <p v-if="item.reviewLinks" class="mf-note">请核对引用原文件名的链接。</p>
            <template v-if="group.key==='conflict'">
              <p v-if="unsuccessful.has(item.id)" class="mf-note">未能另存为 <bdi>{{ unsuccessful.get(item.id) }}</bdi>，请核对后重试。</p>
              <input v-model="names[item.id]" :aria-label="item.name+' 的新文件名'" :disabled="busy"
                :aria-description="versionLabel(item.version)+' '+item.version"
                :aria-invalid="selection.issues.has(item.id)" maxlength="255" autocomplete="off" spellcheck="false"
                placeholder="新文件名（可选）">
              <p v-if="selection.issues.has(item.id)" role="alert">{{ selection.issues.get(item.id) }}</p>
            </template>
          </article>
        </section>
      </template>
    </div>
    <template #footer>
      <div class="mf-line">
        <button type="button" class="mf-link" :disabled="busy" @click="run(false)"><RefreshCw :size="15"/>重新预览</button>
        <button v-if="plan && (selection.count || selection.issues.size)" type="button" class="mf-btn primary"
          :disabled="busy || !!selection.issues.size"
          @click="run(true)">{{ busy ? '正在恢复…' : selection.count ? '确认恢复 '+selection.count+' 项' : '确认恢复' }}</button>
        <button v-else-if="plan" type="button" class="mf-btn" @click="$emit('close')">返回成果备份</button>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.m-form { gap:14px; overflow-wrap:anywhere; }
.directory { padding:9px 12px; background:var(--soft); border-radius:8px; font-size:13px; user-select:all; }
.directory svg, summary { color:var(--accent-hover); }
.mf-caption { margin-top:6px; }
article { padding:8px 0; }
article + article { border-top:1px solid var(--line); }
details { font-size:13px; }
summary { cursor:pointer; padding:2px 0; }
code { user-select:all; }
input { margin-top:6px; }
input + p { color:var(--danger); font-size:13px; }
</style>
