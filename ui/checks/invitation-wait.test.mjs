import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const entry = `
  import { createApp, h, nextTick, ref, shallowRef } from 'vue'
  import Invitation from '/ui/invitations/Invitation.vue'
  import { key } from '/ui/desk.ts'
  import '/ui/style.css'
  const grant = {id:'grant',conversationId:'room',requesterId:'owner',ownerId:'guest',agentId:'agent',
    taskId:'task',revision:2,status:'pending'}
  const state = shallowRef(), busy = ref(false)
  const app = createApp({render:()=>h(Invitation,{grant,authorized:false,busy:busy.value,
    'onUpdate:busy':value=>busy.value=value})})
  window.calls = []
  app.provide(key,{state,me:'owner',command:async(action,input)=>{window.calls.push({action,input})}})
  window.show = async ({minutes,invitation})=>{
    const first = !state.value
    state.value = {online:true,settings:{customization:{inviteWaitMinutes:minutes}},
      conversations:[{id:'room',kind:'task',title:'核对小组',ownerId:'owner',revision:2}],
      agents:[{id:'agent',ownerId:'guest',name:'小满',shared:true}],
      projects:[{conversationId:'room',status:'active',goalVersion:1,control:{canRun:true},
        invitations:invitation ? [{id:'grant',...invitation}]:[]}]}
    if (first) app.mount('#app')
    await nextTick()
  }
`

test('邀请等待时间与群主确认绑定，改设置后重新确认，已发出的推荐沿用原时间', {timeout:120_000}, async t=>{
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'invitation-wait',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}}
  })
  const executablePath = process.env.MAXFO_TEST_BROWSER
  let browser
  const failures = []
  for (const channel of executablePath?[undefined]:['chrome','msedge',undefined]) {
    try { browser=await chromium.launch({executablePath,channel,headless:true}); break }
    catch (e) { failures.push(e) }
  }
  if (!browser) throw new AggregateError(failures,'请安装 Chrome 或 Edge，或指定 MAXFO_TEST_BROWSER')
  t.after(()=>browser.close())
  const page=await browser.newPage({offline:true,viewport:{width:320,height:640},locale:'zh-CN'})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(5000)
  await page.route('**/*',route=>route.abort())
  await page.setContent('<!doctype html><meta charset="utf-8"><div id="app"></div>')
  await page.addStyleTag({content:output.find(o=>o.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(o=>o.type==='chunk').code})
  await page.waitForFunction(()=>typeof window.show==='function')

  const show=(minutes,invitation)=>page.evaluate(data=>window.show(data),{minutes,invitation})
  const button=name=>page.getByRole('button',{name,exact:true})
  const consent=minutes=>page.getByRole('checkbox',{name:new RegExp(minutes+' 分钟.*五项授权.*群消息复核.*自动邀请')})
  const submit=button('确认发布')
  await show(30)
  await button('发布推荐').click()
  assert.ok(await submit.isDisabled())
  await consent(30).check()
  assert.ok(await submit.isEnabled())
  await show(1440)
  assert.equal(await submit.count(),0)
  await button('发布推荐').click()
  assert.ok(!await consent(1440).isChecked())
  assert.ok(await submit.isDisabled())
  assert.deepEqual(await page.evaluate(()=>window.calls),[])
  await consent(1440).check()
  await consent(1440).uncheck()
  assert.ok(await submit.isDisabled())
  await consent(1440).check()
  await submit.click()
  assert.deepEqual(await page.evaluate(()=>window.calls),[{action:'invitation.recommend',
    input:{conversationId:'room',id:'grant',confirmed:true,autoInvite:true,inviteWaitMinutes:1440}}])

  await show(12,{status:'publishing',inviteWaitMinutes:1440})
  await page.getByText(/发布满 1440 分钟/).waitFor()
  await show(12,{status:'pending',inviteWaitMinutes:1440,dueAt:Date.now()+86400000})
  await page.getByText(/发布满 1440 分钟.*最早复核时间/).waitFor()
  assert.ok(await page.locator('#app').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await show(12,{status:'pending'})
  await page.getByText(/发布满 10 分钟/).waitFor()
  assert.deepEqual(errors,[])
})
