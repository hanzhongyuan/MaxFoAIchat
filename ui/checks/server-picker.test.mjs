import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

async function launch() {
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const errors = []
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, executablePath, headless: true }) }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors, '请安装 Chrome、Edge 或指定 MAXFO_TEST_BROWSER')
}

test('手填当前服务器地址时提示已在使用，保留登录输入，改填新地址后仍能切换', async t => {
  const entry = "import {createApp,h} from 'vue'; import AuthView from '/components/AuthView.vue';" +
    "createApp({render:()=>h(AuthView,{mode:'remote',command:async()=>{}})}).mount('#app')"
  const { output } = await build({ root: resolve(import.meta.dirname, '..'), configFile: false, logLevel: 'error',
    plugins: [vue(), { name: 'server-picker-spec',
      resolveId(id) { if (id === 'spec') return '\0spec' },
      load(id) { if (id === '\0spec') return entry },
    }], build: { write: false, rollupOptions: { input: 'spec', output: { inlineDynamicImports: true } } } })
  const browser = await launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ offline: true })
  page.setDefaultTimeout(4000)
  await page.setContent('<div id="app"></div>')
  const current = 'https://current.invalid:9443'
  await page.evaluate(origin => {
    window.switches = []
    window.maxfoDesktop = {
      getServers: async () => ({ primary: origin, current: origin, saved: [] }),
      switchServer: async address => { window.switches.push(address); return { restarting: true } },
    }
  }, current)
  await page.addScriptTag({ type: 'module', content: output.find(item => item.type === 'chunk').code })
  const user = page.locator('[name=username]')
  const password = page.locator('[name=password]')
  await user.fill('本机测试')
  await password.fill('fixture-only')
  await page.getByRole('combobox', { name: '服务器' }).selectOption('add')
  const dialog = page.getByRole('dialog', { name: '添加服务器' })
  const address = dialog.getByRole('textbox')
  const submit = dialog.getByRole('button', { name: '添加并切换' })
  for (const value of [current, '  ' + current + '  ']) {
    await address.fill(value)
    assert.equal(await dialog.getByRole('alert').count(), 0)
    await submit.click()
    await dialog.getByRole('alert').filter({ hasText: '当前已在使用这台服务器。' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.switches), [])
    assert.equal(await user.inputValue(), '本机测试')
    assert.equal(await password.inputValue(), 'fixture-only')
  }
  await address.fill(' new.invalid ')
  assert.equal(await dialog.getByRole('alert').count(), 0)
  await submit.click()
  assert.deepEqual(await page.evaluate(() => window.switches), ['new.invalid'])
  assert.equal(await user.inputValue(), '')
  assert.equal(await password.inputValue(), '')
})
