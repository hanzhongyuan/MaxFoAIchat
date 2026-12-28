import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { createCloud } from '../src/cloud/index.ts'
import { SyncClient } from '../src/app/sync/index.ts'
import { Session } from '../src/host/session.ts'
import { MemoryLibrary } from '../src/host/library.ts'
import { Rooms } from '../src/host/rooms.ts'
import { installation } from '../src/host/config.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { createUiTestDirectory } from '../ui/checks/test-directory.mjs'

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath: process.env.MAXFO_TEST_BROWSER })
  const failures = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless:true }) }
    catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures, '请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

test('个人记忆 · 断线编辑、重连自动核对、同号异版保护和放弃冲突稿', { timeout:120_000 }, async t => {
  const root = createUiTestDirectory(t)
  const db = new SqliteStore()
  root.defer(() => db.close())
  const cloud = createCloud(db, { files:{ objectRoot:join(root.path, 'objects') } })
  let online = true
  let invalidate
  const offlineCalls = []
  const desk = new Session(installation(join(root.path, 'main'),'remote',randomBytes(32).toString('base64')), {
    authenticate:cloud.authenticate,
    call:async (action,input,token) => {
      if (!online) {
        offlineCalls.push(action)
        throw new Error('CLOUD_UNAVAILABLE')
      }
      return cloud.call(action,input,token)
    },
    watch(token,changed) { invalidate=changed; return () => {} },
  })
  root.defer(() => desk.close())
  const account = { username:'离线编辑', password:randomUUID() }
  const first = await desk.call('register',account)
  const scopeId = first.data.session.accountId
  const {result:original} = await desk.call('memory.save',{scopeId,text:'月报的原始格式'})
  await desk.call('memory.propose',{scopeId,text:'候选使用短句'})
  const peer = new SyncClient({deviceId:'peer', masterKey:randomBytes(32), call:cloud.call, openStore:()=>new SqliteStore()})
  root.defer(() => peer.expire())
  await peer.login(account.username,account.password)
  await peer.unlockHistory(first.result.recoveryKey)
  const lib = new MemoryLibrary(peer, new Rooms(peer,await peer.refresh(),randomBytes(32)))
  root.defer(() => lib.close())
  await lib.refresh()

  const entry = [
    "import {createApp,h,shallowRef,nextTick} from 'vue'",
    "import MemoryPanel from '/ui/features/MemoryPanel.vue'",
    "import '/ui/style.css'",
    "import '/ui/features/features.css'",
    "const state=shallowRef()",
    "window.update=async data=>{state.value=data;await nextTick()}",
    "const command=async (action,input)=>{const reply=await window.memory(action,input);await window.update(reply.data);return reply.result}",
    "createApp({render:()=>state.value&&h(MemoryPanel,{state:state.value,command})}).mount('#app')",
  ].join('\n')
  const {output} = await build({
    root:resolve(import.meta.dirname,'..'), configFile:false, publicDir:false, logLevel:'error',
    plugins:[vue(),{name:'memory-panel-spec',resolveId(name){if(name==='spec')return name},
      load(name){if(name==='spec')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'spec',output:{inlineDynamicImports:true}}},
  })
  const browser = await launch()
  root.defer(() => browser.close())
  const context = await browser.newContext({offline:true,serviceWorkers:'block',viewport:{width:360,height:760},locale:'zh-CN'})
  root.defer(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(12_000)
  const errors = []
  const commands = []
  page.on('pageerror', error=>errors.push(error.message))
  await page.route('**/*',route=>{
    if (route.request().url()==='http://localhost/') return route.fulfill({
      contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app" class="mf-content"></div>',
    })
    errors.push('意外浏览器请求')
    return route.abort()
  })
  const panel = ({session,online,canAskOffline,memories,memoryOutbox}) =>
    ({session,online,canAskOffline,memories,memoryOutbox,conversations:[]})
  await page.exposeFunction('memory',async(action,input)=>{
    commands.push({action,input})
    const {data,result} = await desk.call(action,input)
    return {data:panel(data),result}
  })
  await page.goto('http://localhost/')
  await page.addStyleTag({content:output.find(o=>o.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(o=>o.type==='chunk').code})
  await page.waitForFunction(()=>typeof window.update==='function')
  const refresh = async () => {
    invalidate()
    const {data}=await desk.call('state',{})
    assert.equal(data.online,online)
    await page.evaluate(state=>window.update(state),panel(data))
    return data
  }
  const dialog=page.getByRole('dialog')
  const button=(name,scope=page)=>scope.getByRole('button',{name,exact:true})
  const click=(name,scope)=>button(name,scope).click()
  const row=text=>page.locator('.mf-block').filter({hasText:text})
  const closed=()=>dialog.waitFor({state:'hidden'})
  const fill=async text=>{
    const field=dialog.locator('textarea')
    await field.click()
    await field.fill(text)
    await click('确认生效',dialog)
    await closed()
  }
  online=false
  const disconnected=await refresh()
  assert.equal(disconnected.canAskOffline,true)
  await page.getByText(/离线修改立即在本机生效/).waitFor()
  await click('新增记忆')
  await fill('本机新增约定')
  await row('本机新增约定').getByText('待同步').waitFor()
  await click('确认', row('候选使用短句'))
  await click('确认生效',dialog)
  await closed()
  await click('编辑',row('月报的原始格式'))
  await fill('我的月报离线稿')
  assert.equal(commands.at(-1).input.revisionKey,original.revisionKey)
  await click('修订记录',row('我的月报离线稿'))
  await dialog.getByText('月报的原始格式',{exact:true}).waitFor()
  await dialog.getByText('我的月报离线稿',{exact:true}).waitFor()
  await click('完成',dialog)
  await click('删除',row('本机新增约定'))
  await click('确认删除',dialog)
  await closed()
  await page.getByText(/本机有 2 项变更待同步/).waitFor()
  assert(!offlineCalls.includes('chat.archiveHistory'))
  await click('编辑',row('我的月报离线稿'))
  await dialog.locator('textarea').fill('旧窗口继续编辑')
  const remote=await lib.command('memory.save',{...original,text:'其他设备的月报格式'})
  online=true
  const synced=await refresh()
  assert.equal(synced.memoryOutbox.length,1)
  assert.equal(synced.memoryOutbox[0].status,'conflict')
  await dialog.getByText(/记忆版本或权限已变化/).waitFor()
  assert(await button('确认生效',dialog).isDisabled())
  await click('取消',dialog)
  await page.getByText('其他设备的月报格式',{exact:true}).waitFor()
  await page.getByText(/本机修改未同步/).waitFor()
  await click('放弃本机稿')
  await click('取消',dialog)
  await page.getByText('我的月报离线稿',{exact:true}).waitFor()
  await click('放弃本机稿')
  await click('确认放弃',dialog)
  await closed()
  await page.getByText('我的月报离线稿',{exact:true}).waitFor({state:'hidden'})
  const final=await refresh()
  assert.equal(final.memoryOutbox?.length??0,0)
  assert.deepEqual(final.memories.find(row=>row.id===remote.id),remote)
  await lib.refresh()
  assert.deepEqual(lib.view(),final.memories)
  assert(!JSON.stringify(await peer.syncPrivate()).includes('我的月报离线稿'))
  assert.equal(commands.filter(c=>c.action==='memory.discard').length,1)
  assert.deepEqual(errors,[])
})
