/** Exercise the actual Vue setup handlers without a browser, persistent storage or a live host. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { createSSRApp, h } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { key } from '../desk.ts'

const url = new URL('./CopySheet.vue',import.meta.url)
const hooks = registerHooks({ load(id,context,next) {
  if (id===url.href || id===new URL('./RetentionEditor.vue',url).href) {
    const { descriptor } = parse(readFileSync(new URL(id),'utf8'))
    const script = compileScript(descriptor,{id:id===url.href?'copy-sheet':'retention-editor'})
    return {shortCircuit:true,format:'module-typescript',source:'const window = {clearTimeout};\n'+script.content}
  }
  if (id===new URL('../components/Sheet.vue',url).href) {
    return {shortCircuit:true,format:'module',source:'export default {}'}
  }
  return next(id,context)
} })
const Sheet = await import(url).then(module=>module.default).finally(()=>hooks.deregister())

const scope = {conversationId:'group',taskId:'task',actorId:'actor'}
const target = {id:'copy',version:'v1'}
const ref = {...target,accountId:'owner',actorId:'actor',taskId:'bound-task',sync:'text',
  sourceId:'source',source:'tool',range:{unit:'line',from:2,to:5}}
const plan = {...target,sourceId:ref.sourceId,from:2,to:5,token:'current'}

async function open(options={}) {
  let view
  const calls = [], notices = []
  const app = createSSRApp({setup(){
    view = Sheet.setup({context:{scope,account:'owner'}},{expose(){},emit(){}})
    return ()=>h('div')
  }})
  app.provide(key,{notify:message=>notices.push(message),command:async (action,input)=>{
    calls.push({action,input})
    if (action==='temporary.page') return {items:[]}
    if (action==='temporary.read') return {ref,status:'local',coverage:'complete',text:'虚构摘录',...options.detail}
    if (action==='control.previewTemporaryRemoval') return {...plan,...options.plan}
    if (action==='control.removeTemporary') return options.remove()
    throw new Error('Unexpected action '+action)
  }})
  await renderToString(app)
  await view.read(ref)
  return {view,calls,notices}
}

test('仅对完整、可读的工作区摘录预览移除，核对原行号、版本和来源',async ()=>{
  for (const detail of [{status:'revoked'},{coverage:'partial'},{text:''},
    {ref:{...ref,source:'text'}},{ref:{...ref,sync:'local'}}]) {
    const {view,calls} = await open({detail})
    await view.previewRemoval()
    assert.equal(calls.length,1)
  }
  for (const changed of [{id:'other'},{sourceId:'other'},{version:'v2'},{from:1},{to:6},{token:''}]) {
    const {view,calls} = await open({plan:changed})
    await view.previewRemoval()
    assert.equal(view.removal.value,undefined)
    assert.match(view.error.value,/重新核对/)
    assert.equal(calls.length,2)
  }
})

test('核对范围变化不预览，取消后重置确认，重复提交仅发送一次并刷新列表',async ()=>{
  const pending = Promise.withResolvers()
  const {view,calls,notices} = await open({remove:()=>pending.promise})
  view.from.value = 1
  await view.previewRemoval()
  assert.equal(calls.length,1)
  view.from.value = 2
  await view.previewRemoval()
  assert.deepEqual(calls.at(-1),{action:'control.previewTemporaryRemoval',input:{...scope,...target}})
  view.approveRemoval.value = true
  view.cancelRemoval()
  await view.previewRemoval()
  assert.equal(view.approveRemoval.value,false)
  await view.removeCopy()
  assert.equal(calls.length,3)
  view.approveRemoval.value = true
  const running = view.removeCopy()
  await view.removeCopy()
  assert.equal(view.detail.value,undefined)
  assert.equal(view.removal.value,undefined)
  assert.equal(calls.length,4)
  const {requestId,...input} = calls.at(-1).input
  assert.ok(requestId)
  assert.deepEqual(input,{...scope,...target,confirmed:true,token:plan.token})
  pending.resolve({...target,removed:true})
  await running
  assert.equal(calls.at(-1).action,'temporary.page')
  assert.match(notices[0],/离线设备待同步/)
})

test('移除回执丢失或与摘录不符，清空旧详情，不宣称成功，不重发',async ()=>{
  for (const remove of [()=>{throw new Error('回执丢失')},()=>({...target,version:'v2',removed:true})]) {
    const {view,calls,notices} = await open({remove})
    await view.previewRemoval()
    view.approveRemoval.value = true
    await view.removeCopy()
    await view.removeCopy()
    assert.equal(view.detail.value,undefined)
    assert.equal(view.mode.value,'list')
    assert.match(view.error.value,/刷新副本列表/)
    assert.deepEqual(notices,[])
    await view.list()
    assert.equal(calls.filter(item=>item.action==='control.removeTemporary').length,1)
  }
})
