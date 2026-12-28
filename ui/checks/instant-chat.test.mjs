/** Full renderer in an isolated browser. Only the local /api boundary is simulated. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

let browser, script, style
before(async () => {
  const root = resolve(import.meta.dirname, '..')
  const {output} = await build({
    root, configFile:false, logLevel:'error', plugins:[vue()],
    build:{write:false, cssCodeSplit:false, rollupOptions:{input:resolve(root,'main.ts'), output:{inlineDynamicImports:true}}}
  })
  script = output.find(o => o.type==='chunk').code
  style = output.find(o => o.fileName.endsWith('.css')).source
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const failures = []
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { browser = await chromium.launch({executablePath,channel,headless:true}); return }
    catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(() => browser?.close())

function installHost() {
  const rooms = ['甲群','乙群'].map((title,i) => ({
    id:i ? 'B' : 'A', title, kind:'group', ownerId:'owner', memberIds:['owner','me'], agentIds:[],
    viewKey:'admission-'+i, revision:7, archived:false, draft:'', unread:0, lastAt:0, lastText:''
  }))
  const data = {
    session:{accountId:'me',username:'小林',deviceId:'pc',locked:false}, online:true, mode:'embedded',
    activeId:'A', conversations:rooms, messages:[], outbox:[], projects:[], todos:[], requests:[], links:[],
    agents:[], friends:[], collaborations:[], devices:[{id:'pc',current:true,trusted:true,revoked:false}]
  }
  const hold = new Set(['send','send.wait'])
  const waiting = []
  const sends = [], outboxCalls = []
  const waits = []
  const sendingIds = () => data.messages.filter(m => m.status==='sending').map(m => m.clientId)
  window.host = {
    data, hold, sends, waits, outboxCalls,
    refresh() { window.dispatchEvent(new Event('online')) },
    release(action, snapshot) {
      const index = waiting.findIndex(row => row.action===action)
      if (index<0) throw new Error('没有等待中的 '+action)
      const [row] = waiting.splice(index,1)
      row.resolve(structuredClone(snapshot ?? row.snapshot))
    },
    stored() {
      const request = waiting.find(row => row.action==='send')
      if (!request) throw new Error('尚未收到发送请求')
      return request.snapshot.messages.at(-1)
    },
    accept(track=false) {
      data.messages.push(this.stored())
      if (track) data.sendingIds = sendingIds()
      this.release('send',data)
    },
    queue(release=true) {
      const stored={...this.stored(),status:'pending'}
      data.messages.push(stored)
      const request=sends.find(input=>input.requestId===stored.clientId)
      data.outbox.push({id:stored.clientId,conversationId:stored.conversationId,text:stored.text,
        createdAt:stored.createdAt,status:'pending',...(request.syncOnConnect&&{autoSync:true})})
      if(release)this.release('send',data)
      else this.refresh()
    },
    deliver(count=data.messages.length) {
      data.messages = data.messages.map((m,i) => i<count ? {...m,id:'remote-'+i,status:'sent',seq:i+1} : m)
      if (data.sendingIds) {
        data.sendingIds = sendingIds()
        if (!data.sendingIds.length) delete data.sendingIds
        // Even an earlier, cancelled wait may still return a response.
        while (waiting.some(row => row.action==='send.wait')) this.release('send.wait',data)
      }
    }
  }
  window.fetch = async (url,{body}) => {
    const {action,input} = JSON.parse(body)
    if (url!=='/api') throw new Error('意外请求 '+url)
    if (action==='open') data.activeId = input.conversationId
    if (action==='send.wait') waits.push(input)
    if (action.startsWith('outbox.')) {
      outboxCalls.push({action,input})
      const row=data.outbox.find(item=>item.id===input.id)
      if (action==='outbox.edit') {
        row.text=input.text
        data.messages.find(m=>m.clientId===row.id).text=input.text
      } else {
        data.outbox=data.outbox.filter(item=>item!==row)
        data.messages=data.messages.filter(m=>m.clientId!==row.id)
      }
    }
    const snapshot = structuredClone(data)
    if (action==='send') {
      sends.push(input)
      const {requestId,conversationId,text} = input
      snapshot.messages.push({id:'local-'+requestId,clientId:requestId,conversationId,text,mine:true,
        senderId:data.session.accountId,senderName:data.session.username,createdAt:Date.now(),seq:0,status:'sending'})
    }
    const result = hold.has(action)
      ? await new Promise(resolve => waiting.push({action,input,snapshot,resolve}))
      : snapshot
    if (result.error) return {ok:false,status:400,json:async () => result}
    return {ok:true,status:200,json:async () => ({data:result})}
  }
}

async function chat(t) {
  const page = await browser.newPage({offline:true,locale:'zh-CN',viewport:{width:1180,height:780}})
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  t.after(async () => { await page.close(); assert.deepEqual(errors,[]) })
  page.setDefaultTimeout(6000)
  await page.route('**/*', route => route.request().url()==='http://localhost/'
    ? route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    : route.abort())
  await page.goto('http://localhost/')
  const start = Date.now()
  await page.clock.install({time:start})
  await page.clock.pauseAt(start+5000)
  await page.evaluate(installHost)
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  const input = page.getByRole('textbox',{name:'输入消息',exact:true})
  await input.waitFor()
  const send = async text => { await input.fill(text); await page.keyboard.press('Enter') }
  const open = title => page.locator('.list .item').filter({hasText:title}).click()
  return {page,input,send,open}
}

