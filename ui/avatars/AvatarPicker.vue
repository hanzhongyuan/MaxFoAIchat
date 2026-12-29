<script setup lang="ts">
import { computed, ref, shallowRef, watch, onBeforeUnmount } from 'vue'
import { Check, ImagePlus, Pencil, RotateCcw, Upload } from 'lucide-vue-next'
import { avatarGroups, photoPrefix, photoSize } from '../../src/shared/agent-avatars.ts'
import { isSpecialistTemplate } from '../../src/shared/template-groups.ts'
import type { Agent } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText } from '../host.ts'
import Face from '../components/Face.vue'
import Sheet from '../components/Sheet.vue'
import { collection, defaultPortrait, groupFor, items, portraits } from './catalog.ts'
import { portraitUrl } from './illustrate.ts'

const props = defineProps<{agent:Agent,compact?:boolean}>()
const {command,notify,state}=useDesk()
const opened=ref(false)
const pending=ref(false)
const decoding=ref(false)
const imageError=ref('')
const saveError=ref('')
const libraries=[
  {title:'常用',keys:avatarGroups.filter(key=>key!=='manager'&&!isSpecialistTemplate(key))},
  {title:'专业',keys:avatarGroups.filter(isSpecialistTemplate)},
  {title:'群管理员',keys:avatarGroups.filter(key=>key==='manager')},
]
const series=ref(groupFor(props.agent))
const options=computed(()=>items.filter(item=>item.group===series.value))
const selection=ref<string|null>(null)
const primary=computed(()=>defaultPortrait(props.agent))
const selectedId=computed(()=>selection.value??primary.value)
const fileInput=ref<HTMLInputElement>()
const file=shallowRef<ImageBitmap>()
const zoom=ref(1), left=ref(.5), top=ref(.5)
const busy=computed(()=>pending.value||decoding.value)
const square=computed(()=>file.value ? Math.min(file.value.width,file.value.height)/zoom.value : 0)
const draft=computed(()=>{
  const pic=file.value
  if(!pic) return selectedId.value.startsWith(photoPrefix) ? selectedId.value : portraitUrl(selectedId.value)
  const canvas=document.createElement('canvas')
  canvas.width=canvas.height=photoSize
  const c=canvas.getContext('2d',{alpha:false})
  if(!c) return ''
  const size=square.value
  c.fillStyle='#ffffff'
  c.fillRect(0,0,photoSize,photoSize)
  c.imageSmoothingQuality='high'
  c.drawImage(pic,(pic.width-size)*left.value,(pic.height-size)*top.value,size,size,0,0,photoSize,photoSize)
  for(const quality of [.90,.78,.62,.45]){
    const url=canvas.toDataURL('image/webp',quality)
    if(url.startsWith(photoPrefix) && url.length<=65536) return url
  }
  return ''
})
const canSave=computed(()=>!busy.value&&!imageError.value&&!!draft.value)
const name=computed(()=>file.value||selectedId.value.startsWith(photoPrefix)?'自定义头像':portraits.get(selectedId.value)?.label)
let revision=0
function resetCrop(){
  file.value?.close()
  file.value=undefined
  zoom.value=1
  left.value=top.value=.5
}
function choose(id:string|null){
  resetCrop()
  imageError.value=saveError.value=''
  selection.value=id
  if(!id) series.value=groupFor(props.agent)
}
function start(){
  choose(props.agent.avatar??null)
  series.value=portraits.get(selectedId.value)?.group??groupFor(props.agent)
  opened.value=true
}
function close(){
  revision++
  resetCrop()
  selection.value=null
  decoding.value=false
  opened.value=false
}
watch(()=>props.agent.id,close)
onBeforeUnmount(close)
async function upload(event:Event){
  const field=event.target as HTMLInputElement
  const source=field.files?.[0]
  field.value=''
  if (!source||busy.value) return
  imageError.value=saveError.value=''
  if(!['image/png','image/jpeg','image/webp'].includes(source.type)||source.size>8*1024*1024){
    imageError.value='请选择不超过 8 MB 的 PNG、JPEG 或 WebP 图片'
    return
  }
  decoding.value=true
  const ticket=++revision
  try{
    const bitmap=await createImageBitmap(source)
    if(ticket!==revision){bitmap.close(); return}
    if(bitmap.width*bitmap.height>32_000_000){bitmap.close();imageError.value='图片分辨率过高，请缩小到 3200 万像素以内';return}
    resetCrop()
    file.value=bitmap
  }catch{ if(ticket===revision) imageError.value='无法读取图片，请换一张再试' }
  finally{if(ticket===revision) decoding.value=false}
}
async function save(){
  if(!canSave.value) return
  const ticket=revision
  pending.value=true
  saveError.value=''
  try {
    await command('agent.avatar',{agentId:props.agent.id,avatar:file.value?draft.value:selection.value})
    if(ticket===revision){close();notify('已更新本机头像')}
  }catch(e){ if(ticket===revision) saveError.value=errorText(e) }
  finally{pending.value=false}
}
</script>

