import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { featuredTools } from '../../src/shared/featured-tools.ts'
import { tryTool } from '../../src/host/featured/tools.ts'

// The browser runs offline. Only this local host binding can execute the actual handlers.
const entry = [
  "import {createApp, h, ref} from 'vue'",
  "import ToolLab from '/ui/features/ToolLab.vue'",
  "import PublicMcp from '/ui/features/PublicMcp.vue'",
  "import '/ui/style.css'",
  "import '/ui/features/features.css'",
  "const query = ref('')",
  'window.search = value => { query.value = value }',
  'Object.defineProperty(navigator, "clipboard", {value: {writeText: async text => {window.clip = text}}})',
  "const props = {state:{online:false}, command:window.host}",
  "createApp({render: () => window.directory ? h(PublicMcp, props) : h(ToolLab, {...props, query:query.value})}).mount('#app')",
].join('\n')

async function setup(t, calls, directory) {
  const {output} = await build({
    root: resolve(import.meta.dirname, '../..'), configFile: false, publicDir: false, logLevel: 'error',
    plugins: [vue(), {name: 'lab-test', resolveId(id) { if (id === 'fixture') return id },
      load(id) { if (id === 'fixture') return entry }}],
    build: {write: false, cssCodeSplit: false, rollupOptions: {input: 'fixture', output: {inlineDynamicImports: true}}},
  })
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const errors = []
  let browser
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { browser = await chromium.launch({channel, executablePath, headless: true}); break }
    catch (error) { errors.push(error) }
  }
  if (!browser) throw new AggregateError(errors)
  t.after(() => browser.close())
  const page = await browser.newPage({offline: true, viewport: {width: 760, height: 740}})
  page.setDefaultTimeout(5000)
  page.on('pageerror', error => assert.fail(error.message))
  await page.route('**/*', route => assert.fail('Unexpected network request to ' + route.request().url()))
  await page.exposeFunction('host', async (action, input) => {
    if (directory) {
      assert.equal(action, 'featured.mcp')
      calls.push(input)
      return directory
    }
    assert.equal(action, 'featured.try')
    calls.push(input)
    return tryTool(input.name, input.args, new AbortController().signal)
  })
  await page.setContent('<!doctype html><meta charset="utf-8"><main class="mf-settings"><div class="mf-content"><div id="app" class="mf-stack"></div></div></main>')
  if (directory) await page.evaluate(() => { window.directory = true })
  await page.addStyleTag({content: output.find(item => item.fileName.endsWith('.css')).source})
  await page.addScriptTag({type: 'module', content: output.find(item => item.type === 'chunk').code})
  await page.waitForFunction(() => typeof window.search === 'function')
  return page
}

test('精选工具能在离线窗口加载示例、按类型传参、显示和复制十种真实结果', {timeout: 90_000}, async t => {
  const calls = []
  const page = await setup(t, calls)
  const button = name => page.getByRole('button', {name, exact: true})
  const open = name => button('试用' + name).click()
  const run = () => button('运行').click()
  const close = () => button('关闭弹窗').click()
  const result = page.getByRole('region', {name: '运行结果'})
  const dialog = page.getByRole('dialog')
  const search = query => page.evaluate(value => window.search(value), query)
  const contains = {
    csv_summary: '7600', diff_text: '周四复核销售额', calculate: '175', date_difference: '工作日',
    table_to_markdown: '| 南海 | 3200 | 8 |', search_text: '第 2 行第 5 列', read_lines: '周四核对预算',
    replace_preview: '下周一交付', json_query: '小程', text_stats: 'UTF-8 字节数',
  }
  assert.equal(await page.getByRole('button').count(), 10)
  await search('CSV 统计不到')
  assert.match(await page.getByRole('status').innerText(), /未找到/)
  await search('JSON pointer')
  assert.equal(await page.getByRole('button').count(), 1)
  await search('')
  for (const tool of featuredTools) {
    await open(tool.name)
    assert.equal(await result.count(), 0)
    await run()
    assert.ok((await result.innerText()).includes(contains[tool.id]), tool.id)
    assert.deepEqual(calls.at(-1), {name: tool.id, args: tool.example})
    await button('复制结果').click()
    await button('已复制').waitFor()
    const copied = await page.evaluate(() => window.clip)
    assert.ok(copied.includes(contains[tool.id]))
    if (tool.id === 'csv_summary') {
      assert.match(await result.innerText(), /≈ 2533\.3333/)
      assert.ok(copied.includes(String(7600 / 3)))
    }
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
    await close()
  }
  assert.equal(calls.length, 10)

  await page.setViewportSize({width: 360, height: 680})
  await open('表格汇总')
  await page.getByLabel('首行为列名').uncheck()
  await page.getByLabel('分隔方式').selectOption('tsv')
  await page.getByLabel('表格内容').fill('A\t120\nB\t130')
  await run()
  assert.match(await result.innerText(), /250/)
  assert.deepEqual(calls.at(-1).args, {text: 'A\t120\nB\t130', format: 'tsv', header: false})
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
  await close()

  await open('替换预览')
  await page.getByLabel('替换为（留空即删除）').fill('')
  await run()
  assert.doesNotMatch(await result.innerText(), /周五交付/)
  assert.equal(calls.at(-1).args.replacement, '')
  await page.getByLabel('输入文本').fill('周五交付\n周五交付')
  assert.equal(await result.count(), 0)
  await run()
  assert.match(await page.getByRole('alert').innerText(), /多处匹配/)
  await button('恢复示例').click()
  assert.equal(await page.getByRole('alert').count(), 0)
  await close()

  await open('查找上下文')
  await page.getByLabel('上下文行数').fill('0')
  await page.getByLabel('输入文本').fill('预算\n'.repeat(50) + '末尾预算')
  await run()
  await button('从第 51 行继续').click()
  await button('上一页').waitFor()
  assert.match(await result.innerText(), /末尾预算/)
  assert.equal(calls.at(-1).args.context, 0)
  assert.equal(calls.at(-1).args.startLine, 51)
  await button('上一页').click()
  await button('从第 51 行继续').waitFor()
  assert.doesNotMatch(await result.innerText(), /末尾预算/)
  await close()

  await open('JSON 取值')
  await page.getByLabel('字段路径').fill('')
  await page.getByLabel('JSON 文本').fill('{"name":"<img src=example>"}')
  await run()
  assert.match(await result.innerText(), /<img src=example>/)
  assert.equal(await result.locator('img').count(), 0)
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('denied') } })
  await button('复制结果').click()
  assert.match(await page.getByLabel(/无法自动复制/).inputValue(), /<img src=example>/)
})