// Read the DOM once, without waiting for a successful render or refocusing the editor.
async function check(page, rows, draft='', checkFocus=true) {
  const actual = await page.evaluate(() => {
    const input = document.querySelector('textarea[aria-label="输入消息"]')
    const posts = [...document.querySelectorAll('.feed .post')]
    const rows = posts.map(p => {
      const status = p.querySelector('.status')
      const label = status && [...status.childNodes].find(n => n.nodeType===Node.TEXT_NODE && n.textContent.trim())
      return [p.querySelector('.bubble p')?.innerText,label?.textContent.trim() ?? '']
    })
    return {
      rows,
      mine:posts.every(p => p.matches('.mine') && p.checkVisibility()),
      draft:input.value, editable:!input.disabled && !input.readOnly, focused:input===document.activeElement
    }
  })
  const {focused,...view} = actual
  if (checkFocus) assert.equal(focused,true,'输入框应保持焦点')
  assert.deepEqual(view,{rows,mine:true,draft,editable:true})
}

test('慢回执期间回车立即显示，连续两次同文独立发送，旧同步和回执均保留第三条输入', async t => {
  const {page,send} = await chat(t)
  await page.evaluate(() => {
    host.hold.add('state')
    host.data.notice = '过时的同步结果'
    host.refresh()
    host.hold.delete('state')
    delete host.data.notice
  })
  const pending = ['收到','发送中']
  await send('收到')
  await check(page,[pending])
  await page.keyboard.insertText('收到')
  await page.keyboard.press('Enter')
  await check(page,[pending,pending])
  await page.keyboard.insertText('下一条还在写')
  await page.clock.fastForward(3000)
  await check(page,[pending,pending],'下一条还在写')
  await page.evaluate(() => host.accept())
  await check(page,[pending,pending],'下一条还在写')
  await page.evaluate(() => host.release('state'))
  assert.equal(await page.getByText('过时的同步结果').count(),0)
  await check(page,[pending,pending],'下一条还在写')
  await page.evaluate(() => host.accept())
  const sends = await page.evaluate(() => host.sends)
  assert.equal(sends.length,2)
  for (const {text,conversationId,viewKey,revision,background,requestId} of sends) {
    assert.deepEqual({text,conversationId,viewKey,revision,background},
      {text:'收到',conversationId:'A',viewKey:'admission-0',revision:7,background:true})
    assert.ok(requestId)
  }
  assert.notEqual(sends[0].requestId,sends[1].requestId)
  await check(page,[pending,pending],'下一条还在写')
  await page.evaluate(() => { host.deliver(1); host.refresh() })
  await check(page,[['收到',''],pending],'下一条还在写')
  await page.evaluate(() => { host.deliver(); host.refresh() })
  await check(page,[['收到',''],['收到','']],'下一条还在写')
})

