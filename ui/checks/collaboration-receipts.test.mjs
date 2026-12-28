/** Real Vue controls, offline Chromium and deliberately delayed host receipts. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const entry = `
  import {createApp, h, nextTick, ref, shallowRef} from 'vue'
  import {key} from '/ui/desk.ts'
  import Collaborations from '/ui/components/Collaborations.vue'
  import Sheet from '/ui/components/Sheet.vue'
  import '/ui/style.css'
  window.mount=async data=>{
    const showing=ref(true)
    const state=shallowRef(data)
    window.calls=[]
    window.refresh=async()=>{state.value=structuredClone(state.value);await nextTick()}
    const command=(action,input)=>new Promise((resolve,reject)=>{
      window.calls.push({action,input})
      window.release=error=>{
        delete window.release
        if(error)reject(new Error(error))
        else resolve()
      }
    })
    const app=createApp({render:()=>showing.value
      ?h(Sheet,{title:'共享协作',onClose:()=>{showing.value=false}},()=>h(Collaborations,{chat:state.value.conversations[0]}))
      :h('button',{onClick:()=>{showing.value=true}},'共享协作')})
    app.provide(key,{state,me:'me',command})
    app.mount('#app')
    await nextTick()
  }
`

let browser, script, style
before(async()=>{
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'collaboration-receipts',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}}
  })
  script=output.find(o=>o.type==='chunk').code
  style=output.find(o=>o.fileName.endsWith('.css')).source
  const executablePath=process.env.MAXFO_TEST_BROWSER
  const errors=[]
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try{browser=await chromium.launch({channel,executablePath,headless:true});return}
    catch(error){errors.push(error)}
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(()=>browser?.close())

async function panel(t,{grant=false,width=840}={}){
  const errors=[]
  const page=await browser.newPage({offline:true,viewport:{width,height:760},locale:'zh-CN',timezoneId:'Asia/Shanghai'})
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  page.setDefaultTimeout(5000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    if(route.request().url()==='http://localhost/')return route.fulfill({
      contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    errors.push(route.request().url())
    return route.abort()
  })
  await page.goto('http://localhost/')
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.waitForFunction(()=>!!window.mount)
  const room={id:'room',title:'资料核对',ownerId:'me',kind:'task',memberIds:['me'],agentIds:[],revision:1}
  const collaboration={id:'g1',taskId:'L0',agentId:'outside',requesterId:'me',ownerId:'peer',payerId:'me',conversationId:'room',
    status:'active',approvals:{},modelId:'sample',materialVersion:'v1',duration:'once',createdAt:Date.now(),expiresAt:Date.now()+86400000}
  await page.evaluate(data=>window.mount(data),{
    session:{accountId:'me',username:'组长',deviceId:'desk'},online:true,conversations:[room],projects:[{conversationId:room.id,tasks:[]}],
    agents:[{id:'outside',name:'校对助手',role:'校对',ownerId:'peer',ownerName:'小林',shared:true}],
    friends:[{accountId:'peer',username:'小林'}],collaborations:grant?[collaboration]:[],
    settings:{model:{provider:'demo',model:'sample',roles:['chat']}}
  })
  const button=name=>page.getByRole('button',{name,exact:true})
  const form=page.locator('form.application')
  const work=form.getByLabel('协作任务编号')
  const version=form.getByLabel('资料及版本')
  async function fill(id){
    await button('发起申请').click()
    await form.locator('select').first().selectOption('outside')
    await work.fill(id)
    await version.fill('资料-'+id)
    await form.getByLabel('付款方').selectOption('peer')
    await form.getByLabel('授权范围').selectOption('longTerm')
    await form.getByLabel('截止时间').fill('2099-05-12T10:00')
  }
  async function pressDisabled(control){
    assert.ok(await control.isDisabled())
    await control.scrollIntoViewIfNeeded()
    const box=await control.boundingBox()
    await page.mouse.click(box.x+box.width/2,box.y+box.height/2)
  }
  const calls=()=>page.evaluate(()=>window.calls)
  const release=error=>page.evaluate(reason=>window.release(reason),error)
  return {page,button,form,work,version,fill,pressDisabled,calls,release}
}

test('申请等待回执时不可取消、改写或重复提交，失败保留七个字段，重试沿用原申请号',async t=>{
  const {page,button,form,work,fill,pressDisabled,calls,release}=await panel(t,{width:320})
  await fill('L1')
  const fields=form.locator('input,select')
  const values=()=>fields.evaluateAll(items=>items.map(e=>e.value))
  const original=await values()
  assert.equal(original.length,7)
  await button('提交申请').click()
  await page.evaluate(()=>window.refresh())
  await pressDisabled(button('取消'))
  await pressDisabled(button('提交申请'))
  assert.equal(await fields.evaluateAll(items=>items.every(e=>e.matches(':disabled'))),true)
  assert.equal(await button('发起申请').count(),0)
  assert.match(await form.innerText(),/正在提交申请/)
  assert.equal((await calls()).length,1)
  await release('回执未到，请核对后重试')
  await page.getByRole('alert').waitFor()
  assert.deepEqual(await values(),original)
  assert.ok(await work.isEnabled()&&await button('取消').isEnabled())
  assert.doesNotMatch(await form.innerText(),/正在提交申请/)
  await button('提交申请').click()
  const [first,retry]=await calls()
  assert.ok(first.input.requestId)
  assert.deepEqual(first,retry)
  assert.equal(first.action,'collaboration.request')
  assert.equal(first.input.taskId,'L1')
  await release()
  await page.getByText(/已发起申请/).waitFor()
  assert.equal(await form.count(),0)
  await button('发起申请').click()
  assert.equal(await work.inputValue(),'')
  await button('取消').click()
  assert.equal(await form.count(),0)
  assert.equal((await calls()).length,2)
})

test('关闭共享协作后重新填写 L2，旧弹窗的 L1 回执不关闭或清空新草稿',async t=>{
  const {page,button,form,work,version,fill,calls,release}=await panel(t)
  await fill('L1')
  await button('提交申请').click()
  await button('关闭').click()
  await button('共享协作').click()
  await fill('L2')
  await release()
  await page.evaluate(()=>window.refresh())
  assert.ok(await form.isVisible())
  assert.equal(await work.inputValue(),'L2')
  assert.equal(await version.inputValue(),'资料-L2')
  assert.equal(await page.getByText(/已发起申请/).count(),0)
  await button('提交申请').click()
  const [a,b]=await calls()
  assert.equal(a.input.taskId,'L1')
  assert.equal(b.input.taskId,'L2')
  assert.notEqual(a.input.requestId,b.input.requestId)
  await release()
  await page.getByText(/已发起申请/).waitFor()
})

for(const [action,label,success] of [['revoke','撤销','协作授权已撤销'],['finish','结束','协作已结束']]){
  test(label+'协作只在确认前可取消，在途不收起或重复操作，失败可重试',async t=>{
    const {page,button,pressDisabled,calls,release}=await panel(t,{grant:true})
    const prompt=button(label+'协作'),confirm=button('确认'+label)
    await prompt.click()
    await button('取消').click()
    assert.deepEqual(await calls(),[])
    await prompt.click()
    await confirm.click()
    await pressDisabled(button('取消'))
    await pressDisabled(confirm)
    assert.ok(await confirm.isVisible())
    assert.ok((await page.locator('.grant').innerText()).includes('正在'+label))
    assert.deepEqual(await calls(),[{action:'collaboration.'+action,input:{id:'g1'}}])
    await release('处理未完成')
    await page.getByRole('alert').waitFor()
    assert.ok(await button('取消').isEnabled()&&await confirm.isEnabled())
    await confirm.click()
    await release()
    await page.getByText(success,{exact:true}).waitFor()
    assert.equal(await confirm.count(),0)
    assert.equal((await calls()).length,2)
  })
}
