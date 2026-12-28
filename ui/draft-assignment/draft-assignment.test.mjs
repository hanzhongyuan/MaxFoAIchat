/** node --test ui/draft-assignment/draft-assignment.test.mjs · full Vue renderer, projected host responses. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({headless:true,executablePath:process.env.MAXFO_TEST_BROWSER})
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({headless:true,channel}) } catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

let browser, assets
before(async()=>{
  const {output} = await build({
    root:resolve(import.meta.dirname,'..'), configFile:false, plugins:[vue()], logLevel:'error',
    build:{write:false,target:'es2023'},
  })
  assets = new Map(output.map(asset=>['/'+asset.fileName,asset.code ?? asset.source]))
  browser = await launch()
})
after(()=>browser?.close())

const prefix = '@小程 '
async function workspace(t,{offline=false,canAskOffline=false,autoSyncMessages,beforeDraftReply}={}) {
  const room = {ownerId:'me',memberIds:['me'],agentIds:['cheng'],unread:0,archived:false,draft:'',scroll:0,lastAt:0,lastText:''}
  const data = {
    session:{accountId:'me',username:'组长',deviceId:'desktop',locked:false},mode:'remote',online:!offline,canAskOffline,autoSyncMessages,
    requests:[],friends:[],links:[],todos:[],collaborations:[],outbox:[],
    agents:[{id:'cheng',ownerId:'me',ownerName:'组长',name:'小程',role:'写作',shared:false}],
    activeId:offline?'personal':'project',
    conversations:[
      {...room,id:'project',kind:'project',title:'周报项目'},
      {...room,id:'personal',kind:'ai',title:'小程'},
    ],
    projects:[{conversationId:'project',status:'active',goal:'汇总周报',tasks:[],events:[]}],
    messages:[{id:'prior',conversationId:'project',senderId:'me',senderName:'组长',mine:true,
      text:'@小程 旧任务',assigneeId:'cheng',createdAt:Date.now(),seq:1,status:'sent'}],
  }
  const page = await browser.newPage({viewport:{width:1024,height:760},locale:'zh-CN'})
  const sends = [], errors = []
  t.after(async()=>{ await page.close(); assert.deepEqual(errors,[]) })
  page.setDefaultTimeout(8_000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',async route=>{
    const request = route.request()
    const {origin,pathname} = new URL(request.url())
    if (origin==='http://localhost') {
      if (pathname==='/api') {
        const {action,input} = request.postDataJSON()
        const chat = data.conversations.find(c=>c.id===input.conversationId)
        if (action==='open') data.activeId = chat.id
        else if (action==='draft') {
          chat.draft = input.text
          if (input.text) await beforeDraftReply?.(data)
        } else if (action==='send') {
          sends.push(input)
          chat.draft = ''
        } else if (action!=='state') errors.push(action)
        return route.fulfill({json:{data}})
      }
      if (['/mark-48.png','/mark-256.png','/favicon.ico'].includes(pathname)) return route.fulfill({status:204})
      const body = assets.get(pathname==='/'?'/index.html':pathname)
      const contentType = pathname.endsWith('.js')?'text/javascript':pathname.endsWith('.css')?'text/css':'text/html'
      if (body) return route.fulfill({body,contentType:contentType+'; charset=utf-8'})
    }
    errors.push(request.url())
    return route.abort()
  })
  await page.goto('http://localhost/')
  const editor = page.getByRole('textbox',{name:'输入消息',exact:true})
  const composer = page.locator('.compose')
  const button = name=>composer.getByRole('button',{name,exact:true})
  const submit = composer.locator('.send-row button')
  await editor.waitFor()

  async function mention(sign='@') {
    await editor.pressSequentially(sign+'小程')
    await editor.press('Space')
    assert.equal(await composer.locator('.assign').innerText(),'小程')
  }
  async function roundTrip() {
    for (const title of ['小程','周报项目']) {
      await page.locator('.list .item strong').filter({hasText:title}).click()
      await page.locator('.heading h2').filter({hasText:title}).waitFor()
      if (title==='小程') assert.equal(await editor.inputValue(),'')
    }
  }
  async function send(text,{agentId,replyTo,conversationId='project'}={}) {
    assert.equal(await editor.inputValue(),text)
    const label = await submit.innerText()
    const count = sends.length
    await submit.click()
    await page.waitForFunction(()=>document.querySelector('.compose textarea')?.value==='')
    assert.equal(sends.length,count+1)
    const sent = sends.at(-1)
    assert.equal(sent.conversationId,conversationId)
    assert.equal(sent.text,text)
    assert.equal(sent.agentId,agentId)
    assert.equal(sent.replyTo,replyTo)
    assert.notEqual(sent.queueOnly,true)
    assert.equal(label,agentId?'发送并派工':'发送')
    assert.equal(await button('取消指派').count(),0)
  }
  return {page,editor,button,submit,mention,roundTrip,send,sends}
}

// Dispatch the browser's paste sequence without accessing the user's system clipboard.
async function paste(editor,text,{nullData=false}={}) {
  await editor.focus()
  await editor.evaluate((el,{text,nullData})=>{
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain',text)
    const init = {bubbles:true,cancelable:true}
    if (!el.dispatchEvent(new ClipboardEvent('paste',{...init,clipboardData}))) return
    const input = {inputType:'insertFromPaste',data:nullData?null:text,bubbles:true}
    if (!el.dispatchEvent(new InputEvent('beforeinput',{...input,cancelable:true}))) return
    el.setRangeText(text,el.selectionStart,el.selectionEnd,'end')
    el.dispatchEvent(new InputEvent('input',input))
  },{text,nullData})
}

test('手输 @ 点名后切换会话，保留前缀和指派，粘贴正文仍派给原人选',async t=>{
  const {editor,mention,roundTrip,send} = await workspace(t)
  await mention()
  await roundTrip()
  assert.equal(await editor.inputValue(),prefix)
  await editor.press('End')
  await paste(editor,'整理周报')
  await send(prefix+'整理周报',{agentId:'cheng'})
})

test('切回项目后全选改成普通消息，清除原前缀带来的指派',async t=>{
  const {editor,mention,roundTrip,send} = await workspace(t)
  await mention()
  await roundTrip()
  assert.equal(await editor.inputValue(),prefix)
  await editor.selectText()
  await editor.pressSequentially('这只是一条消息')
  await send('这只是一条消息')
})

test('用表情替换全角 ＠ 前缀时清除自动指派，保留正文',async t=>{
  const {editor,mention,button,send} = await workspace(t)
  await mention('＠')
  await editor.pressSequentially('周报')
  await editor.evaluate((el,end)=>el.setSelectionRange(0,end),prefix.length)
  await button('表情').click()
  await button('🚀').click()
  await send('🚀周报')
})

test('输入 @ 后手动选择智能体，切换会话和改写正文不清除明确指派',async t=>{
  const {page,editor,roundTrip,send} = await workspace(t)
  await editor.pressSequentially('@')
  await page.locator('.people button').filter({hasText:'小程'}).click()
  assert.equal(await editor.inputValue(),'')
  await editor.fill(prefix+'初稿')
  await roundTrip()
  await editor.fill('请整理周报')
  await send('请整理周报',{agentId:'cheng'})
})

test('粘贴带空格的 @ 前缀、复制正文和引用历史派工都只发消息',async t=>{
  const {page,editor,send} = await workspace(t)
  await paste(editor,prefix)
  await editor.pressSequentially('示例')
  await send(prefix+'示例')
  const old = page.locator('article').filter({hasText:'旧任务'})
  await page.evaluate(()=>{
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copiedText=text}}})
  })
  await old.hover()
  await old.getByRole('button',{name:'复制正文',exact:true}).click()
  const copied = await page.evaluate(()=>window.copiedText)
  assert.equal(copied,'@小程 旧任务')
  await paste(editor,copied)
  await send(copied)
  await old.hover()
  await old.getByRole('button',{name:'回复',exact:true}).click()
  await page.locator('.compose .reference').filter({hasText:'旧任务'}).waitFor()
  await editor.fill('收到')
  await send('收到',{replyTo:'prior'})
})

test('粘贴 @ 和人名后再键入空格，不转为派工',async t=>{
  const {editor,send} = await workspace(t)
  await paste(editor,'@小程')
  await editor.press('Space')
  await editor.pressSequentially('仅供参考')
  await send(prefix+'仅供参考')
})

test('手输 @ 后粘贴人名，再按空格仍只发消息',async t=>{
  const {editor,send} = await workspace(t)
  await editor.pressSequentially('@')
  await paste(editor,'小程')
  await editor.press('Space')
  await editor.pressSequentially('示例')
  await send(prefix+'示例')
})

test('粘贴事件没有 data 时，末尾追加正文保留指派，覆盖同一前缀清除指派',async t=>{
  const {editor,mention,send} = await workspace(t)
  await mention()
  await paste(editor,'请整理周报',{nullData:true})
  await send(prefix+'请整理周报',{agentId:'cheng'})
  await mention()
  await editor.selectText()
  await paste(editor,prefix+'这是例句',{nullData:true})
  await send(prefix+'这是例句')
})

test('全选粘贴相同开头的文字不继承被覆盖的自动指派',async t=>{
  const {editor,mention,send} = await workspace(t)
  await mention()
  await editor.pressSequentially('旧内容')
  await editor.selectText()
  await paste(editor,prefix+'仅供参考')
  await send(prefix+'仅供参考')
})

test('旧宿主个人 AI 无离线授权，点击存入待发箱后即使保存草稿期间重连也只入箱',async t=>{
  const release = Promise.withResolvers()
  const {page,editor,submit,sends} = await workspace(t,{offline:true,beforeDraftReply:async data=>{
    await release.promise
    data.online = true
  }})
  const label = await submit.innerText()
  try {
    const pending = page.waitForRequest(r=>r.url().endsWith('/api') && r.postDataJSON().action==='draft' && !!r.postDataJSON().input.text)
    await editor.fill('留待我确认')
    await submit.click()
    await pending
    assert.equal(await editor.isDisabled(),true)
    assert.deepEqual(sends,[])
  } finally { release.resolve() }
  await page.waitForFunction(()=>document.querySelector('.compose textarea')?.value==='')
  assert.equal(sends.length,1)
  assert.equal(sends[0].conversationId,'personal')
  assert.equal(sends[0].text,'留待我确认')
  assert.equal(sends[0].queueOnly,true)
  assert.equal(sends[0].syncOnConnect,undefined)
  assert.equal(label,'存入待发箱')
})

test('个人 AI 仍有离线授权时，纯文字仍可直接发送',async t=>{
  const {editor,send} = await workspace(t,{offline:true,canAskOffline:true})
  await editor.fill('请在本机回答')
  await send('请在本机回答',{conversationId:'personal'})
})

test('支持自动补发的宿主在保存草稿期间重连，沿用点击时的发送方式',async t=>{
  const {editor,submit,sends,send}=await workspace(t,{offline:true,autoSyncMessages:true,
    beforeDraftReply:async data=>{ data.online=true }})
  assert.equal(await submit.innerText(),'发送')
  await editor.fill('请重连后处理')
  await send('请重连后处理',{conversationId:'personal'})
  assert.equal(sends[0].syncOnConnect,true)
  assert.equal(sends[0].privateOnly,undefined)
})

test('自动补发保留个人离线回答语义，普通附件和本人派工仍按待同步消息提交',async t=>{
  const {page,editor,send,sends,mention}=await workspace(t,{offline:true,canAskOffline:true,autoSyncMessages:true})
  await editor.fill('仅在本机回答')
  await send('仅在本机回答',{conversationId:'personal'})
  assert.equal(sends[0].privateOnly,true)
  assert.equal(sends[0].syncOnConnect,undefined)
  await page.locator('.compose input[type=file]').setInputFiles({name:'会议纪要.txt',mimeType:'text/plain',buffer:Buffer.from('测试')})
  await page.locator('.reference').getByText(/重连后自动上传/).waitFor()
  await editor.fill('有附件')
  await send('有附件',{conversationId:'personal'})
  assert.equal(sends[1].privateOnly,undefined)
  assert.equal(sends[1].syncOnConnect,true)
  assert.equal(sends[1].attachment.name,'会议纪要.txt')
  await page.locator('.list .item strong').filter({hasText:'周报项目'}).click()
  await page.locator('.heading h2').filter({hasText:'周报项目'}).waitFor()
  await mention()
  await editor.pressSequentially('核对会议纪要')
  await send(prefix+'核对会议纪要',{agentId:'cheng'})
  assert.equal(sends[2].syncOnConnect,true)
  assert.equal(sends[2].privateOnly,undefined)
})
