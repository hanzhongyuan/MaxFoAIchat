/** Offline desktop bridge fixture. Paths are fictional and never opened. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { selectedFile } from '../../src/host/featured/local-file.ts'
import { relativeLocalFile } from '../components/local-file-selection.ts'

test('正式成果目录按路径分段核对，保留相对文件名，兼容宿主首行解析',()=>{
  for (const [root,path,expected] of [
    ['C:\\Team\\成果\\','c:/team/成果/报表/二月工时.CSV','报表/二月工时.CSV'],
    ['C:/Team','C:\\Team\\项目 A\\简报.MD','项目 A/简报.MD'],
    ['/srv/data/','/srv/data/📁/文档.markdown','📁/文档.markdown'],
    ['/srv/data','/srv/data/材料.txt','材料.txt'],
  ]) {
    const relative=relativeLocalFile(root,path)
    assert.equal(relative,expected)
    assert.equal(selectedFile('读取本地文件「'+relative+'」\n核对总数'),expected)
  }
  for (const path of [
    'D:/Team/data.txt','C:Team/data.txt','C:/Teammate/data.txt','C:/Team','C:/Team/a/../data.md',
    'C:/Team/../Team/data.txt','C:/Team/a//data.md','C:/Team/./data.csv','C:/Team/.hidden/data.md',
    'C:/Team/no.xlsx','C:/Team/tmp.md:other.csv','C:/Team/a.lnk/file.txt','C:/Team/aux.txt','C:/Team/~$表.csv',
    'C:/Team/a」\n其他.txt','C:/Team/内「注」.md','C:/Team/a\u202e.txt','C:/Team/a. /data.txt',
    '\\\\files\\Team\\data.csv','\\\\?\\C:\\Team\\data.csv','C:/Team/'+'a'.repeat(256)+'.txt',
  ]) assert.throws(()=>relativeLocalFile('C:\\Team',path))
  assert.throws(()=>relativeLocalFile('/srv/data','/srv/Data/file.md'))
  assert.throws(()=>relativeLocalFile('/srv/data','/srv/data/a\\file.md'))
  assert.throws(()=>relativeLocalFile('C:/','C:/file.md'))
})

const entry = `
  import {createApp,h,shallowRef,nextTick} from 'vue'
  import Composer from '/ui/components/Composer.vue'
  import {key} from '/ui/desk.ts'
  import {Drafts} from '/ui/drafts.ts'
  import '/ui/style.css'
  const state=shallowRef(), editor=shallowRef()
  window.calls=[]
  window.notices=[]
  window.picks=0
  if(!window.webOnly)window.maxfoDesktop={chooseFile:()=>{
    window.picks++
    return new Promise((resolve,reject)=>{
      window.finish=(path,fail)=>{
        delete window.finish
        if(fail)reject(new Error(path))
        else resolve(path)
      }
    })
  }}
  const command=async(action,input)=>window.calls.push({action,input})
  const drafts=new Drafts(command)
  const app=createApp({render(){
    const data=state.value
    const chat=data.conversations.find(c=>c.id===data.activeId)
    return h(Composer,{ref:editor,key:chat.id,chat,messages:data.messages,runnable:true,closed:false})
  }})
  app.provide(key,{state,me:'me',command,drafts,notify:(text,kind)=>window.notices.push({text,kind})})
  window.show=async data=>{
    const first=!state.value
    state.value=data
    if(first)app.mount('#app')
    await nextTick()
  }
  window.quote=()=>editor.value.replyTo(state.value.messages[0])
  window.flush=()=>drafts.flushAll()
`

let browser,script,style
before(async()=>{
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'local-file-ui',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}}
  })
  script=output.find(o=>o.type==='chunk').code
  style=output.find(o=>o.fileName.endsWith('.css')).source
  const executablePath=process.env.MAXFO_TEST_BROWSER
  const errors=[]
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try{browser=await chromium.launch({executablePath,channel,headless:true});return}
    catch(error){errors.push(error)}
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(()=>browser?.close())

async function panel(t,{webOnly=false,draft=''}={}){
  const errors=[]
  const page=await browser.newPage({offline:true,viewport:{width:320,height:650},locale:'zh-CN'})
  page.on('pageerror',e=>errors.push(e.message))
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  page.setDefaultTimeout(5000)
  await page.route('**/*',route=>{
    if(route.request().url()==='http://localhost/')return route.fulfill({
      contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    errors.push(route.request().url())
    return route.abort()
  })
  await page.goto('http://localhost/')
  await page.evaluate(value=>window.webOnly=value,webOnly)
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.waitForFunction(()=>typeof window.show==='function')
  const room={id:'here',kind:'ai',title:'复核',ownerId:'me',memberIds:['me'],agentIds:['writer'],revision:1,draft}
  const agent={id:'writer',ownerId:'me',manager:false,shared:false,name:'小雨',role:'核对'}
  const state={activeId:room.id,session:{accountId:'me',deviceId:'desk',locked:false},online:true,autoSyncMessages:true,agents:[agent],
    settings:{workspace:'C:\\Team\\成果',model:{provider:'local',roles:['chat'],model:'示例',endpoint:'http://localhost'}},
    devices:[{id:'desk',trusted:true,revoked:false}],conversations:[room,{...room,id:'other',draft:'其他草稿'}],
    messages:[{id:'m',conversationId:room.id,senderName:'小雨',text:'请回复我'}],outbox:[],collaborations:[],friends:[]}
  const show=()=>page.evaluate(data=>window.show(data),state)
  await show()
  const button=name=>page.getByRole('button',{name,exact:true})
  const input=page.getByLabel('输入消息')
  const local=button('选择本地文件处理')
  const finish=(path,fail=false)=>page.evaluate(([path,fail])=>window.finish(path,fail),[path,fail])
  const choose=async(path,fail=false)=>{await local.click();await finish(path,fail)}
  const calls=()=>page.evaluate(async()=>{await window.flush();return window.calls})
  const message=()=>page.evaluate(()=>window.notices.at(-1)?.text)
  return {page,state,room,agent,show,button,input,local,finish,choose,calls,message}
}

