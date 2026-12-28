import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { createUiTestDirectory } from '../ui/checks/test-directory.mjs'

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath: process.env.MAXFO_TEST_BROWSER })
  const failures = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless: true }) } catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures, '请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

test('HX20 · 浏览器展示命中及空结果的检索范围，改词或删源后拒绝迟到的结果', { timeout: 60_000 }, async t => {
  const home = createUiTestDirectory(t)
  const prior = process.env.MAXFO_VECTORS_FILE
  process.env.MAXFO_VECTORS_FILE = join(home.path, 'absent-vectors.vec')
  home.defer(() => {
    if (prior === undefined) delete process.env.MAXFO_VECTORS_FILE
    else process.env.MAXFO_VECTORS_FILE = prior
  })
  const db = new SqliteStore()
  home.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  const session = new Session(installation(join(home.path, 'desk'), 'embedded'), cloud)
  home.defer(() => session.close())
  await session.call('register', { username: 'reader', password: randomUUID() })
  const text = '周报内容用中文。'
  const { data } = await session.call('knowledge.add', { requestId: randomUUID(), title: '语言规范', text })
  const source = data.knowledge.find(k => k.title === '语言规范')
  assert.ok(source)
  const entry = [
    "import { createApp, h, shallowRef } from 'vue'",
    "import KnowledgePanel from '/ui/features/KnowledgePanel.vue'",
    "import '/ui/style.css'",
    'const state = shallowRef()',
    'window.update = data => { state.value = data }',
    "createApp({ render: () => state.value && h(KnowledgePanel, { state: state.value, command: window.search }) }).mount('#app')",
  ].join('\n')
  const { output } = await build({
    root: resolve(import.meta.dirname, '..'), configFile: false, logLevel: 'error', publicDir: false,
    plugins: [vue(), { name: 'knowledge-panel-test', resolveId(id) { if (id === 'spec') return id },
      load(id) { if (id === 'spec') return entry } }],
    build: { write: false, cssCodeSplit: false, rollupOptions: { input: 'spec', output: { inlineDynamicImports: true } } },
  })
  const browser = await launch()
  home.defer(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 720 }, locale: 'zh-CN' })
  const errors = [], calls = []
  const received = Promise.withResolvers(), release = Promise.withResolvers()
  const sent = Promise.withResolvers(), resume = Promise.withResolvers()
  home.defer(() => { release.resolve(); resume.resolve() })
  page.setDefaultTimeout(8_000)
  page.on('pageerror', err => errors.push(err.message))
  await page.route('**/*', route => route.request().url() === 'http://localhost/'
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="app"></div>' })
    : route.abort())
  await page.goto('http://localhost/')
  await page.exposeFunction('search', async (action, input) => {
    calls.push({ action, input })
    assert.equal(action, 'knowledge.search')
    const { result } = await session.call(action, { ...input, requestId: randomUUID() })
    // Delay only the result handoff after the real host has completed the search.
    if (calls.length === 3) { received.resolve(result); await release.promise }
    if (calls.length === 4) { sent.resolve(result); await resume.promise }
    return result
  })
  await page.addStyleTag({ content: output.find(o => o.fileName.endsWith('.css')).source })
  await page.addScriptTag({ type: 'module', content: output.find(o => o.type === 'chunk').code })
  await page.waitForFunction(() => typeof window.update === 'function')
  await page.evaluate(state => window.update(state), data)

  const field = page.getByRole('searchbox', { name: '检索知识' })
  const submit = page.getByRole('button', { name: '检索', exact: true })
  const status = page.getByRole('status')
  const hit = page.getByText(text, { exact: true })
  const miss = page.getByText('没有找到匹配的内容', { exact: true })
  for (const [term, shown, absent] of [['周报', hit, miss], ['weekly report', miss, hit]]) {
    await field.fill(term)
    await submit.click()
    await shown.waitFor()
    assert.equal(await absent.count(), 0)
    assert.equal(await status.isVisible(), true)
    assert.match(await status.innerText(), /^语义检索不可用，仅检索关键词。/u)
    assert.doesNotMatch(await page.locator('body').innerText(), /absent-vectors|\.vec/u)
  }
  await field.fill('周报')
  await submit.click()
  assert.equal((await received.promise).items[0].text, text)
  await field.fill('本月计划')
  release.resolve()
  await submit.waitFor()
  assert.equal(await hit.count(), 0)
  assert.equal(await status.count(), 0)

  await field.fill('周报')
  await submit.click()
  assert.equal((await sent.promise).items[0].text, text)
  const removed = await session.call('knowledge.remove', { requestId: randomUUID(), id: source.id })
  assert.ok(!removed.data.knowledge.some(k => k.id === source.id))
  await page.evaluate(state => window.update(state), removed.data)
  resume.resolve()
  await submit.waitFor()
  assert.equal(await hit.count(), 0)
  assert.equal(await status.count(), 0)
  assert.deepEqual(calls.map(c => c.input), ['周报', 'weekly report', '周报', '周报']
    .map(query => ({ query, includeCoverage: true })))
  assert.deepEqual(errors, [])
})