test('保存草稿不阻塞回车，先同步到已发消息后迟到的接单回执不能让气泡回退或重复', async t => {
  const {page,input} = await chat(t)
  await page.evaluate(() => host.hold.add('draft'))
  await input.fill('先到的确认')
  await page.clock.fastForward(1000)
  await page.keyboard.press('Enter')
  await check(page,[['先到的确认','发送中']])
  await page.keyboard.insertText('继续写')
  await page.evaluate(() => { host.hold.delete('draft'); host.release('draft') })
  await check(page,[['先到的确认','发送中']],'继续写')
  await page.evaluate(() => {
    host.data.messages = [host.stored()]
    host.deliver()
    host.refresh()
  })
  await check(page,[['先到的确认','']],'继续写')
  await page.evaluate(() => host.release('send'))
  await check(page,[['先到的确认','']],'继续写')
  assert.equal(await page.evaluate(() => host.sends.length),1)
})

test('后台等待回执时仍可连发，两次确认分别更新气泡，无需等下次轮询', async t => {
  const {page,send} = await chat(t)
  await send('早上好')
  await page.evaluate(() => host.accept(true))
  await page.clock.fastForward(250)
  await check(page,[['早上好','发送中']])
  const {ids,requestId} = await page.evaluate(() => ({ids:host.waits[0]?.ids,requestId:host.sends[0].requestId}))
  assert.deepEqual(ids,[requestId])
  await page.keyboard.insertText('第二条')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('后续输入')
  await page.evaluate(() => host.accept(true))
  await check(page,[['早上好','发送中'],['第二条','发送中']],'后续输入')
  await page.evaluate(() => host.deliver(1))
  await check(page,[['早上好',''],['第二条','发送中']],'后续输入')
  await page.clock.fastForward(250)
  await page.evaluate(() => host.deliver())
  await check(page,[['早上好',''],['第二条','']],'后续输入')
})

test('本机拒绝旧请求时只标记失败的气泡，新草稿仍可继续编辑', async t => {
  const {page,input,send} = await chat(t)
  await send('旧请求')
  await page.keyboard.insertText('新草稿')
  await page.evaluate(() => host.release('send',{error:'成员范围已变化，请核对后重新发送'}))
  await page.keyboard.insertText('继续写')
  await check(page,[['旧请求','发送失败']],'新草稿继续写')
  const recover = page.getByRole('button',{name:'取回输入框'})
  await recover.click()
  await check(page,[['旧请求','发送失败']],'新草稿继续写',false)
  await input.fill('')
  await recover.click()
  await check(page,[],'旧请求',false)
  assert.equal(await page.evaluate(() => host.sends.length),1)
})

test('来回切群保留各自草稿和发送中气泡，撤权后再次加入不会恢复旧内容', async t => {
  const {page,input,send,open} = await chat(t)
  await send('仅甲群可见')
  await page.keyboard.insertText('甲群草稿')
  await open('乙群')
  await check(page,[],'',false)
  await input.fill('乙群草稿')
  await open('甲群')
  await check(page,[['仅甲群可见','发送中']],'甲群草稿',false)
  await page.evaluate(() => { host.data.conversations[0].viewerMembershipStale = true; host.refresh() })
  assert.equal(await page.locator('.feed .post').count(),0)
  await open('乙群')
  await check(page,[],'乙群草稿',false)
  const old = await page.evaluate(() => {
    const [old] = host.data.conversations.splice(0,1)
    host.refresh()
    return old
  })
  assert.equal(await page.locator('.list .item').count(),1)
  await page.evaluate(old => {
    host.data.conversations.push({...old,viewKey:'readmitted',revision:9,viewerMembershipStale:undefined})
    host.refresh()
  },old)
  await open('甲群')
  await check(page,[],'',false)
  await input.fill('重新加入后的草稿')
  await page.evaluate(() => host.release('send'))
  await check(page,[],'重新加入后的草稿')
})

test('切换账号时清除本地发送中消息，旧账号延迟返回不能覆盖新输入', async t => {
  const {page,input,send} = await chat(t)
  await send('旧账号消息')
  await page.keyboard.insertText('旧草稿')
  await check(page,[['旧账号消息','发送中']],'旧草稿')
  await page.evaluate(() => {
    host.data.session = {accountId:'new',username:'小张',deviceId:'pc',locked:false}
    host.data.conversations[0].memberIds = ['owner','new']
    host.refresh()
  })
  await check(page,[],'',false)
  await input.fill('新账号草稿')
  await page.evaluate(() => host.release('send'))
  await check(page,[],'新账号草稿')
  assert.equal(await page.locator('.self').getAttribute('title'),'小张')
})

