/** node --test ui/knowledge-sync/knowledge-sync.test.mjs · isolated Settings view, no external requests. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { maxRecords } from '../../src/shared/knowledge-sync.ts'
import { createUiTestDirectory } from '../checks/test-directory.mjs'

const entry = `
  import { createApp, h, shallowRef } from 'vue'
  import Settings from '/ui/features/SettingsPanel.vue'
  import '/ui/style.css'
  const state = shallowRef()
  window.present = data => { state.value = data }
  const command = async (action, input) => {
    const reply = await window.dispatch(action, input)
    if (reply.data) window.present(reply.data)
    return reply.result
  }
  createApp({ render: () => state.value && h(Settings, {
    initialSection: 'knowledge', state: state.value, command,
  }) }).mount('#app')
`
async function bundle() {
  const { output } = await build({
    root: resolve(import.meta.dirname, '../..'), configFile: false, logLevel: 'error',
    plugins: [vue(), {
      name: 'isolated-knowledge-sync',
      resolveId(id) { if (id === 'knowledge-sync-spec') return id },
      load(id) { if (id === 'knowledge-sync-spec') return entry },
    }],
    build: { write: false, cssCodeSplit: false, rollupOptions: {
      input: 'knowledge-sync-spec', output: { inlineDynamicImports: true },
    } },
  })
  return {
    script: output.find(asset => asset.type === 'chunk').code,
    style: output.find(asset => asset.fileName.endsWith('.css')).source,
  }
}
async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath: process.env.MAXFO_TEST_BROWSER, headless: true })
  const errors = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless: true }) } catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors, '请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}
let assets, runningBrowser
test.after(async () => { if (runningBrowser) await (await runningBrowser).close() })
async function openPage(t, dispatch, width = 340) {
  const { script, style } = await (assets ??= bundle())
  const browser = await (runningBrowser ??= launch())
  const calls = [], errors = []
  const page = await browser.newPage({ viewport: { width, height: 670 }, locale: 'zh-CN' })
  t.after(async () => { await page.close(); assert.deepEqual(errors, []) })
  page.setDefaultTimeout(8_000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => { errors.push('意外的网络请求'); return route.abort() })
  await page.setContent('<!doctype html><meta charset="utf-8"><div id="app"></div>')
  await page.exposeFunction('dispatch', async (action, input) => {
    calls.push({ action, input })
    try { return await dispatch(action, input) }
    catch (error) { errors.push(error.message); throw error }
  })
  await page.addStyleTag({ content: style })
  await page.addScriptTag({ content: script, type: 'module' })
  await page.waitForFunction(() => typeof window.present === 'function')
  const show = state => page.evaluate(data => window.present(data), state)
  const sheet = page.getByRole('dialog')
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const open = () => button('跨设备资料').click()
  const fit = async () => assert.equal(await sheet.evaluate(el => [el, ...el.querySelectorAll('.sync-list,.sync-body,.mf-row')]
    .every(node => node.scrollWidth <= node.clientWidth)), true)
  return { page, show, sheet, button, open, fit, calls }
}

test('知识副本 · 未收齐保留已核对项，撤回及离线清空正文，迟到响应不可恢复旧内容', { timeout: 90_000 }, async t => {
  const title = '账册' + 'A'.repeat(180)
  const text = '只读正文\n<em>保留文字</em>' + 'B'.repeat(320)
  const state = {
    session: { accountId: 'owner', deviceId: 'reader', locked: false }, online: true, memories: [], knowledge: [],
    devices: [{ current: true, trusted: true, id: 'reader', revoked: false }],
    knowledgeSync: { role: 'reader', revision: 3, pending: true, sharedIds: [], received: [{ id: 'source', title }] },
  }
  const held = Promise.withResolvers()
  const requested = Promise.withResolvers()
  let delay = false
  const reply = { result: { title, text } }
  const { page, show, sheet, button, open, fit, calls } = await openPage(t, () => {
    if (!delay) return reply
    requested.resolve()
    return held.promise
  })
  await show(state)
  await open()
  await sheet.getByText(/尚未收齐/).waitFor()
  await fit()
  assert.equal(await sheet.getByRole('checkbox').count(), 0)
  assert.equal(await button('确认同步').count(), 0)
  assert.deepEqual(calls, [])
  await button('只读查看').click()
  const body = sheet.locator('.sync-body')
  assert.equal(await body.textContent(), text)
  assert.equal(await body.locator('em').count(), 0)
  await fit()
  await show(structuredClone(state))
  assert.equal(await body.textContent(), text)
  await show({ ...state, online: false })
  assert.equal(await page.getByText(/只读正文|账册/).count(), 0)
  assert.equal(await button('跨设备资料').count(), 0)
  await show({ ...state, devices: [{ ...state.devices[0], revoked: true }] })
  assert.equal(await button('跨设备资料').count(), 0)
  await show(state)
  await open()
  delay = true
  await button('只读查看').click()
  await requested.promise
  await show({ ...state, knowledgeSync: { ...state.knowledgeSync, revision: 4, received: [] } })
  held.resolve(reply)
  await sheet.getByText(/清单已更新/).waitFor()
  await page.waitForFunction(() => !document.querySelector('button[aria-label="跨设备资料"]').disabled)
  assert.equal(await page.getByText(/只读正文|账册/).count(), 0)
  assert.deepEqual(calls, Array(2).fill({ action: 'knowledge.sync.read', input: { id: 'source' } }))
})

test('知识副本 · 新版本使旧选择作废，发送中断时允许核对后重试', { timeout: 90_000 }, async t => {
  const state = {
    session: { accountId: 'owner', deviceId: 'writer', locked: false }, online: true, memories: [],
    knowledge: [{ id: 'first', title: '甲资料', status: 'complete', chapters: 1 }, { id: 'second', title: '乙资料', status: 'complete', chapters: 1 }],
    devices: [{ current: true, trusted: true, id: 'writer', revoked: false }],
    settings: { model: { provider: 'local', roles: [] } },
    knowledgeSync: { role: 'writer', revision: 9, pending: false, sharedIds: ['first'], received: [] },
  }
  const { show, sheet, button, open, fit, calls } = await openPage(t, () => ({}))
  await show(state)
  assert.ok(await button('添加资料').isDisabled())
  await open()
  await fit()
  const check = sheet.getByRole('checkbox', { name: /乙资料/ })
  await check.check()
  await show(structuredClone(state))
  assert.ok(await check.isChecked())
  await show({ ...state, knowledgeSync: { ...state.knowledgeSync, revision: 10, sharedIds: [] } })
  await sheet.getByText(/请重新核对勾选/).waitFor()
  assert.equal(await sheet.locator('input:checked').count(), 0)
  assert.ok(await button('确认同步').isDisabled())
  await show({ ...state, knowledgeSync: { ...state.knowledgeSync, revision: 11, pending: true, sharedIds: ['missing'] } })
  await sheet.getByText(/暂时缺失/).waitFor()
  assert.ok(await button('确认同步').isDisabled())
  assert.ok(await check.isDisabled())
  assert.equal(await sheet.getByText(/将撤回/).count(), 0)
  const books = Array.from({ length: maxRecords + 1 }, (_, i) => ({ id: String(i), title: '资料' + i, chapters: 1, status: 'complete' }))
  await show({ ...state, knowledge: books, knowledgeSync: { ...state.knowledgeSync, sharedIds: books.slice(0, -1).map(row => row.id) } })
  const boxes = sheet.getByRole('checkbox')
  assert.ok(await boxes.last().isDisabled())
  await boxes.first().uncheck()
  await boxes.last().check()
  assert.equal(await sheet.locator('input:checked').count(), maxRecords)
  await fit()
  await show({ ...state, knowledgeSync: { ...state.knowledgeSync, revision: 11, pending: true } })
  await sheet.getByText(/上次发送尚未完成/).waitFor()
  assert.deepEqual(calls, [])
  await button('确认同步').click()
  await sheet.waitFor({ state: 'hidden' })
  assert.deepEqual(calls, [{ action: 'knowledge.sync.publish', input: { ids: ['first'], revision: 11, confirm: true } }])
})

test('知识副本 · 两台临时设备明确选择、只读访问、主动撤回与本机移除', { timeout: 120_000 }, async t => {
  const tmp = createUiTestDirectory(t)
  const db = new SqliteStore()
  tmp.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(tmp.path, 'objects') } })
  const device = name => {
    const session = new Session(installation(join(tmp.path, name), 'embedded'), cloud)
    tmp.defer(() => session.close())
    return session
  }
  const writer = device('writer'), reader = device('reader')
  const account = { username: '私人资料同步', password: randomUUID() }
  const { result } = await writer.call('register', account)
  const source = { title: '规则.md', text: '每周三核对统计表。' }
  const { result: book } = await writer.call('knowledge.add', source)
  const { data: initial } = await writer.call('knowledge.add', { title: '仅限本机', text: '未选中的文件内容。' })
  const locked = await reader.call('login', account)
  assert.equal(locked.data.session.locked, true)
  const a = await openPage(t, (name, input) => writer.call(name, input), 1180)
  const b = await openPage(t, (name, input) => reader.call(name, input))
  await b.show(locked.data)
  await b.page.getByText('这台设备还未解锁').waitFor()
  assert.equal(await b.button('跨设备资料').count(), 0)
  await reader.call('unlock', { recoveryKey: result.recoveryKey })
  await a.show(initial)
  assert.equal(initial.knowledgeSync.role, 'off')
  await a.open()
  await a.sheet.getByText(/加密个人归档/).waitFor()
  await a.sheet.getByText(/无法清除已另存的副本/).waitFor()
  assert.equal(await a.sheet.locator('input:checked').count(), 0)
  assert.ok(await a.button('确认同步').isDisabled())
  const selected = a.sheet.getByRole('checkbox', { name: /规则.md/ })
  await selected.check()
  await a.button('取消').click()
  assert.deepEqual(a.calls, [])
  const send = async () => {
    await a.open()
    assert.equal(await selected.isChecked(), false)
    await selected.check()
    await a.button('确认同步').click()
    await a.page.waitForFunction(() => !document.querySelector('dialog[open]') || !!document.querySelector('dialog [role=alert]'))
    assert.deepEqual(await a.sheet.getByRole('alert').allTextContents(), [])
  }
  const refresh = async count => {
    const deadline = performance.now() + 12_000
    for (;;) {
      const { data } = await reader.call('state', {})
      if (data.knowledgeSync.role === 'reader' && data.knowledgeSync.received.length === count) {
        assert.deepEqual(data.knowledge, [])
        assert.deepEqual(data.knowledgeSync.received, count ? [{ id: book.id, title: source.title }] : [])
        assert.doesNotMatch(JSON.stringify(data), /每周三核对|仅限本机|未选中的文件内容/)
        return b.show(data)
      }
      assert.ok(performance.now() < deadline, '接收设备的清单没有更新')
      await delay(100)
    }
  }
  await send()
  assert.deepEqual(a.calls, [{ action: 'knowledge.sync.publish', input: { ids: [book.id], revision: initial.knowledgeSync.revision, confirm: true } }])
  await refresh(1)
  await b.open()
  await b.sheet.getByText(source.title, { exact: true }).waitFor()
  assert.deepEqual(b.calls, [])
  await b.button('只读查看').click()
  await b.sheet.getByText(source.text, { exact: true }).waitFor()
  assert.deepEqual(b.calls, [{ action: 'knowledge.sync.read', input: { id: book.id } }])
  await a.open()
  await selected.uncheck()
  await a.sheet.getByText('将撤回', { exact: true }).waitFor()
  await a.button('确认撤回全部').click()
  await a.sheet.waitFor({ state: 'hidden' })
  assert.deepEqual(a.calls.at(-1).input.ids, [])
  await refresh(0)
  assert.equal(await b.page.getByText(/每周三核对|规则.md/).count(), 0)
  await b.sheet.getByText(/已撤回/).waitFor()
  await send()
  await refresh(1)
  await b.button('只读查看').click()
  await b.sheet.getByText(source.text, { exact: true }).waitFor()
  await a.button('移除', a.page.locator('.mf-row').filter({ hasText: source.title })).click()
  await a.sheet.getByText(/从跨设备清单撤回/).waitFor()
  await a.button('确认移除').click()
  await a.sheet.waitFor({ state: 'hidden' })
  await refresh(0)
  assert.equal(await b.page.getByText(/每周三核对|规则.md/).count(), 0)
  assert.deepEqual(b.calls.map(c => c.action), ['knowledge.sync.read', 'knowledge.sync.read'])
  assert.deepEqual(a.calls.map(c => c.action), ['knowledge.sync.publish', 'knowledge.sync.publish', 'knowledge.sync.publish', 'knowledge.remove'])
})