test('只把相对路径放在第一行，替换和移除保留需求，明确发送才提交纯文字',async t=>{
  const draft='请核对项目小计。\n  第二步保留原始精度。'
  const {page,button,input,local,choose,calls}=await panel(t,{draft})
  assert.match(await local.getAttribute('title'),/32 KiB.*UTF-8/)
  await choose('c:\\Team\\成果\\核对\\工时.csv')
  const expected='读取本地文件「核对/工时.csv」\n'+draft
  assert.equal(await input.inputValue(),expected)
  assert.equal(selectedFile(expected),'核对/工时.csv')
  assert.match(await page.getByRole('status').innerText(),/只读.*不上传附件.*模型/)
  assert.equal(await button('添加附件').isDisabled(),true)
  assert.deepEqual((await calls()).map(c=>[c.action,c.input.text]),[['draft',expected]])
  for(const width of [320,1024]){
    await page.setViewportSize({width,height:720})
    assert.ok(await page.locator('.compose,.toolbar,.local-info').evaluateAll(nodes=>nodes.every(el=>el.scrollWidth<=el.clientWidth+1)))
  }
  await choose('C:/Team/成果/分组说明.md')
  assert.equal(await input.inputValue(),'读取本地文件「分组说明.md」\n'+draft)
  await button('移除本地文件').click()
  assert.equal(await input.inputValue(),draft)
  assert.ok(await button('添加附件').isEnabled())
  await input.fill('')
  await choose('C:/Team/成果/说明.txt')
  assert.equal(await input.inputValue(),'读取本地文件「说明.txt」\n')
  assert.ok(await input.evaluate(el=>document.activeElement===el && el.selectionStart===el.value.length))
  await page.keyboard.type('Details')
  assert.ok((await calls()).every(c=>c.action==='draft'))
  await button('发送').click()
  await page.waitForFunction(()=>document.querySelector('textarea').value==='')
  const messages=(await calls()).filter(c=>c.action==='send')
  assert.equal(messages.length,1)
  assert.equal(messages[0].input.text,'读取本地文件「说明.txt」\nDetails')
  assert.equal(messages[0].input.attachment,undefined)
  assert.equal(messages[0].input.syncOnConnect,undefined)
  assert.ok(!JSON.stringify(await calls()).includes('Team'))
})