test('离线发送立即显示待同步，重连不等于送达，迟到的接单回执不能覆盖新草稿或让原消息回退', async t => {
  const {page,send} = await chat(t)
  await page.evaluate(()=>{ Object.assign(host.data,{autoSyncMessages:true,online:false}); host.refresh() })
  await page.locator('.send-row').getByText('重连后自动发送').waitFor()
  await send('等重连再送达')
  const waiting=['等重连再送达','待同步']
  await check(page,[waiting])
  await page.keyboard.insertText('后续草稿')
  await page.evaluate(()=>host.queue(false))
  await check(page,[waiting],'后续草稿')
  await page.evaluate(()=>{ host.data.online=true; host.refresh() })
  await check(page,[waiting],'后续草稿')
  await page.evaluate(()=>{
    host.data.outbox=[]
    host.data.messages[0].status='sending'
    host.refresh()
  })
  await check(page,[['等重连再送达','发送中']],'后续草稿')
  await page.evaluate(()=>{host.deliver(); host.refresh()})
  await check(page,[['等重连再送达','']],'后续草稿')
  await page.evaluate(()=>host.release('send'))
  await check(page,[['等重连再送达','']],'后续草稿')
  assert.equal(await page.locator('.toast').filter({hasText:/待发箱|待同步|手动发送/}).count(),0)
  const [request]=await page.evaluate(()=>host.sends)
  assert.equal(request.syncOnConnect,true)
  assert.equal(request.queueOnly,undefined)
  assert.equal(request.privateOnly,undefined)
  assert.deepEqual(await page.evaluate(()=>host.outboxCalls),[])
})

test('待同步消息可编辑和删除，需核对的消息在气泡与待发箱中都给出原因，仅单独选中才可手动发送', async t => {
  const {page,send} = await chat(t)
  await page.evaluate(()=>{ host.data.autoSyncMessages=true; host.refresh() })
  await send('连接中断的消息')
  await page.evaluate(()=>{ host.data.online=false; host.queue() })
  await check(page,[['连接中断的消息','待同步']])
  const request=await page.evaluate(()=>host.sends[0])
  assert.equal(request.syncOnConnect,true)
  assert.equal(request.queueOnly,undefined)
  const inbox=page.getByRole('dialog',{name:'待发箱'})
  const button=name=>inbox.getByRole('button',{name,exact:true})
  const manual=inbox.getByRole('button',{name:/发送所选/})
  await page.locator('.feed .status button').click()
  await inbox.getByText('待同步',{exact:true}).waitFor()
  assert.equal(await manual.count(),0)
  await button('编辑').click()
  await inbox.getByText(/编辑不会暂停自动发送/).waitFor()
  await inbox.getByRole('textbox').fill('离线修订')
  await button('保存修改').click()
  await inbox.getByText('离线修订',{exact:true}).waitFor()
  const automatic=inbox.getByRole('checkbox',{name:/离线修订/})
  await automatic.check()
  await button('删除').click()
  await inbox.getByRole('status').filter({hasText:/删除会取消自动发送/}).waitFor()
  await button('取消').click()
  await page.evaluate(()=>{
    host.data.online=true
    const item={...host.data.outbox[0],id:'other',text:'确认内容',autoSync:undefined,syncIssue:'需重新确认内容'}
    host.data.outbox.push(item)
    host.data.messages.push({...host.data.messages[0],id:'local-other',clientId:'other',text:item.text})
    host.refresh()
  })
  assert.ok(!await automatic.isChecked())
  const issue=inbox.getByRole('checkbox',{name:/需核对.*需重新确认内容/})
  await issue.check()
  await automatic.check()
  assert.equal(await manual.count(),0)
  await automatic.uncheck()
  assert.ok(await button('发送所选（1）').isEnabled())
  await button('关闭').click()
  await page.locator('.feed .status').filter({hasText:'需核对 · 需重新确认内容'}).getByRole('button').click()
  await automatic.check()
  await button('删除').click()
  await button('确认删除').click()
  await automatic.waitFor({state:'hidden'})
  await issue.check()
  await button('发送所选（1）').click()
  await inbox.waitFor({state:'hidden'})
  assert.deepEqual(await page.evaluate(()=>host.outboxCalls),[
    {action:'outbox.edit',input:{id:request.requestId,text:'离线修订'}},
    {action:'outbox.delete',input:{id:request.requestId}},
    {action:'outbox.send',input:{id:'other'}},
  ])
})

