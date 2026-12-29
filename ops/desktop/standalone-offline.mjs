// node ops/desktop/standalone-offline.mjs [Windows目录] [--loopback-model]
// Drive the shipped UI and its real local host twice using one disposable Windows profile.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { _electron as electron } from 'playwright-core'
import { sessionEnvironment } from './verify-session.mjs'

const root = resolve(import.meta.dirname,'../..')
const args=process.argv.slice(2).filter(arg=>arg!=='--loopback-model')
if (process.platform!=='win32' || args.length>1)
  throw Error('请在 Windows 运行 node ops/desktop/standalone-offline.mjs [Windows目录] [--loopback-model]')
const packaged = args[0] && resolve(args[0])
const appRoot = packaged ? join(packaged,'resources','app') : root
const executablePath = packaged ? join(packaged,'MaxFoAIchat.exe') : join(root,'node_modules','electron','dist','electron.exe')
if (packaged) {
  const meta = JSON.parse(readFileSync(join(appRoot,'package.json'),'utf8'))
  assert.equal(meta.maxfoStandalone,true,'只测试单机版')
  assert.equal(meta.maxfoCloudUrl,undefined)
  assert.ok(!existsSync(join(appRoot,'desktop','update-source.json')),'离线检查不启动配置了联网更新源的版本')
}
assert.ok(existsSync(join(appRoot,'dist','index.html')),'缺少现有桌面界面资源')
assert.ok(existsSync(executablePath),'未找到 Electron 或单机版可执行文件')

const agent = '小满', group = '离线编审组'
const prompt = '统计字数：甲乙丙A'
const answer = '【本机统计】共 4 个字符，1 行，UTF-8 占 10 字节。'
const groupDraft = '编审组待发草稿', privateDraft = '留给小满的私聊草稿'
const button = (scope,name) => scope.getByRole('button',{name,exact:true})
const editor = page => page.locator('.window textarea[aria-label="输入消息"]:visible')
const heading = (page,name) => page.locator('.window .heading h2').filter({hasText:name})
const log = (...parts) => console.log(new Date().toISOString(),...parts)
const errors = []

async function launch(home,exercise,{preserveImeProfile=false}={}) {
  const start = performance.now()
  // The development launcher selects standalone only when the cloud variable is absent.
  // A packaged standalone must ignore even an invalid configured address.
  const env = sessionEnvironment(home)
  // A third-party Windows IME can outlive the window and keep a log open
  // under USERPROFILE. Only the optional HTTP fixture uses the normal IME
  // profile. TEMP, APPDATA, LOCALAPPDATA and Chromium stay isolated. The
  // two cold starts above the fixture still use a completely empty profile.
  if(preserveImeProfile&&process.env.USERPROFILE)env.USERPROFILE=process.env.USERPROFILE
  for (const name of Object.keys(env)) if (name.toUpperCase()==='PATH') delete env[name]
  env.PATH = join(process.env.SystemRoot,'System32')
  if (packaged) env.MAXFO_CLOUD_URL = 'invalid-cloud-address'
  else env.npm_node_execpath = process.execPath
  const app = await electron.launch({executablePath,cwd:dirname(executablePath),env,timeout:45_000,
    args:[...(packaged?[]:[root]),'--background','--disable-error-dialogs','--disable-background-networking',
      '--user-data-dir='+join(home,'chromium')]})
  const child = app.process()
  try {
    app.context().on('request',request => {
      const url = new URL(request.url())
      if (['http:','https:'].includes(url.protocol) && (url.protocol!=='http:' || url.hostname!=='127.0.0.1'))
        errors.push('发现非本机页面请求')
    })
    const page = await app.firstWindow({timeout:45_000})
    page.setDefaultTimeout(18_000)
    page.on('pageerror',error => errors.push(error.name))
    page.on('websocket',() => errors.push('单机窗口尝试建立 WebSocket 连接'))
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/)
    const win = await app.browserWindow(page)
    await win.evaluate(w => w.webContents.setBackgroundThrottling(false))
    assert.equal(await win.evaluate(w => w.isVisible()),false)
    assert.match(await win.evaluate(w => w.getTitle()),/单机版/)
    const profile = join(home,packaged?'MaxFoAIchat':'MaxFoAIchat-dev','window-standalone')
    assert.equal(await app.evaluate(({app}) => app.getPath('userData')),profile)
    await button(page,'新建').waitFor({timeout:30_000})
    await button(page,'个人设置').waitFor()
    assert.equal(await page.locator('input[type=password],.model-onboarding,dialog[open]').count(),0)
    log(packaged?'便携版':'开发版','直接进入单机工作台',Math.round(performance.now()-start),'ms')
    await exercise(page)
    assert.equal(await win.evaluate(w => w.isVisible()),false)
  } finally {
    // app.quit goes through desktop/main.cjs before-quit and the renderer's draft flush.
    await app.close()
  }
  assert.equal(child.exitCode,0,'桌面程序未正常退出')
  assert.deepEqual(errors,[])
}

