// node --test ui/checks/settings-customization.test.mjs
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { customizationOf, numericOptions } from '../../src/shared/customization.ts'
import { customFields, customGroups } from '../features/custom-fields.ts'
import { roleNames } from '../features/model-options.ts'
import { createUiTestDirectory } from './test-directory.mjs'

const entry = [
  "import { createApp, h, shallowRef } from 'vue'",
  "import { key } from '/ui/desk.ts'",
  "import { isLocalInspection } from '/ui/host.ts'",
  "import SettingsPanel from '/ui/features/SettingsPanel.vue'",
  "import '/ui/style.css'",
  "const state=shallowRef()",
  "async function command(action,input={}) {",
  "  const reply=await window.dispatch(action,input)",
  "  if(!isLocalInspection(action))state.value=reply.data",
  "  return reply.result",
  "}",
  "window.refresh=()=>command('state')",
  "createApp({render:()=>state.value?h(SettingsPanel,{state:state.value,command,onClose:()=>state.value=undefined}):null})",
  "  .provide(key,{state,command,get me(){return state.value?.session?.accountId},notify(){}}).mount('#app')",
].join('\n')

async function launch() {
  const executablePath=process.env.MAXFO_TEST_BROWSER
  const errors=[]
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try{return await chromium.launch({executablePath,channel,headless:true})}
    catch(e){errors.push(e)}
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

async function open(t) {
  const dir=createUiTestDirectory(t)
  const db=new SqliteStore()
  const cloud=createCloud(db,{files:{objectRoot:join(dir.path,'files')}})
  const session=new Session(installation(join(dir.path,'account'),'embedded'),cloud)
  let active=session
  const errors=[]
  let browser
  dir.defer(async()=>{
    await browser?.close()
    await session.close()
    db.close()
    assert.deepEqual(errors,[])
  })
  const owner={username:'customSettings',password:randomUUID()}
  await session.call('register',owner)
  await session.call('create',{kind:'project',title:'设置搜索验收',agentIds:[],requestId:randomUUID()})
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'custom-settings',resolveId:id=>id==='custom-settings'?id:null,load:id=>id==='custom-settings'?entry:null}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'custom-settings',output:{inlineDynamicImports:true}}},
  })
  browser=await launch()
  const page=await browser.newPage({offline:true,viewport:{width:1180,height:840},locale:'zh-CN'})
  page.setDefaultTimeout(10_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    if(route.request().url()==='http://localhost/')return route.fulfill({
      contentType:'text/html',body:'<!doctype html><html lang="zh"><meta charset="utf-8"><div id="app"></div></html>',
    })
    errors.push('意外的浏览器网络请求')
    return route.abort()
  })
  await page.goto('http://localhost/')
  await page.evaluate(()=>{window.maxfoDesktop={getAutoStart:async()=>false}})
  const saves=[]
  await page.exposeFunction('dispatch',(action,input)=>{
    if(action==='settings.customize')saves.push(input)
    return active.call(action,input)
  })
  await page.addStyleTag({content:output.find(item=>item.fileName.endsWith('.css')).source})
  await page.addScriptTag({content:output.find(item=>item.type==='chunk').code,type:'module'})
  await page.waitForFunction(()=>typeof window.refresh==='function')
  async function useNewDevice(){
    await session.call('logout',{})
    const second=new Session(installation(join(dir.path,'new-device'),'embedded'),cloud)
    dir.defer(()=>second.close())
    const reply=await second.call('login',owner)
    assert.equal(reply.data.session.locked,true)
    active=second
  }
  return {owner,page,session,saves,useNewDevice}
}

const defaults=customizationOf()
const custom={
  sendShortcut:'mod-enter',messageFontSize:18,messageSpacing:'relaxed',showMessageTime:false,
  concurrency:11,managerHistoryTurns:0,reviewMinutes:12,followUpMinutes:7,deadlineMinutes:45,duplicateThreshold:4,
  memoryLimit:12,knowledgeLimit:6,experienceLimit:9,skillLimit:5,contextWindow:32768,maxContinuations:0,
  privateHistoryLimit:42,autoRegenerate:false,
  skillSourceOpenai:false,skillSourceAnthropic:false,skillSourceCopilot:false,
  mcpWaitMinutes:6,inviteWaitMinutes:30,
}
const rows=group=>customFields.filter(row=>row.group===group.id)
const button=(scope,name)=>scope.getByRole('button',{name,exact:true})

