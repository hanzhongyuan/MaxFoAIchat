import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import test from 'node:test'
import {build} from 'vite'
import vue from '@vitejs/plugin-vue'
import {chromium} from 'playwright-core'

// Drive the actual recovery dialogs. The host and login/workspace shells are synthetic.
// No account, OS clipboard, filesystem profile or network service participates.
const fixture = {
  entry: [
    "import {createApp} from 'vue'",
    "import App from '/ui/App.vue'",
    "import '/ui/style.css'",
    "import '/ui/features/features.css'",
    "Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{",
    "  if(window.mode==='denied')throw new Error('denied')",
    "  if(window.mode==='pending'){window.waiting=Promise.withResolvers();await window.waiting.promise}",
    "  window.clip=value",
    "}}})",
    "createApp(App).mount('#app')",
  ],
  './host.ts': [
    "import {ref} from 'vue'",
    "const state=ref({mode:'local'})",
    "const request={requestId:'demo-request',verified:false,approved:false,expiresAt:Date.now()+3600000}",
    "async function command(action){",
    "  switch(action){",
    "    case 'register': state.value={session:{accountId:'demo',deviceId:'fixture'}}; return {code:'demo-code',recoveryKey:'demo-key'}",
    "    case 'identity.list': return {self:{accountId:'demo',fingerprint:'0000000011111111',identityVersion:1,renewals:[]},peers:[]}",
    "    case 'recovery.request': return request",
    "    case 'recovery.status': return {...request,verified:true,approved:true}",
    "    case 'recovery.reset': return {code:'demo-replacement'}",
    "    default: throw new Error('Unexpected command: '+action)",
    "  }",
    "}",
    "export function useHost(){return {state,command,notify(){}}}",
  ],
  './components/AuthView.vue': [
    "import {h} from 'vue'",
    "export default {props:['command'],emits:['recover'],render(){return h('div',[",
    " h('button',{onClick:()=>this.command('register')},'模拟注册'),",
    " h('button',{onClick:()=>this.$emit('recover')},'找回密码')",
    "])}}",
  ],
  './Workspace.vue': [
    "import {h} from 'vue'",
    "import Fingerprints from '/ui/recovery/Fingerprints.vue'",
    "export default {props:['command'],render(){return h(Fingerprints,{command:this.command})}}",
  ],
  './features/ModelConnection.vue': ['export default {}'],
  './recovery/EmailReset.vue': ['export default {}'],
}

async function setup(t) {
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,envFile:false,logLevel:'error',
    plugins:[{name:'offline-recovery-clipboard',enforce:'pre',
      resolveId(id,importer){
        if(id==='entry'||(importer?.split('?')[0].endsWith('/ui/App.vue')&&Object.hasOwn(fixture,id)))return '\0'+id+'.js'
      },
      load(id){if(id.startsWith('\0'))return fixture[id.slice(1,-3)]?.join('\n')},
    },vue({template:{transformAssetUrls:false}})],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'entry',output:{inlineDynamicImports:true}}},
  })
  const executablePath=process.env.MAXFO_TEST_BROWSER
  const errors=[]
  let browser
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try{browser=await chromium.launch({channel,executablePath,headless:true});break}
    catch(e){errors.push(e)}
  }
  if(!browser)throw new AggregateError(errors)
  t.after(()=>browser.close())
  const context=await browser.newContext({offline:true,serviceWorkers:'block'})
  const page=await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror',error=>assert.fail(error.message))
  await page.route('**/*',route=>assert.fail('Unexpected network request to '+route.request().url()))
  await page.evaluate(()=>{document.body.innerHTML='<div id="app"></div>'})
  await page.addStyleTag({content:output.find(file=>file.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(file=>file.type==='chunk').code})
  return page
}

test('恢复申请、恢复码、历史密钥和指纹复制只反馈当前操作的结果', {timeout:90_000}, async t=>{
  const page=await setup(t)
  const button=(name,scope=page)=>scope.getByRole('button',{name,exact:true})
  const mode=value=>page.evaluate(value=>{window.mode=value},value)
  const warning=page.getByText(/手动复制/)
  async function verify(value,name,scope=page) {
    const copy=button(name,scope)
    const copied=button('已复制',scope)
    await mode('allowed')
    await copy.click()
    await copied.waitFor()
    assert.equal(await page.evaluate(()=>window.clip),value)
    await mode('denied')
    await copied.click()
    await warning.waitFor()
    assert.equal(await copied.count(),0,'成功标记不应与手动复制提示同时出现')
    await mode('allowed')
    await copy.click()
    await copied.waitFor()
    assert.equal(await warning.count(),0)
  }
  async function delayCopy() {
    await mode('pending')
    await button('已复制').click()
    await mode('allowed')
  }
  await button('找回密码').click()
  await page.getByLabel('用户名').fill('demo')
  await button('提交申请').click()
  await verify('demo-request','复制')
  await delayCopy()
  await button('刷新进度').click()
  for(const label of ['新密码','确认新密码'])await page.getByLabel(label,{exact:true}).fill('fixture-only')
  await button('重置密码').click()
  await button('复制恢复码').waitFor()
  await page.evaluate(()=>window.waiting.resolve())
  assert.equal(await button('已复制').count(),0)
  await verify('demo-replacement','复制恢复码')
  await button('我已保存，返回登录').click()
  await button('模拟注册').click()
  const material=label=>page.locator('.secret').filter({hasText:label})
  await verify('demo-code','复制',material('账号恢复码'))
  await delayCopy()
  await verify('demo-key','复制',material('历史恢复密钥'))
  await page.evaluate(()=>window.waiting.reject(new Error('late failure')))
  assert.equal(await warning.count(),0)
  assert.equal(await button('已复制',material('历史恢复密钥')).count(),1)
  await button('进入协作台').click()
  await button('查看并核对').click()
  await verify('0000000011111111','复制本人指纹')
  await delayCopy()
  await button('刷新').click()
  await button('复制本人指纹').waitFor()
  await page.evaluate(()=>window.waiting.reject(new Error('late failure')))
  assert.equal(await warning.count(),0)
  await button('完成').click()
})
