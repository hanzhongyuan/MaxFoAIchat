import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { photoPrefix } from '../../src/shared/agent-avatars.ts'

const entry = `
  import { createApp, h, ref } from 'vue'
  import AvatarPicker from '/ui/avatars/AvatarPicker.vue'
  import { key } from '/ui/desk.ts'
  import '/ui/style.css'
  const agent = {id:'sample', ownerId:'owner', name:'示例', role:'助理', shared:false}
  window.calls = []
  window.fail = true
  const command = async (action, input) => {
    window.calls.push({action, input})
    if (window.fail) throw new Error('暂时无法保存')
  }
  createApp({render:()=>h(AvatarPicker,{agent})})
    .provide(key,{command, state:ref({agents:[agent]}), notify() {}})
    .mount('#app')
`

async function open(t) {
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'), configFile:false, publicDir:false, logLevel:'error',
    plugins:[vue(), {name:'avatar-test',resolveId(id){ if (id==='fixture') return id },
      load(id){ if (id==='fixture') return entry }}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}},
  })
  const executablePath = process.env.MAXFO_TEST_BROWSER
  let browser
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { browser = await chromium.launch({channel,executablePath,headless:true}); break }
    catch (error) { if (!channel) throw error }
  }
  t.after(()=>browser.close())
  const page = await browser.newPage({offline:true,viewport:{width:378,height:770}})
  page.setDefaultTimeout(10_000)
  await page.route('**/*',route=>route.request().url()==='http://localhost/' ? route.fulfill({
    contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>',
  }) : route.abort())
  await page.goto('http://localhost/')
  await page.addStyleTag({content:output.find(file=>file.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(file=>file.type==='chunk').code})
  return page
}

test('头像保存失败可直接重试并保留选择和裁切，选错文件不能误提交旧头像', {timeout:120_000}, async t => {
  const page = await open(t)
  const button = name=>page.getByRole('button',{name,exact:true})
  const save = button('保存头像')
  const alert = page.getByRole('alert')
  const calls = ()=>page.evaluate(()=>window.calls)
  const preview = ()=>page.getByAltText('新头像预览').getAttribute('src')
  async function choose(type,buffer) {
    const picking = page.waitForEvent('filechooser')
    await button('上传自定义图片').click()
    await (await picking).setFiles({name:'sample.'+type.split('/')[1],mimeType:type,buffer})
    await button('上传自定义图片').waitFor()
  }
  const pixels = await page.evaluate(()=>{
    const canvas=document.createElement('canvas')
    canvas.width=480
    canvas.height=240
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='blue'
    ctx.fillRect(40,60,195,100)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  for (const custom of [false,true]) {
    await page.evaluate(()=>{window.fail=true;window.calls=[]})
    await button('更换头像').click()
    if (custom) {
      await choose('image/png',Buffer.from(pixels,'base64'))
      await page.getByRole('slider',{name:'缩放'}).press('ArrowRight')
      await page.getByRole('slider',{name:'水平位置'}).press('ArrowLeft')
    } else await page.locator('.choices button').nth(2).click()
    const before = await preview()
    await save.click()
    assert.equal(await alert.innerText(),'暂时无法保存')
    assert.equal(await save.isEnabled(),true)
    assert.equal(await preview(),before)
    const [first] = await calls()
    assert.equal(first.action,'agent.avatar')
    assert.equal(first.input.agentId,'sample')
    if (custom) assert.ok(before.startsWith(photoPrefix) && before===first.input.avatar)
    else assert.equal(first.input.avatar,'assistant-03')
    await page.evaluate(()=>window.fail=false)
    await save.click()
    await page.getByRole('dialog').waitFor({state:'hidden'})
    assert.deepEqual(await calls(),[first,first])
  }

  await button('更换头像').click()
  await choose('image/png',Buffer.from(pixels,'base64'))
  for (const type of ['text/plain','image/png']) {
    await choose(type,Buffer.from('invalid'))
    assert.match(await alert.innerText(),type==='image/png' ? /无法读取/ : /不超过 8 MB/)
    assert.equal(await save.isDisabled(),true)
  }
  assert.equal((await calls()).length,2)
  await button('恢复默认').click()
  assert.equal(await save.isEnabled(),true)
  await button('取消').click()
  assert.equal((await calls()).length,2)
})