test('自动发送开始后旧编辑框停止保存，未提交的修改仍可复制', async t=>{
  const {page,send}=await chat(t)
  await page.evaluate(()=>{ Object.assign(host.data,{autoSyncMessages:true,online:false}); host.refresh() })
  await send('即将发送')
  await page.evaluate(()=>host.queue())
  await page.locator('.feed .status button').click()
  const inbox=page.getByRole('dialog',{name:'待发箱'})
  await inbox.getByRole('button',{name:'编辑'}).click()
  const editor=inbox.getByRole('textbox')
  await editor.fill('未保存的修改')
  await page.evaluate(()=>{
    host.data.online=true
    host.data.outbox=[]
    host.data.messages[0].status='sending'
    host.data.sendingIds=[host.data.messages[0].clientId]
    host.refresh()
  })
  await inbox.getByRole('alert').filter({hasText:'无法保存'}).waitFor()
  assert.equal(await editor.inputValue(),'未保存的修改')
  assert.ok(await inbox.getByRole('button',{name:'保存修改'}).isDisabled())
  await inbox.getByRole('button',{name:'取消编辑'}).click()
  await inbox.getByText(/消息正在发送/).waitFor()
  assert.deepEqual(await page.evaluate(()=>host.outboxCalls),[])
})

test('收件范围已改变时立即停止提示自动发送，暂停回执到达后清除旧勾选',async t=>{
  const {page,send}=await chat(t)
  await page.evaluate(()=>{ Object.assign(host.data,{autoSyncMessages:true,online:false}); host.refresh() })
  await send('仅原群成员可见')
  await page.evaluate(()=>host.queue())
  await page.evaluate(()=>{
    host.data.online=true
    host.data.outbox[0].audienceChanged=true
    host.refresh()
  })
  const status=page.locator('.feed .status')
  assert.match(await status.innerText(),/需核对.*收件范围/)
  await status.getByRole('button',{name:'待发箱'}).click()
  const inbox=page.getByRole('dialog',{name:'待发箱'})
  const item=inbox.getByRole('checkbox',{name:/收件范围/})
  await item.check()
  assert.doesNotMatch(await inbox.innerText(),/待同步|将自动发送/)
  assert.equal(await inbox.getByRole('button',{name:'编辑'}).count(),0)
  await inbox.getByRole('button',{name:'删除'}).click()
  await page.evaluate(()=>{
    const item=host.data.outbox[0]
    delete item.autoSync
    item.syncIssue='成员范围已改变，请重新确认消息。'
    host.refresh()
  })
  assert.ok(!await item.isChecked())
  assert.equal(await inbox.getByRole('button',{name:'确认删除'}).count(),0)
  await item.check()
  assert.ok(await inbox.getByRole('button',{name:'发送所选（1）'}).isDisabled())
  assert.deepEqual(await page.evaluate(()=>host.outboxCalls),[])
})

test('旧宿主快速发送路径保持仅入箱，重连后仍需手动确认原消息',async t=>{
  const {page,send}=await chat(t)
  await page.evaluate(()=>{ host.data.online=false; host.refresh() })
  await page.locator('.send-row').getByRole('button',{name:'存入待发箱'}).waitFor()
  await send('旧版草稿')
  await page.evaluate(()=>host.queue())
  const request=await page.evaluate(()=>host.sends[0])
  assert.equal(request.queueOnly,true)
  assert.equal(request.syncOnConnect,undefined)
  await check(page,[['旧版草稿','待发送']])
  await page.locator('.feed .status button').click()
  const inbox=page.getByRole('dialog',{name:'待发箱'})
  const selected=inbox.getByRole('checkbox',{name:/旧版草稿/})
  const manual=inbox.getByRole('button',{name:'发送所选（1）'})
  await selected.check()
  assert.ok(await manual.isDisabled())
  await page.evaluate(()=>{host.data.online=true;host.refresh()})
  assert.ok(!await selected.isChecked())
  assert.deepEqual(await page.evaluate(()=>host.outboxCalls),[])
  await selected.check()
  await manual.click()
  await inbox.waitFor({state:'hidden'})
  assert.deepEqual(await page.evaluate(()=>host.outboxCalls),[{action:'outbox.send',input:{id:request.requestId}}])
})