test('取消、越界、错误格式、重复说明、超长草稿都不改正文，不泄露绝对路径',async t=>{
  const {input,choose,calls,message,page}=await panel(t,{draft:'原始问题'})
  await choose(null)
  assert.equal(await message(),undefined)
  await choose('C:/Team/成果备份/客户数据.txt')
  assert.match(await message(),/正式成果目录.*添加附件.*通用设置/)
  await choose('C:/Team/成果/数据.xlsx')
  assert.match(await message(),/UTF-8.*CSV/)
  await choose('C:/Team/成果/非法「文件名」.md')
  assert.match(await message(),/特殊名称/)
  await choose('C:/Team/个人数据/不应泄露.txt',true)
  assert.equal(await input.inputValue(),'原始问题')
  assert.deepEqual(await calls(),[])
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(window.notices)),/Team|个人数据|客户数据/)
  for(const text of ['引文\n读取本地文件「原文.md」','读取本地文件「原始说明」\n请解释该提示','内容'.repeat(49999)]){
    await input.fill(text)
    await choose('C:/Team/成果/其他.csv')
    assert.equal(await input.inputValue(),text)
    assert.match(await message(),/其他本地文件说明|消息过长/)
  }
})

test('只在符合条件的桌面私聊提供本地处理，普通附件和回复仍独立',async t=>{
  const {page,state,room,agent,show,local,button,message}=await panel(t)
  assert.ok(await local.isVisible())
  for(const [obj,key,value] of [
    [agent,'manager',true],[agent,'shared',true],[agent,'ownerId','other'],
    [room,'asAgentId','writer'],[room,'kind','project'],[room,'kind','direct'],[room,'kind','agent'],
    [room,'memberIds',['me','other']],[room,'viewerMembershipStale',true],[room,'agentIds',['writer','second']],
    [state,'collaborations',[{conversationId:'here',status:'active'}]],
    [state.session,'locked',true],[state,'online',false],[state.settings,'workspace',''],[state.devices[0],'trusted',false]
  ]){
    const prior=obj[key]
    obj[key]=value
    await show()
    assert.equal(await local.count(),0,key)
    obj[key]=prior
  }
  await show()
  await page.evaluate(()=>window.quote())
  assert.equal(await local.count(),0)
  await button('取消回复').click()
  await page.locator('input[type=file]').setInputFiles({name:'附件.txt',mimeType:'text/plain',buffer:Buffer.from('模拟附件')})
  await button('移除附件').waitFor()
  assert.equal(await local.count(),0)
  await button('移除附件').click()
  state.settings.model.provider='demo'
  await show()
  await local.click()
  assert.match(await message(),/对话模型/)
  assert.equal(await page.evaluate(()=>window.picks),0)
  const browserOnly=await panel(t,{webOnly:true})
  assert.equal(await browserOnly.local.count(),0)
})

test('选择过程切换会话、编辑草稿、目录或权限变化后，迟到结果失效，旧选择须重新核对',async t=>{
  const {input,local,finish,choose,button,state,agent,show,calls}=await panel(t,{draft:'请保留草稿'})
  await local.click()
  assert.ok(await local.isDisabled() && await button('发送').isDisabled())
  await input.fill('选择期间的新问题')
  await finish('C:/Team/成果/旧版.txt')
  assert.equal(await input.inputValue(),'选择期间的新问题')
  await local.click()
  state.activeId='other'
  await show()
  await finish('C:/Team/成果/旧版.txt')
  assert.equal(await input.inputValue(),'其他草稿')
  state.activeId='here'
  await show()
  await local.click()
  agent.shared=true
  await show()
  agent.shared=false
  await show()
  await finish('C:/Team/成果/旧版.txt')
  assert.equal(await input.inputValue(),'选择期间的新问题')
  await choose('C:/Team/成果/明细.md')
  state.activeId='other'
  await show()
  state.settings.workspace='D:\\新成果'
  state.activeId='here'
  await show()
  assert.equal(await input.inputValue(),'读取本地文件「明细.md」\n选择期间的新问题')
  assert.ok(await button('发送').isDisabled())
  await choose('D:/新成果/明细.md')
  assert.ok(await button('发送').isEnabled())
  state.settings.model.endpoint='http://localhost/other'
  await show()
  assert.ok(await button('发送').isDisabled())
  const service={...state.settings.model,id:'first'}
  state.agentProfiles={writer:{profileId:'first'}}
  state.modelCatalog={profiles:[service,{...service,id:'second'}]}
  await show()
  await choose('D:/新成果/明细.md')
  assert.ok(await button('发送').isEnabled())
  state.agentProfiles.writer.profileId='second'
  await show()
  assert.ok(await button('发送').isDisabled())
  assert.equal(await input.inputValue(),'读取本地文件「明细.md」\n选择期间的新问题')
  assert.ok((await calls()).every(c=>c.action==='draft'))
})
