/** Change settings on a mounted chat, retaining the same message and room objects. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const entry = `
  import {createApp,h,nextTick,reactive,shallowRef} from 'vue'
  import ChatWindow from '/ui/components/ChatWindow.vue'
  import {key} from '/ui/desk.ts'
  import {Drafts} from '/ui/drafts.ts'
  import '/ui/style.css'
  const chat={id:'A',title:'项目讨论',kind:'group',ownerId:'me',memberIds:['me','peer'],agentIds:[],
    viewKey:'admission',revision:1,unread:0,draft:''}
  const messages=Array.from({length:24},(_,i)=>({
    id:'post'+i,conversationId:'A',seq:i+1,status:'sent',text:'讨论记录 '+i,
    senderId:i===1?'me':'peer',senderName:i===1?'助手':'小周',agentId:i===1?'agent':undefined,
    createdAt:new Date(2026,3,5,9,30+i).getTime()
  }))
  const settings=reactive({})
  const state=shallowRef({session:{accountId:'me',username:'小林',deviceId:'pc'},online:true,settings,
    conversations:[chat],activeId:chat.id,messages,agents:[],projects:[],friends:[],collaborations:[],outbox:[]})
  window.sent=[]
  const command=async(action,input)=>{ if(action==='send')window.sent.push(input.text) }
  const open=shallowRef(true)
  const app=createApp({render:()=>open.value?h(ChatWindow,{chat,visible:true}):null})
  app.provide(key,{state,me:'me',command,drafts:new Drafts(command),detail:shallowRef(true),notify:()=>{}})
  app.mount('#app')
  window.change=async (options,reopen)=>{
    if(reopen){open.value=false;await nextTick()}
    settings.customization=options
    open.value=true
    await nextTick()
  }
`
let script,style,browser
before(async()=>{
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'chat-customization',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}}
  })
  script=output.find(o=>o.type==='chunk').code
  style=output.find(o=>o.fileName.endsWith('.css')).source
  const executablePath=process.env.MAXFO_TEST_BROWSER
  const errors=[]
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try {browser=await chromium.launch({executablePath,channel,headless:true});return}
    catch(error){errors.push(error)}
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(()=>browser?.close())
async function chat(t) {
  const page=await browser.newPage({offline:true,viewport:{width:900,height:740},locale:'zh-CN'})
  const errors=[]
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(6000)
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app" class="m-col"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  const input=page.getByLabel('输入消息',{exact:true})
  await input.waitFor()
  const change=(options,reopen=false)=>page.evaluate(args=>window.change(...args),[options,reopen])
  return {page,input,change}
}

test('字号、间距和时间立即更新现有消息，保持末尾或原阅读位置，隐藏的时间仍可访问',async t=>{
  const {page,input,change}=await chat(t)
  const styles=()=>page.evaluate(()=>{
    const css=selector=>getComputedStyle(document.querySelector(selector))
    return [css('.bubble p').fontSize,css('.model-message p').fontSize,css('textarea').fontSize,css('.post').marginBottom]
  })
  const feed=page.getByRole('log')
  const remaining=()=>feed.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)
  const first=feed.locator('.post').first()
  const clock=first.locator('time')
  assert.deepEqual(await styles(),['14px','14px','15px','24px'])
  assert.equal(await clock.innerText(),'09:30')
  assert.equal(await remaining(),0)
  await input.fill('未发送的草稿')
  await change({messageFontSize:18},true)
  assert.equal(await remaining(),0,'从设置页返回后保留原会话的末尾')
  await change({messageFontSize:22,messageSpacing:'relaxed',showMessageTime:false})
  assert.deepEqual(await styles(),['22px','22px','22px','36px'])
  assert.equal(await remaining(),0)
  assert.equal(await first.getAttribute('title'),'09:30')
  assert.ok(await clock.evaluate(el=>el.offsetWidth<=1 && getComputedStyle(el).clipPath!=='none'))
  assert.match(await first.locator('.by').ariaSnapshot(),/09:30/)
  const offset=()=>feed.evaluate(el=>el.querySelectorAll('.post')[7].getBoundingClientRect().top-el.getBoundingClientRect().top)
  await feed.evaluate(el=>{
    el.scrollTop+=el.querySelectorAll('.post')[7].getBoundingClientRect().top-el.getBoundingClientRect().top+5
    el.dispatchEvent(new Event('scroll'))
  })
  const old=await offset()
  await change({messageFontSize:12,messageSpacing:'compact',showMessageTime:true})
  assert.deepEqual(await styles(),['12px','12px','13px','12px'])
  assert.ok(Math.abs(await offset()-old)<=1)
  assert.equal(await first.getAttribute('title'),null)
  assert.ok(await clock.evaluate(el=>el.offsetWidth>1))
  assert.equal(await input.inputValue(),'未发送的草稿')
})

test('快捷键切换保留草稿，Enter、Shift、Ctrl 和 Command 生效，输入法和长按不误发',async t=>{
  const {page,input,change}=await chat(t)
  const send=page.getByRole('button',{name:'发送',exact:true})
  const sent=()=>page.evaluate(()=>window.sent)
  await input.fill('第一行')
  await input.press('Shift+Enter')
  await page.keyboard.insertText('第二行')
  await input.press('Enter')
  assert.deepEqual(await sent(),['第一行\n第二行'])
  await input.fill('保留')
  await change({sendShortcut:'mod-enter'})
  assert.equal(await send.getAttribute('aria-keyshortcuts'),'Control+Enter Meta+Enter')
  assert.match(await page.locator('.hint').innerText(),/Ctrl.*Enter.*发送/)
  await input.press('Enter')
  await page.keyboard.insertText('换行')
  await input.press('Shift+Enter')
  await page.keyboard.insertText('结尾')
  for(const flags of [{isComposing:true},{keyCode:229},{repeat:true},{shiftKey:true}]){
    await input.dispatchEvent('keydown',{key:'Enter',ctrlKey:true,...flags})
  }
  assert.equal(await input.inputValue(),'保留\n换行\n结尾')
  await input.press('Control+Enter')
  await page.keyboard.insertText('命令键')
  await input.press('Meta+Enter')
  await change({sendShortcut:'enter'})
  assert.equal(await send.getAttribute('aria-keyshortcuts'),'Enter')
  await input.fill('恢复默认')
  await input.press('Enter')
  assert.deepEqual(await sent(),['第一行\n第二行','保留\n换行\n结尾','命令键','恢复默认'])
})