test('工具结果再次复制被拒后撤下成功提示，重试成功后收起手动复制区', {timeout: 45_000}, async t => {
  const page = await setup(t, [])
  const button = name => page.getByRole('button', {name, exact: true})
  const manual = page.getByLabel(/无法自动复制/)
  await button('试用计算器').click()
  await button('运行').click()
  await button('复制结果').click()
  await button('已复制').waitFor()
  const deny = value => page.evaluate(denied => {
    navigator.clipboard.writeText = async text => {
      if (denied) throw new Error('denied')
      window.clip = text
    }
  }, value)
  await deny(true)
  await button('已复制').click()
  assert.equal(await manual.inputValue(), '175')
  assert.equal(await button('已复制').count(), 0)
  await deny(false)
  await button('复制结果').click()
  await button('已复制').waitFor()
  assert.equal(await manual.count(), 0)

  await page.evaluate(() => {
    navigator.clipboard.writeText = () => new Promise(resolve => { window.finishEarlierCopy = resolve })
  })
  await button('已复制').click()
  await deny(true)
  await button('复制结果').click()
  await manual.waitFor()
  await page.evaluate(() => window.finishEarlierCopy())
  assert.equal(await button('已复制').count(), 0)
  assert.equal(await manual.inputValue(), '175')
})

test('MCP 仓库地址只反馈最近一次复制，切换关键词和重新查询都清空旧反馈', {timeout: 60_000}, async t => {
  const calls = []
  const source = 'https://example.invalid/repository'
  const page = await setup(t, calls, {items: [{name: 'demo', version: '1', kind: '示例', description: '', source}], more: false})
  const button = name => page.getByRole('button', {name, exact: true})
  const copy = button('复制 demo 的仓库地址')
  const success = page.getByText('已复制仓库地址', {exact: true})
  const failure = page.getByRole('alert')
  const postpone = async () => {
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => {
        window.pendingCopy = Promise.withResolvers()
        return window.pendingCopy.promise
      }
    })
    await copy.click()
  }
  await button('Excel').click()
  await button('在线查询').click()
  await copy.click()
  await success.waitFor()
  assert.equal(await page.evaluate(() => window.clip), source)
  await postpone()
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('denied') } })
  await copy.click()
  await failure.waitFor()
  await page.evaluate(() => window.pendingCopy.resolve())
  assert.equal(await success.count(), 0)
  assert.match(await failure.innerText(), /手动复制/)

  await postpone()
  await button('在线查询').click()
  await copy.waitFor()
  await page.evaluate(() => window.pendingCopy.reject(new Error('late failure')))
  assert.equal(await failure.count(), 0)
  await postpone()
  await button('PDF').click()
  await page.evaluate(() => window.pendingCopy.resolve())
  assert.equal(await success.count(), 0)
  assert.equal(await copy.count(), 0)
  assert.deepEqual(calls, [{query: 'Excel'}, {query: 'Excel'}])
})
