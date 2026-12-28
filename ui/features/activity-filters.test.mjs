/** node --test ui/features/activity-filters.test.mjs — local, in-memory work records only. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { exportCSV, pageLog } from '../../src/host/config.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const entry = `
  import { createApp, h } from 'vue'
  import ActivityPanel from '/ui/features/ActivityPanel.vue'
  import '/ui/style.css'
  import '/ui/features/features.css'
  const command = async (action,input) => {
    const result = await window.dispatchRecord(action,input)
    if (input.actor === '旧条件') await new Promise(resolve => { window.releaseOld = resolve })
    return result
  }
  createApp({render:()=>h(ActivityPanel,{state:{},command})}).mount('#app')
`

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({headless:true,executablePath:process.env.MAXFO_TEST_BROWSER})
  const failures = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

test('工作记录 · 精确条件、跨日 UTC 毫秒、过期响应、分页和五列导出', {timeout:60_000}, async t => {
  const store = new SqliteStore()
  t.after(()=>store.close())
  const row = {project:'月报',task:'复核',actor:'小程',action:'生成候选稿',status:'已提交'}
  const from = Date.parse('2026-12-26T23:59:59.973Z')
  const to = from + 50
  for (let i=-1; i<=51; i++) store.set('app.audit',String(i),{...row,at:from+i})
  store.set('app.audit','legacy',{...row,actor:undefined,at:to+2})

  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'activity-test',resolveId(id){if(id==='activity-spec') return id},
      load(id){if(id==='activity-spec') return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'activity-spec',output:{inlineDynamicImports:true}}},
  })
  const browser = await launch()
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:360,height:740},timezoneId:'Asia/Shanghai'})
  page.setDefaultTimeout(8_000)
  const calls = [], errors = []
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*', route=>{ errors.push('unexpected browser request'); return route.abort() })
  await page.setContent('<!doctype html><meta charset="utf-8"><main class="mf-settings"><div class="mf-body"><div class="mf-content" id="app"></div></div></main>')
  await page.exposeFunction('dispatchRecord',(action,input)=>{
    calls.push({action,input})
    if (action==='records.list') return pageLog(store,input)
    if (action==='records.export') return exportCSV(store,input)
    throw new Error('Unexpected action ' + action)
  })
  // Inspect only the CSV prepared by this page. Never write a file to Downloads.
  await page.evaluate(()=>{
    URL.createObjectURL = file => { window.csv = file.text(); return 'blob:test' }
    HTMLAnchorElement.prototype.click = function () { window.filename = this.download }
  })
  await page.addStyleTag({content:output.find(item=>item.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(item=>item.type==='chunk').code})
  const button = name => page.getByRole('button',{name,exact:true})
  const field = name => page.getByLabel(name,{exact:true})
  const toggle = button('精确筛选')
  const csv = button('导出 CSV')
  const table = page.getByRole('table',{name:'操作摘要'})
  await table.waitFor()
  assert.deepEqual(calls[0],{action:'records.list',input:{query:'',offset:0,limit:50}})
  assert.equal(await toggle.getAttribute('aria-expanded'),'false')
  assert.equal(await table.locator('tbody tr').first().locator('td').nth(3).innerText(),'—')
  await button('下一页').click()
  await page.getByText('第 51–54 条，共 54 条').waitFor()
  await toggle.click()
  await field('执行者').fill('旧条件')
  await page.waitForFunction(()=>!!window.releaseOld)
  assert.equal(calls.at(-1).input.offset,0)
  assert.ok(await csv.isDisabled())
  await field('筛选工作记录').fill(' 候选 ')
  for (const [label,value] of [['项目',row.project],['任务',row.task],['执行者',row.actor],['操作',row.action],['状态',row.status]]) {
    await field(label).fill(' '+value+' ')
  }
  const start = field('开始时间（UTC）'), end = field('结束时间（UTC）')
  const utc = instant => new Date(instant).toISOString().slice(0,-1)
  await start.fill(utc(from))
  await end.fill(utc(from-1))
  await page.getByText('开始时间不能晚于结束时间').waitFor()
  assert.ok(await csv.isDisabled())
  assert.ok(await button('刷新工作记录').isDisabled())
  await end.fill(utc(to))
  const expected = {query:'候选', ...row, from, to}
  await page.getByText('第 1–50 条，共 51 条').waitFor()
  assert.deepEqual(calls.at(-1),{action:'records.list',input:{...expected,offset:0,limit:50}})
  await page.evaluate(()=>{ window.releaseOld(); return new Promise(resolve=>requestAnimationFrame(()=>resolve())) })
  assert.equal(await table.locator('tbody tr').count(),50)
  assert.equal(await table.locator('tbody tr').first().locator('td').nth(3).innerText(),row.actor)
  assert.equal(await table.locator('time').first().getAttribute('datetime'),utc(to)+'Z')
  assert.ok(await page.locator('.mf-content').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await toggle.click()
  await page.getByText('已选 7 项').waitFor()
  await button('下一页').click()
  await page.getByText('第 51–51 条，共 51 条').waitFor()
  assert.deepEqual(calls.at(-1).input,{...expected,offset:50,limit:50})
  await csv.click()
  await page.waitForFunction(()=>!!window.filename)
  assert.deepEqual(calls.at(-1),{action:'records.export',input:expected})
  const lines = (await page.evaluate(()=>window.csv)).trim().split('\r\n')
  assert.equal(lines.length,52)
  assert.equal(lines[0],'"时间","项目","任务","操作","状态"')
  assert.equal(lines[1],'"'+utc(to)+'Z","月报","复核","生成候选稿","已提交"')
  assert.equal(lines.at(-1),'"'+utc(from)+'Z","月报","复核","生成候选稿","已提交"')
  await button('清除精确筛选').click()
  await page.getByText('第 1–50 条，共 54 条').waitFor()
  assert.deepEqual(calls.at(-1).input,{query:'候选',offset:0,limit:50})
  await toggle.click()
  assert.equal(await start.inputValue(),'')
  assert.equal(await end.inputValue(),'')
  // Chromium emits no input event for the first part of a date typed into an empty control.
  await start.press('ArrowUp')
  await page.getByText('请输入有效的 UTC 时间').waitFor()
  assert.ok(await csv.isDisabled())
  await button('清除精确筛选').click()
  await field('筛选工作记录').clear()
  await start.fill(utc(-1))
  await page.getByText('时间不能早于 1970 年 1 月 1 日（UTC）').waitFor()
  assert.ok(await csv.isDisabled())
  await start.fill(utc(0))
  await page.getByText('第 1–50 条，共 54 条').waitFor()
  assert.deepEqual(calls.at(-1).input,{query:'',from:0,offset:0,limit:50})
  await start.fill(utc(from))
  await page.getByText('第 1–50 条，共 53 条').waitFor()
  assert.deepEqual(calls.at(-1).input,{query:'',from,offset:0,limit:50})
  await end.fill(utc(from))
  await page.getByText('第 1–1 条，共 1 条').waitFor()
  assert.equal(await table.locator('time').getAttribute('datetime'),utc(from)+'Z')
  await button('清除精确筛选').click()
  await field('项目').fill('月')
  await page.getByText('没有匹配的记录').waitFor()
  assert.ok(await csv.isDisabled())
  await button('清除精确筛选').click()
  await field('筛选工作记录').fill(' 小程 ')
  await page.getByText('第 1–50 条，共 53 条').waitFor()
  assert.deepEqual(calls.at(-1).input,{query:'小程',offset:0,limit:50})
  assert.deepEqual(errors,[])
})