<template>
  <button v-if="compact" type="button" class="manager-edit" title="更换管理员头像" aria-label="更换管理员头像" @click="start">
    <Face :name="agent.name" kind="manager" :seed="agent.id" :size="27"/><Pencil :size="13"/>
  </button>
  <button v-else type="button" class="m-btn" @click="start"><ImagePlus :size="16"/>更换头像</button>
  <Teleport v-if="opened" to="body">
    <Sheet title="更换头像" :width="536" :busy="pending" @close="close">
      <div class="m-form">
        <div class="preview m-row">
          <img v-if="draft" :src="draft" class="big" alt="新头像预览"/>
          <div class="m-grow">
            <h3 class="m-clip">{{ agent.name }}</h3>
            <p class="m-muted">{{ name }}{{ !file && !selection ? ' · 默认' : '' }}</p>
            <button class="m-text" type="button" :disabled="busy" @click="choose(null)"><RotateCcw :size="14"/>恢复默认</button>
          </div>
          <div v-if="draft" class="sizes"><img :src="draft" width="36" alt="消息头像"/><img :src="draft" width="27" alt="成员头像"/></div>
        </div>
        <div v-if="file" class="crop">
          <label>缩放<input type="range" min="1" max="4" step=".01" v-model.number="zoom" :disabled="pending"/></label>
          <label v-if="file.width>square">水平位置<input type="range" min="0" max="1" step=".005" v-model.number="left" :disabled="pending"/></label>
          <label v-if="file.height>square">垂直位置<input type="range" min="0" max="1" step=".005" v-model.number="top" :disabled="pending"/></label>
          <p v-if="!draft" class="m-error">无法生成头像，请更换图片或使用内置头像。</p>
        </div>
        <label class="m-label">头像库
          <select class="m-input" v-model="series" :disabled="busy">
            <optgroup v-for="library in libraries" :key="library.title" :label="library.title">
              <option v-for="key in library.keys" :key="key" :value="key">{{ collection[key].name }} · {{ collection[key].role }}</option>
            </optgroup>
          </select>
        </label>
        <div class="choices">
          <button type="button" v-for="item in options" :key="item.id" :aria-label="item.label" :title="item.label"
            :aria-pressed="!file && selectedId===item.id" :disabled="busy" @click="choose(item.id)">
            <img :src="portraitUrl(item.id)" alt=""/>
            <Check v-if="!file && selectedId===item.id" :size="18"/>
          </button>
        </div>
        <div>
          <input ref="fileInput" type="file" hidden accept="image/png,image/jpeg,image/webp" @change="upload"/>
          <button class="m-btn" type="button" :disabled="busy" @click="fileInput?.click()">
            <Upload :size="15"/>{{ decoding?'读取中…':'上传自定义图片' }}
          </button>
          <p class="m-muted hint">支持 PNG、JPEG、WebP，最大 8 MB。{{ state.standalone===true ? '头像仅保存在本机。' : '头像只对当前账号在本机生效。' }}</p>
        </div>
        <p v-if="imageError || saveError" class="m-error" role="alert">{{ imageError || saveError }}</p>
      </div>
      <template #footer><div class="m-end">
        <button type="button" class="m-btn" :disabled="pending" @click="close">取消</button>
        <button type="button" class="m-primary" :disabled="!canSave" @click="save">保存头像</button>
      </div></template>
    </Sheet>
  </Teleport>
</template>

<style scoped>
.manager-edit { display:flex; position:relative; flex:none; }
.manager-edit svg, .choices svg { position:absolute; right:-2px; bottom:-2px; padding:2px; color:white; background:var(--accent); border-radius:50%; box-shadow:0 0 0 2px white }
.preview { background:var(--soft); padding:15px; border-radius:16px; gap:15px }
.preview img, .choices img { display:block; border-radius:31% }
.big { width:94px; height:94px }
.sizes { display:flex; align-items:center; gap:10px }
.preview h3 { font-size:18px; margin-bottom:3px }
.preview .m-text { margin:5px 0 0 -4px }
.choices { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:13px; padding:3px }
.choices button { position:relative; border-radius:31% }
.choices img { width:100%; aspect-ratio:1 }
.choices button[aria-pressed=true] { box-shadow:0 0 0 3px white, 0 0 0 5px var(--accent) }
.choices button:hover { filter:brightness(.95) }
.hint { margin-top:8px; font-size:12px }
.crop label { display:grid; grid-template-columns:64px 1fr; font-size:13px; margin:5px 0 }
.crop input { width:100%; min-width:0; accent-color:var(--accent) }
@media(max-width:430px){.choices {gap:10px}.sizes {display:none}.big {width:76px;height:76px}.preview {padding:12px;gap:10px}}
</style>