async function create(page,kind,name) {
  await button(page,'新建').click()
  await button(page.locator('.menu'),kind).click()
  const modal = page.locator('dialog[open]').last()
  if (kind==='创建智能体') {
    await button(modal,'使用模板').click()
    await modal.getByPlaceholder('为智能体取个名字').fill(name)
    await modal.getByPlaceholder('例如，产品分析师').fill('文字校对')
  } else {
    await modal.getByPlaceholder('输入群名称').fill(name)
    await modal.getByRole('checkbox',{name:/小满/}).check()
    await modal.getByRole('checkbox',{name:/允许加入者/}).check()
  }
  await button(modal,'创建').click()
  await modal.waitFor({state:'hidden'})
  await heading(page,name).waitFor()
}

async function openChat(page,name,draft) {
  await page.locator('button.item strong').filter({hasText:name}).click()
  await heading(page,name).waitFor()
  assert.equal(await editor(page).inputValue(),draft)
}

async function settings(page,change) {
  await button(page,'设置').click()
  await button(page.locator('nav[aria-label="设置分类"]'),'个性化').click()
  await button(page.getByRole('group',{name:'个性化分类'}),'聊天').click()
  const size = page.getByRole('spinbutton',{name:'消息字号',exact:true})
  if (change) {
    assert.notEqual(await size.inputValue(),'18')
    await size.fill('18')
    await button(page,'保存设置').click()
    await page.getByText('个性化设置已保存',{exact:true}).waitFor()
  }
  assert.equal(await size.inputValue(),'18')
  await button(page,'返回聊天').click()
}

async function history(page,size) {
  const mine = page.locator('.window article.post.mine .bubble > p').filter({hasText:prompt})
  const reply = page.locator('.window article.post:not(.mine) .bubble').getByText(answer,{exact:true})
  await mine.waitFor()
  await reply.waitFor({timeout:35_000})
  assert.equal(await mine.count(),1)
  assert.equal(await reply.count(),1)
  assert.equal(await reply.evaluate(el => getComputedStyle(el).fontSize),size)
}

async function firstRun(page) {
  await create(page,'创建智能体',agent)
  await editor(page).fill(prompt)
  await editor(page).press('Enter')
  await history(page,'14px')
  log('小满私聊收到本机工具返回',answer)
  await settings(page,true)
  await history(page,'18px')
  await create(page,'新建项目群',group)
  await editor(page).fill(groupDraft)
  await openChat(page,agent,'')
  await history(page,'18px')
  log('已切换群和私聊，写入不同草稿并立即退出')
  await editor(page).fill(privateDraft)
}

async function reopen(page) {
  await openChat(page,group,groupDraft)
  assert.equal(await page.locator('.window article.post.mine').count(),0)
  await openChat(page,agent,privateDraft)
  await history(page,'18px')
  await settings(page,false)
  assert.equal(await editor(page).inputValue(),privateDraft)
  log('冷启动后私聊历史、群和私聊草稿以及消息字号均已恢复')
}

