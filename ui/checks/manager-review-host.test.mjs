/** Real desktop gateway and browser. Only the model responses are local fixtures. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { openApp } from '../../src/host/main.ts'
import { createUiTestDirectory } from './test-directory.mjs'
import { addLocalProfile, roleModel } from './model-settings.mjs'

const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const click=(scope,name)=>button(scope,name).click()
async function launch(){
  const errors=[],executablePath=process.env.MAXFO_TEST_BROWSER
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try{return await chromium.launch({executablePath,channel,headless:true})}
    catch(e){errors.push(e)}
  }
  throw new AggregateError(errors,'请安装 Chrome 或 Edge，或用 MAXFO_TEST_BROWSER 指定 Chromium')
}

test('桌面默认 · 管理员重试验收、追问与补做、无文件交付、手动另存与授权自动保存', {timeout:180_000},async t=>{
  const tmp=createUiTestDirectory(t)
  const home=join(tmp.path,'account'),webRoot=join(tmp.path,'ui')
  const calls=[],errors=[],submitted=[],reviews=[]
  const first='列出西区 30 元和东区 20 元的销售额合计。',second='列出第一组 12 人和第二组 16 人的总人数。'
  const answers=['西区 30 元，东区 20 元，销售额合计 50 元。','第一组 12 人，第二组 16 人，共 28 人。']
  const reason='两区金额和合计相符。'
  const third='上期收货 3 箱，列出两期收货总箱数和算式。'
  const question='本期实际收货多少箱？',reply='本期收货 6 箱。',revision='请补上两期相加的算式。'
  const versions=['上期 3 箱，本期数据缺失。','两期共 9 箱。','两期合计 3 + 6 = 9 箱。']
  const redo=Promise.withResolvers()
  const server=createServer(async(req,res)=>{
    try{
      assert.equal(req.method,'POST')
      assert.equal(req.url,'/v1/chat/completions')
      const body=[]
      for await(const part of req)body.push(part)
      const packet=JSON.parse(Buffer.concat(body).toString('utf8'))
      let content
      if(packet.messages.some(m=>m.role==='system' && m.content.includes('本轮只审核本任务的候选成果'))){
        const material=JSON.parse(packet.messages.at(-1).content)
        reviews.push(material)
        if(material.title===third){
          const index=reviews.filter(r=>r.title===third).length-1
          assert.equal(material.content,versions[index])
          if(index)assert.ok(material.requirements.some(v=>v.includes(reply)))
          content=JSON.stringify([{decision:'clarify',reason:question},{decision:'revise',reason:revision},
            {decision:'deliver',reason:'箱数和算式相符。'}][index])
        }else{
          assert.equal(material.content,answers[material.title===first?0:1])
          content=reviews.length===1?'{}':JSON.stringify({decision:'deliver',reason:material.title===first?reason:'分组与总人数相符。'})
        }
      }else{
        const title=[third,second,first].find(s=>packet.messages.some(m=>m.content.includes(s)))
        assert.ok(title)
        submitted.push(title)
        if(title===third){
          const index=submitted.filter(s=>s===third).length-1
          if(index)assert.ok(packet.messages.some(m=>m.content.includes(index===1?reply:revision)))
          if(index===2)await redo.promise
          content='[[RESULT]]\n'+versions[index]
        }else content='[[RESULT]]\n'+answers[title===first?0:1]
      }
      res.writeHead(200,{'content-type':'application/json'})
      res.end(JSON.stringify({model:packet.model,choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}))
    }catch(e){errors.push(e.message);res.writeHead(400);res.end()}
  })
  let app,browser
  tmp.defer(async()=>{
    redo.resolve()
    await browser?.close()
    await app?.close()
    await new Promise(done=>{server.close(done);server.closeAllConnections()})
  })
  await build({root:resolve(import.meta.dirname,'..'),configFile:false,plugins:[vue()],base:'./',logLevel:'error',
    build:{target:'es2023',outDir:webRoot,emptyOutDir:false}})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  assert.ok(server.address().port)
  app=await openApp({home,webRoot})
  browser=await launch()
  const page=await browser.newPage({viewport:{width:1320,height:820},locale:'zh-CN'})
  page.setDefaultTimeout(18_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    const url=new URL(route.request().url())
    if(url.origin!==app.url){errors.push('意外的站外请求');return route.abort()}
    if(url.pathname==='/api'){
      const {action,input}=route.request().postDataJSON()
      if(action.startsWith('project.'))calls.push({action,input})
    }
    return route.continue()
  })
  await page.goto(app.url)
  const modal=page.locator('dialog[open]').last()
  const closed=()=>modal.waitFor({state:'hidden'})
  const publish=async title=>{
    await click(page,'发布计划')
    await modal.getByLabel('任务 1 的工作要求').fill(title)
    await click(modal,'发布计划')
    await closed()
    return page.locator('button.task').filter({hasText:title})
  }
  const snapshot=()=>page.evaluate(async()=>{
    const reply=await fetch('/api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'state',input:{}})})
    const {data}=await reply.json()
    return {project:data.projects.find(p=>p.conversationId===data.activeId),workspace:data.settings.workspace,todos:data.todos}
  })
  await click(page,'注册账号')
  await page.getByRole('textbox',{name:'用户名'}).fill('本机验收联测')
  await page.locator('[name=password]').fill(randomUUID())
  await click(page,'注册并登录')
  await click(modal,'进入协作台')
  await click(page,'新建')
  await click(page.locator('.menu'),'创建智能体')
  await click(modal,'使用模板')
  await modal.getByPlaceholder('为智能体取个名字').fill('小月')
  await modal.getByPlaceholder('例如，产品分析师').fill('数据核对')
  await click(modal,'创建')
  await closed()
  await click(page,'设置')
  await click(page,'模型')
  await addLocalProfile(page,'http://127.0.0.1:'+server.address().port+'/v1','季报模型')
  await click(page,'分配岗位')
  await page.getByText(/离线演示无法验收群任务/).waitFor()
  await roleModel(page,'日常对话').selectOption({label:'季报模型'})
  const notice=/AI 管理员验收普通群任务时，模型会收到本任务的目标、标题、验收标准、具体要求、可用证据和候选正文/
  await page.getByText(notice).waitFor()
  await click(page,'保存岗位')
  await modal.getByText(notice).waitFor()
  await click(modal,'确认保存')
  await closed()
  await click(page,'返回聊天')
  await click(page,'新建')
  await click(page.locator('.menu'),'新建项目群')
  await modal.getByPlaceholder('输入群名称').fill('季报')
  await modal.getByPlaceholder('可选，说明要完成的工作和交付要求').fill('根据各任务要求核对各项合计。')
  await modal.locator('label').filter({hasText:'小月'}).locator('input').check()
  await modal.getByRole('checkbox',{name:/允许加入者/}).check()
  await click(modal,'创建')
  await closed()
  await page.locator('.heading h2').filter({hasText:'季报'}).waitFor()
  await click(page,'任务')
  const {workspace,project}=await snapshot()
  assert.ok(resolve(workspace).startsWith(home+sep))
  assert.equal(project.managerReview,true)
  const row=await publish(first)
  await row.getByText('验收受阻',{exact:true}).waitFor()
  await page.locator('.heading .line').getByText('验收受阻 1').waitFor()
  await row.click()
  await modal.getByText(/未返回有效的审核决定/).waitFor()
  assert.doesNotMatch(await modal.getByLabel('AI 管理员验收记录').innerText(),/AI 管理员 · AI 管理员/)
  assert.doesNotMatch(await modal.innerText(),/确认交付|验收通过|验收并交付|正式交付|另存到工作区|单独备份/)
  await click(modal,'重新验收')
  await modal.getByText('已交付',{exact:true}).waitFor()
  await modal.getByText(reason,{exact:true}).waitFor()
  assert.equal(await modal.getByLabel('任务成果正文').innerText(),answers[0])
  assert.deepEqual(submitted,[first])
  assert.deepEqual(reviews.map(r=>r.title),[first,first])
  assert.deepEqual(await readdir(workspace),[])
  const state=await snapshot()
  const result=state.project.tasks[0]
  assert.equal(result.managerReview.attempt,2)
  assert.equal(result.path,undefined)
  assert.ok(!state.todos?.some(t=>t.taskId===result.id))
  assert.equal(calls.filter(c=>c.action==='project.retryReview').length,1)
  assert.ok(!calls.some(c=>c.action==='project.deliver'))
  assert.equal(await button(modal,'单独备份').count(),0)
  await click(modal,'另存到工作区')
  await modal.getByLabel('新文件名').fill('金额核对.md')
  await click(modal,'确认写入')
  await modal.getByText('工作区文件 · 金额核对.md',{exact:true}).waitFor()
  assert.equal(await readFile(join(workspace,'金额核对.md'),'utf8'),answers[0])
  await button(modal,'关闭').last().click()
  await click(page,'本群交付')
  await modal.getByText(/可选授权本群自动保存到工作区/).waitFor()
  await modal.getByRole('combobox',{name:/文件类型/}).selectOption('txt')
  await modal.getByRole('checkbox',{name:/允许本群验收后自动保存到工作区/}).check()
  await click(modal,'确认授权')
  await closed()
  const another=await publish(second)
  await another.getByText(/\.txt$/).waitFor()
  await another.click()
  await modal.getByText('已交付',{exact:true}).waitFor()
  const secondTask=(await snapshot()).project.tasks.find(t=>t.title===second)
  assert.equal(secondTask.managerReview.state,'delivered')
  assert.match(secondTask.path,/^[^/\\]+\.txt$/)
  assert.equal(await readFile(join(workspace,secondTask.path),'utf8'),answers[1])
  assert.equal(await button(modal,'另存到工作区').count(),0)
  assert.ok(await button(modal,'单独备份').isEnabled())
  await button(modal,'关闭').last().click()
  await click(page,'本群交付')
  await click(modal,'撤销授权')
  await closed()
  assert.equal(await readFile(join(workspace,secondTask.path),'utf8'),answers[1])
  const files=await readdir(workspace)
  const last=await publish(third)
  await last.getByText('等你补充',{exact:true}).waitFor()
  await last.click()
  await modal.getByText(question,{exact:true}).waitFor()
  const before=(await snapshot()).project.tasks.find(t=>t.title===third)
  await modal.getByRole('textbox',{name:'任务回复'}).fill(reply)
  await click(modal,'发送回复')
  await modal.getByText('已退回补做',{exact:true}).waitFor()
  await modal.getByText(revision,{exact:true}).waitFor()
  assert.equal(await modal.getByLabel('候选稿正文').count(),0)
  redo.resolve()
  await modal.getByText('已交付',{exact:true}).waitFor()
  assert.equal(await modal.getByLabel('任务成果正文').innerText(),versions[2])
  const final=(await snapshot()).project.tasks.find(t=>t.id===before.id)
  assert.equal(final.managerReview.attempt,3)
  assert.equal(final.path,undefined)
  assert.notEqual(final.version,before.version)
  assert.deepEqual(await readdir(workspace),files)
  assert.deepEqual(submitted,[first,second,third,third,third])
  assert.deepEqual(reviews.map(r=>r.title),[first,first,second,third,third,third])
  assert.ok(!calls.some(c=>c.action==='project.accept'||c.action==='project.backup'))
  assert.deepEqual(calls.filter(c=>c.action==='project.deliver').map(c=>c.input.filename),['金额核对.md'])
  assert.deepEqual(errors,[])
})
