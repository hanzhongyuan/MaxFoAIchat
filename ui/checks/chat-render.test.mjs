/** Real feed + Drafts in offline Chrome. Step animation frames independently of host snapshots. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const entry = `
  import {createApp,h,shallowRef,nextTick} from 'vue'
  import ChatWindow from '/ui/components/ChatWindow.vue'
  import {key} from '/ui/desk.ts'
  import {Drafts} from '/ui/drafts.ts'
  import '/ui/style.css'
  const state=shallowRef()
  const rooms=['A','B'].map(id=>({id,title:id,kind:'group',revision:1,ownerId:'me',memberIds:['me'],
    agentIds:[],draft:'草稿 '+id,unread:1}))
  const rows=(room,start,end)=>Array.from({length:end-start+1},(_,i)=>{
    const seq=start+i
    return {id:room+seq,conversationId:room,seq,status:'sent',senderId:'other',senderName:'同事',
      text:room+'第'+seq+'条'+(seq%8===0?'\\n换行测试':''),
      createdAt:1710000000000+seq*3600000,replyTo:seq===500?'A15':undefined}
  })
  window.calls=[]
  const command=async (action,input)=>{
    window.calls.push({action,...input})
    if(action==='history.page'){
      const first=Math.max(1,input.beforeSeq-input.limit)
      return {messages:rows(input.conversationId,first,input.beforeSeq-1),hasMore:first>1}
    }
  }
  const drafts=new Drafts(command)
  const app=createApp({render(){
    const chat=state.value.conversations.find(c=>c.id===state.value.activeId)
    return h(ChatWindow,{key:chat.id,chat,visible:state.value.visible})
  }})
  app.provide(key,{state,me:'me',command,drafts,detail:shallowRef(true),
    notify:text=>window.calls.push({action:'notice',text})})
  window.show=async ({id='A',start=1,end=500,initial,visible=true}={})=>{
    const fresh=!state.value
    if(fresh) Object.assign(rooms[0],initial)
    state.value={activeId:id,visible,conversations:rooms,session:{accountId:'me',username:'我',deviceId:'pc'},
      online:true,messages:rows(id,start,end),agents:[],projects:[],friends:[],collaborations:[]}
    if(fresh) app.mount('#app')
    await nextTick()
  }
  window.inspectFeed=()=>{
    const feed=document.querySelector('.feed'),posts=feed.querySelectorAll('.post')
    const {scroll,anchor,replyTo}=drafts.get(rooms[0])
    return {count:posts.length,first:posts[0]?.querySelector('p').innerText,
      last:posts[posts.length-1]?.querySelector('p').innerText,
      top:feed.scrollTop,remaining:feed.scrollHeight-feed.clientHeight-feed.scrollTop,
      scroll,anchor,replyTo,text:document.querySelector('textarea').value,
      highlighted:feed.querySelector('.highlight p')?.innerText,calls:window.calls}
  }
`
let script,style,browser
before(async()=>{
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'chat-render',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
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
async function chat(t,options) {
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
  await page.waitForFunction(()=>typeof window.show==='function')
  const now=Date.now()+5000
  await page.clock.install({time:now-5000})
  await page.clock.pauseAt(now)
  await page.evaluate(options=>window.show(options),options)
  return page
}
const inspect=page=>page.evaluate(()=>window.inspectFeed())
function samePosition(actual,expected){
  assert.equal(actual.seq,expected.seq)
  // The bookmark is integral, but a post can start between two CSS pixels.
  assert.ok(Math.abs(actual.offset-expected.offset)<=1)
}

test('长会话先显示最新 32 条，补齐时只保存完整位置，切回同一末尾仍分批显示',async t=>{
  const page=await chat(t)
  const first=await inspect(page)
  assert.equal(first.count,32)
  assert.equal(first.first,'A第469条')
  assert.equal(first.last,'A第500条')
  assert.equal(first.remaining,0)
  assert.equal(first.scroll,undefined)
  assert.equal(first.text,'草稿 A')
  assert.deepEqual(first.calls,[{action:'read',conversationId:'A',seq:500}])
  await page.clock.runFor(60)
  const partial=await inspect(page)
  assert.ok(partial.count>32 && partial.count<500)
  assert.equal(partial.remaining,0)
  assert.equal(partial.scroll,undefined)
  await page.clock.runFor(1800)
  const complete=await inspect(page)
  assert.equal(complete.count,500)
  assert.equal(complete.first,'A第1条')
  assert.equal(complete.remaining,0)
  assert.equal(complete.scroll,complete.top)
  assert.deepEqual(complete.calls.slice(1),[{action:'draft',conversationId:'A',text:'草稿 A',scroll:complete.top,anchor:null}])
  await page.evaluate(()=>window.show({id:'B',end:3}))
  await page.evaluate(()=>window.show())
  assert.equal((await inspect(page)).count,32)
  await page.clock.runFor(60)
  await page.evaluate(()=>window.show({id:'B',end:3}))
  await page.clock.runFor(1000)
  const other=await inspect(page)
  assert.equal(other.count,3)
  assert.equal(other.text,'草稿 B')
  assert.equal(other.scroll,complete.top)
  assert.equal(other.calls.filter(c=>c.action==='draft' && c.conversationId==='A').length,1)
})

test('未挂载的原文可搜索、点引用跳转和回复，查更早消息仍按完整窗口翻页',async t=>{
  const page=await chat(t)
  await page.evaluate(()=>document.querySelector('.quote').click())
  const jumped=await inspect(page)
  assert.equal(jumped.highlighted,'A第15条')
  assert.ok(jumped.top>0 && jumped.remaining>2000)
  assert.equal(jumped.count,500)
  await page.evaluate(()=>document.querySelector('.highlight [aria-label="回复"]').click())
  assert.equal((await inspect(page)).replyTo,'A15')
  await page.evaluate(()=>window.show({id:'B',start:106,end:605}))
  await page.evaluate(()=>document.querySelector('[aria-label="查找消息"]').click())
  await page.getByLabel('消息关键词').fill('第110条')
  assert.equal((await inspect(page)).highlighted,'B第110条')
  await page.evaluate(()=>window.show({id:'A'}))
  assert.equal((await inspect(page)).replyTo,'A15')
  await page.evaluate(()=>window.show({id:'B',start:106,end:605}))
  await page.evaluate(()=>document.querySelector('[aria-label="查找消息"]').click())
  await page.getByLabel('消息关键词').fill('第10条')
  await page.evaluate(()=>document.querySelector('.find .before').click())
  const result=await inspect(page)
  assert.equal(result.highlighted,'B第10条')
  assert.equal(result.count,600)
  assert.deepEqual(result.calls.filter(c=>['notice','history.page'].includes(c.action)),
    [{action:'history.page',conversationId:'B',beforeSeq:106,limit:100}])
})

test('补齐前切走再回来，期间新增的消息不把原位置推到末尾或提前标为已读',async t=>{
  const page=await chat(t)
  await page.evaluate(()=>window.show({id:'B',end:3}))
  await page.evaluate(()=>window.show({end:505}))
  const back=await inspect(page)
  assert.ok(back.remaining>200 && back.anchor.seq<500)
  assert.deepEqual(back.calls.filter(c=>c.action==='read' && c.conversationId==='A').map(c=>c.seq),[500])
  assert.equal(back.calls.some(c=>c.action==='draft' && c.conversationId==='A'),false)
  await page.evaluate(()=>document.querySelector('.latest').click())
  assert.equal((await inspect(page)).remaining,0)
  assert.deepEqual((await inspect(page)).calls.filter(c=>c.action==='read' && c.conversationId==='A').map(c=>c.seq),[500,505])
})

test('后台同步扩充近期记录，补齐途中用户上滚，所读的消息和偏移不变',async t=>{
  const page=await chat(t,{start:401})
  await page.evaluate(()=>window.show())
  assert.equal((await inspect(page)).count,32)
  await page.clock.runFor(60)
  await page.evaluate(()=>{
    const box=document.querySelector('.feed')
    box.scrollTop-=1642
    box.dispatchEvent(new Event('scroll'))
  })
  const reading=await inspect(page)
  assert.ok(reading.anchor.seq>400 && reading.anchor.seq<500)
  assert.notEqual(reading.scroll,reading.top)
  await page.clock.runFor(800)
  const full=await inspect(page)
  assert.equal(full.count,500)
  samePosition(full.anchor,reading.anchor)
  assert.equal(full.scroll,full.top)
  await page.evaluate(()=>window.show({id:'B',end:3}))
  await page.evaluate(()=>window.show({end:501}))
  const restored=await inspect(page)
  samePosition(restored.anchor,reading.anchor)
  assert.equal(restored.count,501)
  assert.deepEqual(restored.calls.filter(c=>c.action==='read' && c.conversationId==='A').map(c=>c.seq),[500])
})

test('隐藏时停止补齐和已读，恢复后保留早期滚动书签，显式查更早无需等补齐',async t=>{
  const page=await chat(t,{visible:false})
  await page.clock.runFor(1200)
  const hidden=await inspect(page)
  assert.equal(hidden.count,32)
  assert.deepEqual(hidden.calls,[])
  await page.evaluate(()=>window.show())
  await page.clock.runFor(60)
  await page.evaluate(()=>{
    const box=document.querySelector('.feed')
    box.scrollTop-=850
    box.dispatchEvent(new Event('scroll'))
  })
  const partial=await inspect(page)
  assert.ok(partial.anchor.seq<500)
  await page.evaluate(()=>window.show({visible:false}))
  await page.clock.runFor(1200)
  assert.equal((await inspect(page)).count,partial.count)
  await page.evaluate(()=>window.show())
  await page.clock.runFor(1200)
  samePosition((await inspect(page)).anchor,partial.anchor)
  await page.evaluate(()=>window.show({id:'B',start:106,end:605}))
  assert.equal((await inspect(page)).count,32)
  await page.evaluate(()=>document.querySelector('[aria-label="查找消息"]').click())
  await page.getByLabel('消息关键词').fill('第7条')
  await page.evaluate(()=>document.querySelector('.find .before').click())
  const result=await inspect(page)
  assert.equal(result.highlighted,'B第7条')
  assert.equal(result.count,600)
  assert.deepEqual(result.calls.filter(c=>['notice','history.page'].includes(c.action)),
    [{action:'history.page',conversationId:'B',beforeSeq:106,limit:100}])
})

test('已有像素位置不能视作末尾，窗口外的阅读书签仍自动取页并可补齐间隔',async t=>{
  const page=await chat(t,{initial:{scroll:1010}})
  const saved=await inspect(page)
  assert.equal(saved.count,500)
  assert.equal(saved.top,1010)
  assert.ok(saved.anchor.seq<20)
  assert.equal(saved.calls.some(c=>c.action==='read'),false)
  const book=await chat(t,{start:301,end:800,initial:{anchor:{seq:13,offset:3}}})
  const old=await inspect(book)
  assert.deepEqual(old.anchor,{seq:13,offset:3})
  assert.equal(old.count,612)
  assert.deepEqual(old.calls,[{action:'history.page',conversationId:'A',beforeSeq:113,limit:200}])
  await book.evaluate(()=>document.querySelector('.feed .older button').click())
  const added=await inspect(book)
  assert.equal(added.count,712)
  assert.equal(added.calls.some(c=>c.action==='read' || c.action==='notice'),false)
})