// This checks the real desktop, local model configuration and Chat Completions
// transport. The HTTP fixture is not a language model or an inference benchmark.
async function loopbackModel(home) {
  const model='offline-loopback-check'
  const token=randomUUID().slice(0,8)
  const question='测试本机连接，请回复当前请求的编号 '+token
  const reply='本机接口收到 '+token
  const calls=[]
  let problem
  const server=createServer(async(req,res)=>{
    try {
      assert.equal(req.method,'POST')
      assert.equal(req.url,'/v1/chat/completions')
      assert.equal(req.headers.authorization,undefined)
      assert.equal(req.headers.cookie,undefined)
      const parts=[]
      for await(const part of req)parts.push(part)
      const {model:chosen,messages}=JSON.parse(Buffer.concat(parts).toString('utf8'))
      assert.equal(chosen,model)
      const test=!calls.length
      if(test)assert.deepEqual(messages,[{role:'user',content:'请只回复 OK。'}])
      else assert.ok(messages.some(m=>m.role==='user'&&m.content.includes(question)))
      calls.push(test?'test':'chat')
      res.writeHead(200,{'Content-Type':'application/json'})
      res.end(JSON.stringify({choices:[{message:{role:'assistant',content:test?'OK':reply},finish_reason:'stop'}]}))
    }catch(error){problem??=error;res.writeHead(400);res.end()}
  })
  server.listen(0,'127.0.0.1')
  try {
    await once(server,'listening')
    const address='http://127.0.0.1:'+server.address().port+'/v1'
    const received=page=>page.locator('.window article.post:not(.mine) .bubble').getByText(reply,{exact:true})
    const openWindow=exercise=>launch(home,exercise,{preserveImeProfile:true})
    await openWindow(async page=>{
      await button(page,'连接模型').click()
      const form=page.getByRole('dialog',{name:'连接模型'})
      await button(form,'使用 API').click()
      await form.getByLabel('接口地址',{exact:true}).fill(address)
      await form.getByLabel('模型名称',{exact:true}).fill(model)
      assert.equal(await form.getByLabel('API Key',{exact:true}).inputValue(),'')
      await button(form,'基础岗位只选对话').click()
      await button(form,'确认使用并保存').click()
      await form.waitFor({state:'hidden'})
      await page.locator('.list .footer').getByText(model,{exact:true}).click()
      const profile=page.locator('article.profile').filter({hasText:model})
      await button(profile,'测试').click()
      await profile.locator('.test-result.success').waitFor()
      assert.deepEqual(calls,['test'])
      await button(page,'返回聊天').click()
      await create(page,'创建智能体',agent)
      await editor(page).fill(question)
      await editor(page).press('Enter')
      await received(page).waitFor()
      assert.deepEqual(calls,['test','chat'])
    })
    await openWindow(async page=>{
      await openChat(page,agent,'')
      await received(page).waitFor()
      assert.equal(await received(page).count(),1)
      await page.locator('.list .footer').getByText(model,{exact:true}).waitFor()
      assert.deepEqual(calls,['test','chat'])
    })
    log('本机模拟接口验收通过。未填密钥，连接测试和私聊各一次，重开后不重放。')
  } catch(error) {throw problem??error}
  finally {server.close();server.closeAllConnections()}
}

const cache = join(root,'.cache')
mkdirSync(cache,{recursive:true})
const home = mkdtempDisposableSync(join(cache,'offline-'))
const clean = () => home.remove()
process.once('exit',clean)
try {
  await launch(home.path,firstRun)
  await launch(home.path,reopen)
  if(process.argv.includes('--loopback-model')){
    const second=join(home.path,'separate')
    mkdirSync(second)
    await loopbackModel(second)
  }
} finally {
  process.off('exit',clean)
  clean()
}
log('单机离线验证通过，临时用户目录已清理')