test('个性化设置分组持久化、冲突处理和全局设置搜索', {timeout:240_000}, async t=>{
  const {owner,page,session,saves,useNewDevice}=await open(t)
  const snapshot=async()=>customizationOf((await session.call('state',{})).data.settings)
  const refresh=()=>page.evaluate(()=>window.refresh())
  const show=text=>page.getByText(text,{exact:true}).waitFor()
  const hit=name=>button(page,name).click()
  const navigation=page.getByRole('navigation',{name:'设置分类'})
  const groupBar=page.getByRole('group',{name:'个性化分类'})
  const field=key=>page.locator('[data-option="'+key+'"]')
  const saveButton=button(page,'保存设置')
  const screenshot=async name=>{
    if(!process.env.MAXFO_SETTINGS_PREVIEW)return
    const viewport=page.viewportSize()
    if(customGroups.some(group=>name==='settings-'+group.id)){
      const height=await page.locator('.mf-content').evaluate(el=>Math.max(1000,el.scrollHeight+90))
      await page.setViewportSize({width:1180,height})
      await page.locator('.mf-content').evaluate(el=>el.scrollTo(0,0))
    }
    await page.screenshot({path:resolve(process.env.MAXFO_SETTINGS_PREVIEW,name+'.png'),animations:'disabled'})
    await page.setViewportSize(viewport)
  }
  async function reopen(relogin=false){
    await hit('返回聊天')
    await navigation.waitFor({state:'hidden'})
    if(relogin){
      await session.call('logout',{})
      await session.call('login',owner)
    }
    await refresh()
    await button(navigation,'个性化').click()
    await groupBar.waitFor()
  }
  async function select(group){
    const control=button(groupBar,group.name)
    await control.click()
    assert.equal(await control.getAttribute('aria-pressed'),'true')
    assert.equal(await page.locator('[data-option]').count(),rows(group).length)
  }
  async function assertValues(group,expected){
    for(const {key} of rows(group)){
      const control=field(key)
      if(typeof expected[key]==='boolean')assert.equal(await control.isChecked(),expected[key],key)
      else assert.equal(await control.inputValue(),String(expected[key]),key)
    }
  }
  async function save(expected){
    const count=saves.length
    assert.ok(await saveButton.isEnabled())
    await saveButton.click()
    await show('个性化设置已保存')
    assert.equal(saves.length,count+1)
    assert.deepEqual(await snapshot(),expected)
    assert.ok(await saveButton.isDisabled())
  }
  async function noOverflow(selector){
    const overflow=await page.locator(selector).evaluateAll(items=>items
      .filter(el=>el.scrollWidth>el.clientWidth+1)
      .map(el=>[el.className,el.scrollWidth,el.clientWidth]))
    assert.deepEqual(overflow,[],selector)
  }
  await refresh()
  await button(navigation,'个性化').click()
  await groupBar.waitFor()
  await t.test('逐项修改、验证范围和预览，每组保存一次',async()=>{
    assert.deepEqual(customFields.map(row=>row.key).sort(),Object.keys(defaults).sort())
    assert.deepEqual(Object.keys(custom).sort(),Object.keys(defaults).sort())
    t.diagnostic('核对 '+customGroups.length+' 组共 '+customFields.length+' 个个性化选项')
    const expected={...defaults}
    for(const group of customGroups){
      await select(group)
      await assertValues(group,defaults)
      assert.ok(await button(page,'恢复本组默认值').isDisabled())
      for(const {key,name} of rows(group)){
        const control=field(key)
        await page.locator('label[for="mf-option-'+key+'"]').click()
        assert.ok(await control.evaluate(el=>document.activeElement===el),name)
        if(typeof defaults[key]==='boolean'){
          assert.equal(await control.isChecked(),false)
          await control.click()
          assert.equal(await control.isChecked(),true)
          if(key==='showMessageTime')await show('10:18')
          await control.click()
        }else{
          await control.click()
          if(key in numericOptions){
            const {min,max}=numericOptions[key]
            for(const bad of ['',min-1,max+1,min+0.5]){
              await control.fill(String(bad))
              assert.equal(await control.getAttribute('aria-invalid'),'true',name)
              assert.ok(await saveButton.isDisabled())
              assert.ok((await page.getByRole('alert').innerText()).includes(name))
            }
            for(const good of [min,max,custom[key]]){
              await control.fill(String(good))
              assert.equal(await control.getAttribute('aria-invalid'),'false',name)
            }
          }else{
            if(key==='messageSpacing')await control.selectOption('compact')
            await control.selectOption(custom[key])
          }
        }
        expected[key]=custom[key]
      }
      await assertValues(group,expected)
      if(group.id==='chat'){
        const preview=page.locator('[aria-label="聊天样式预览"]')
        assert.deepEqual(await preview.evaluate(el=>[el.style.fontSize,el.style.gap]),['18px','36px'])
        assert.equal(await preview.locator('small span').count(),0)
      }
      if(group.id==='group')await page.getByText(/累计到第 5 项/).waitFor()
      assert.ok((await groupBar.locator('.mf-dot').count())>0)
      await save(expected)
      await screenshot('settings-'+group.id)
    }
  })
  await t.test('重新登录后保留全部选择，手机宽度下不横向溢出',async()=>{
    await reopen(true)
    assert.deepEqual(await snapshot(),custom)
    await page.setViewportSize({width:320,height:720})
    for(const group of customGroups){
      await select(group)
      await assertValues(group,custom)
      await noOverflow('.mf-settings,.mf-body,.mf-content,.custom,.setting-row,.mf-save,.preview')
      if(group.id==='chat')await screenshot('settings-mobile')
    }
    await page.setViewportSize({width:1180,height:840})
  })
  await t.test('跨分区草稿可以撤销，已知冲突禁止提交，旧快照提交由宿主拒绝',async()=>{
    await reopen()
    const first=field('messageFontSize')
    await first.fill('23')
    await select(customGroups.find(row=>row.id==='group'))
    await field('duplicateThreshold').fill('5')
    assert.ok(await saveButton.isDisabled())
    assert.match(await page.getByRole('alert').innerText(),/聊天.*消息字号/)
    await hit('还原')
    assert.ok(await saveButton.isDisabled())
    await select(customGroups.find(row=>row.id==='chat'))
    await first.fill('19')
    const other={...custom,messageFontSize:20}
    await session.call('settings.customize',{expected:custom,customization:other})
    await refresh()
    await show('设置已在其他位置更新，请先还原后再修改。')
    assert.equal(await first.inputValue(),'19')
    assert.ok(await saveButton.isDisabled())
    await hit('还原')
    assert.equal(await first.inputValue(),'20')
    await first.fill('21')
    await session.call('settings.customize',{expected:other,customization:custom})
    await saveButton.click()
    await page.getByRole('alert').filter({hasText:/变更|更新/}).waitFor()
    assert.equal(await first.inputValue(),'21')
    assert.deepEqual(await snapshot(),custom)
    await refresh()
    await hit('还原')
    await assertValues(customGroups.find(row=>row.id==='chat'),custom)
  })
  const dialog=page.getByRole('dialog',{name:'搜索设置'})
  const query=dialog.getByLabel('查找设置项')
  const visited=new Set()
  t.afterEach(async()=>{
    if(await dialog.isVisible())await button(dialog,'关闭弹窗').click()
  })
  async function search(text){
    await hit('搜索设置')
    await query.waitFor()
    assert.ok(await query.evaluate(el=>el===document.activeElement))
    await query.click()
    await query.fill(text)
  }
  async function jump(title,keyword=title){
    await search(keyword)
    await dialog.getByText(title,{exact:true}).click()
    await dialog.waitFor({state:'hidden'})
    visited.add(title)
  }
  async function focused(loc){
    await loc.waitFor()
    await page.waitForFunction(el=>el===document.activeElement,await loc.elementHandle())
    const visible=await loc.evaluate(el=>{
      const bounds=el.getBoundingClientRect()
      const pane=el.closest('.mf-content').getBoundingClientRect()
      return bounds.top<pane.bottom&&bounds.bottom>pane.top
    })
    assert.ok(visible,String(loc))
  }
  await t.test('手机搜索、无匹配、关闭、键盘选择和全角关键词',async()=>{
    await page.setViewportSize({width:320,height:720})
    await search('不存在的选项XYZ')
    await show('没有匹配的设置，请尝试其他关键词。')
    await query.press('Enter')
    assert.ok(await dialog.isVisible())
    await query.fill('工具')
    await noOverflow('dialog[open],.finder,.finder button')
    await screenshot('settings-search-mobile')
    await button(dialog,'关闭弹窗').click()
    await page.setViewportSize({width:1180,height:840})
    await search('工具')
    await screenshot('settings-search')
    await query.fill('')
    await query.press('Escape')
    await dialog.waitFor({state:'hidden'})
    await search('消息')
    const results=dialog.locator('.finder button')
    assert.ok(await results.count()>1)
    await query.press('ArrowUp')
    assert.ok(await results.last().evaluate(el=>el.classList.contains('current')))
    await query.press('ArrowDown')
    assert.ok(await results.first().evaluate(el=>el.classList.contains('current')))
    await query.fill('ＢＭ２５')
    await query.press('Enter')
    await focused(field('memoryLimit'))
  })
  await t.test('搜索每一项个性化选项、经验推荐参数和全部岗位，核对实际焦点',async()=>{
    for(const {key,name} of customFields){
      await jump(name)
      await focused(field(key))
    }
    await jump('经验推荐参数 K','推荐分 公式')
    await focused(page.getByLabel('经验推荐参数 K'))
    assert.ok(await page.locator('details.experience').evaluate(el=>el.open))
    for(const role of Object.values(roleNames)){
      await jump(role+'岗位')
      await focused(page.getByRole('region',{name:role+'岗位设置',exact:true}))
    }
  })
  await t.test('查找 MCP 权限时聚焦权限页并显示已保存的等待时间',async()=>{
    await jump('自动安装与联网权限','MCP 权限')
    const active=button(page.getByRole('group',{name:'MCP 功能'}),'权限')
    await page.getByLabel('6 分钟后自动安装').waitFor()
    assert.equal(await active.getAttribute('aria-pressed'),'true')
    await focused(active)
    await screenshot('settings-mcp')
    for(const [title,tab] of [
      ['查找并安装工具','找工具'],['已安装的服务','已安装'],['工具申请记录','申请记录'],['手动接入 MCP','手动接入'],
    ]){
      await jump(title)
      const current=button(page.getByRole('group',{name:'MCP 功能'}),tab)
      assert.equal(await current.getAttribute('aria-pressed'),'true')
      await focused(current)
    }
  })
  await t.test('直接搜索开机启动，等待桌面系统返回状态后聚焦',async()=>{
    const toggle=page.getByLabel('开机自动启动',{exact:true})
    const directory=page.getByLabel('正式成果目录',{exact:true})
    for(const moveFocus of [false,true]){
      if(moveFocus)await button(navigation,'个性化').click()
      await page.evaluate(()=>{
        window.maxfoDesktop.getAutoStart=()=>new Promise(resolve=>{window.finishStartup=()=>resolve(false)})
      })
      await jump('开机自动启动')
      await toggle.waitFor()
      assert.ok(await toggle.isDisabled())
      if(moveFocus)await directory.click()
      await page.evaluate(()=>{
        window.finishStartup()
        delete window.finishStartup
        window.maxfoDesktop.getAutoStart=async()=>false
      })
      await page.waitForFunction(el=>!el.disabled,await toggle.elementHandle())
      await focused(moveFocus?directory:toggle)
      assert.equal(await toggle.isChecked(),false)
    }
  })
  await t.test('逐条点击其余搜索结果，核实页面、锚点与全目录覆盖',async()=>{
    await search('')
    const all=await dialog.locator('.finder button').evaluateAll(items=>items.map(item=>({
      title:item.querySelector('strong').textContent,
      category:item.querySelector('small').textContent.split(' · ')[0],
    })))
    await button(dialog,'关闭弹窗').click()
    assert.equal(new Set(all.map(row=>row.title)).size,all.length)
    const targets={
      '群管理员能力':'[data-setting="managers"]',
      '智能体任务与上下文':'[data-setting="agent-tasks"]',
      '模板库与更新':'[aria-label="搜索模板"]',
      '登录与恢复':'[data-setting="login"]',
      '登录设备':'[data-setting="devices"]',
    }
    for(const {title,category} of all){
      if(visited.has(title))continue
      await jump(title)
      assert.equal(await button(navigation,category).getAttribute('aria-current'),'page',title)
      await page.locator('.mf-content > :not([role=status])').first().waitFor()
      assert.equal(await page.getByText('未能加载此设置页，请重试。').count(),0,title)
      if(category==='Harness 部件'){
        const active=page.getByRole('group',{name:'部件信息'}).locator('button[aria-pressed=true]')
        assert.equal(await active.innerText(),title.includes('流程图')?'流程图':title.includes('记录')?'操作记录':'替换与测试')
      }
      if(category==='通用设置')await focused(page.getByLabel(title,{exact:true}))
      else if(targets[title])await focused(page.locator(targets[title]))
    }
    assert.deepEqual([...visited].sort(),all.map(row=>row.title).sort())
    t.diagnostic('逐条点击并核对 '+all.length+' 个设置搜索结果')
  })
  await t.test('逐组恢复默认不覆盖其他组，更改保存后重新打开仍有效',async()=>{
    await reopen()
    const expected={...custom}
    for(const group of customGroups){
      await select(group)
      await assertValues(group,custom)
      await hit('恢复本组默认值')
      await assertValues(group,defaults)
      assert.deepEqual(await snapshot(),expected)
      for(const {key} of rows(group))expected[key]=defaults[key]
      await save(expected)
      assert.ok(await button(page,'恢复本组默认值').isDisabled())
    }
    await reopen()
    assert.deepEqual(await snapshot(),defaults)
    for(const group of customGroups){
      await select(group)
      await assertValues(group,defaults)
    }
  })
  await t.test('未解锁设备通过搜索跳转后只能前往账号与设备',async()=>{
    const count=saves.length
    await hit('返回聊天')
    await navigation.waitFor({state:'hidden'})
    await useNewDevice()
    await refresh()
    await jump('并行任务上限','并发')
    await show('这台设备还未解锁')
    assert.equal(await page.locator('[data-option]').count(),0)
    await hit('前往账号与设备')
    await button(page,'输入历史恢复密钥').waitFor()
    assert.equal(await button(navigation,'账号与设备').getAttribute('aria-current'),'page')
    assert.equal(saves.length,count)
  })
})
