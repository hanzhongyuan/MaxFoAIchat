import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { computed, reactive } from 'vue'
import { indexMembers, memberLabel, memberName, nameFor, titleFor } from '../view.ts'

const card = (id, name, other = false) => ({
  id, name, ownerId: other ? 'peer' : 'me', ownerName: other ? '陈悦' : '本人', role: '校对', shared: true,
})
const room = (id, kind, title, extra = {}) => ({
  id, kind, title, agentIds: [], memberIds: [], archived: false, unread: 0, lastAt: 1, draft: '', lastText: '', ...extra,
})

test('成员索引保留重名、短尾号、好友优先顺序和原位更新，逐行取名不重新扫描全表', () => {
  const agents = [card('first-12345678', '同名'), card('other-12345678', '同名'), card('5678', '同名'),
    card('abcd', '同名', true), { ...card('manager', '同名'), manager: true }, card('single', '重复名片'), card('single', '重复名片')]
  const friends = [{ accountId: 'peer', username: '陈悦' }, { accountId: 'second', username: '张敏' }]
  const state = reactive({ session: { accountId: 'me', username: '本人' }, friends, agents, conversations: [] })
  const members = computed(() => indexMembers(state))
  const compare = () => {
    for (const id of [...state.agents.map(a => a.id), 'peer', 'me', 'missing']) {
      assert.deepEqual(memberLabel(state, id, members.value), memberLabel(state, id))
      assert.equal(memberName(state, id, members.value), memberName(state, id))
      assert.equal(nameFor(state, id, members.value), nameFor(state, id))
    }
    for (const chat of [
      room('a', 'ai', '', { agentIds: [agents[0].id] }),
      room('b', 'agent', '', { agentIds: ['5678', 'abcd'] }),
      room('c', 'direct', '', { memberIds: ['second', 'peer'] }),
    ]) assert.equal(titleFor(state, chat, members.value), titleFor(state, chat))
  }
  compare()
  state.agents[0].name = '改名'
  state.agents[2].manager = true
  state.friends.reverse()
  state.session.accountId = 'peer'
  compare()
  let reads = 0
  const counted = rows => new Proxy(rows, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++
    return Reflect.get(target, key, receiver)
  } })
  const large = {
    session: { accountId: 'me' },
    agents: counted(Array.from({ length: 1000 }, (_, i) => card('id-' + i, '智能体' + i))),
    friends: counted(Array.from({ length: 1000 }, (_, i) => ({ accountId: 'user-' + i, username: '好友' + i }))),
  }
  const index = indexMembers(large)
  assert.ok(reads <= 2_000)
  reads = 0
  for (let i = 0; i < 1000; i++) {
    assert.equal(titleFor(large, { kind: 'ai', agentIds: ['id-' + i] }, index), '智能体' + i)
    assert.equal(titleFor(large, { kind: 'direct', memberIds: ['user-' + i] }, index), '好友' + i)
  }
  assert.equal(reads, 0)
})

async function preview(t) {
  const entry = `
    import { createApp, h, ref, nextTick } from 'vue'
    import { key } from '/ui/desk.ts'
    import ConversationList from '/ui/components/ConversationList.vue'
    import Contacts from '/ui/components/Contacts.vue'
    import AddFriendSheet from '/ui/components/AddFriendSheet.vue'
    import '/ui/style.css'
    let app
    window.mount = async ({ data, page, background }) => {
      app?.unmount()
      const state = ref(data), active = ref(), calls = [], list = ref(), closed = ref(false)
      const desk = { state, me:'me', page:ref(page), archive:ref(false), detail:ref(false),
        command:async (...args) => {
          calls.push(args)
          if (args[0] === 'friend.search') return { ...data.friends[0], status:'friend' }
        }, created:()=>calls.push(['created']), notify:text=>calls.push(['notice', text]),
        open:async id => { calls.push(['open', id]); active.value = data.conversations.find(c => c.id === id) },
        searchFriend:name=>calls.push(['search', name]), settings:id=>calls.push(['settings', id]) }
      if (background) {
        desk.directoryJob = job => { calls.push(['job', job]); return !window.busy }
        desk.createChat = input => { calls.push(['chat', input]); return !window.busy }
      }
      Object.assign(window, { desk, calls, busy:false, focusSearch:() => list.value.focusSearch() })
      app = createApp({ render: () => {
        if (page === 'contacts') return h(Contacts)
        if (page === 'friend') return closed.value ? null :
          h(AddFriendSheet, { username:'陈悦', onClose:() => { closed.value = true } })
        return h(ConversationList, { active:active.value, ref:list })
      } })
      app.provide(key, desk).mount('#app')
      await nextTick()
    }
  `
  const { output } = await build({
    root: resolve(import.meta.dirname, '../..'), configFile: false, publicDir: false, logLevel: 'error',
    plugins: [vue(), { name: 'list-check', resolveId(id) { if (id === 'fixture') return id },
      load(id) { if (id === 'fixture') return entry } }],
    build: { write: false, cssCodeSplit: false, rollupOptions: { input: 'fixture', output: { inlineDynamicImports: true } } },
  })
  let browser
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const failures = []
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { browser = await chromium.launch({ channel, executablePath, headless: true }); break }
    catch (error) { failures.push(error) }
  }
  if (!browser) throw new AggregateError(failures)
  const errors = []
  t.after(async () => { await browser.close(); assert.deepEqual(errors, []) })
  const page = await browser.newPage({ offline: true, locale: 'zh-CN', viewport: { width: 1240, height: 780 } })
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(6000)
  await page.route('**/*', route => route.request().url() === 'http://localhost/' ? route.fulfill({
    contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="app" style="display:flex"></div>',
  }) : route.abort())
  await page.goto('http://localhost/')
  await page.addStyleTag({ content: output.find(item => item.fileName.endsWith('.css')).source })
  await page.addScriptTag({ type: 'module', content: output.find(item => item.type === 'chunk').code })
  await page.waitForFunction(() => typeof window.mount === 'function')
  return page
}

test('分组搜索、长列表滚动与键盘跳转、归档、名片授权及前后台复制', { timeout: 180_000 }, async t => {
  const page = await preview(t)
  const data = {
    session: { accountId: 'me', username: '本人' }, online: true, devices: [], todos: [], collaborations: [], requests: [],
    agents: [card('owned', '小程'), { ...card('shared', '晓衡', true), canChat: false },
      { ...card('hidden', '未分享', true), shared: false }, { ...card('admin', '管理员'), manager: true }],
    friends: [{ accountId: 'peer', username: '陈悦' }],
    links: [{ id: 'link', status: 'pending', fromAgentId: 'shared', toAgentId: 'owned' }],
    conversations: [
      ...Array.from({ length: 100 }, (_, i) => room('p-' + i, 'project', '项目组' + String(i).padStart(3, '0'))),
      room('child', 'task', '核对单', { parentId: 'p-1', lastAt: 5000, unread: 2, draft: 'Draft-ABC' }),
      room('group', 'group', '真人群', { lastText: '摘要-UVW' }),
      room('orphan', 'task', '受邀小群', { parentId: 'unavailable' }),
      room('done', 'project', '上月归档', { archived: true }),
    ],
  }
  const mount = (view, background = false) => page.evaluate(input => window.mount(input), { page: view, data, background })
  const button = name => page.getByRole('button', { name, exact: true })
  await mount('groups')
  const search = page.getByLabel('搜索会话')
  const items = page.locator('.list .item')
  const grouped = async () => {
    assert.deepEqual(await page.locator('.section-title span').allTextContents(), ['100', '1', '1'])
    assert.ok(await items.count() < 55)
  }
  await grouped()
  await page.evaluate(() => window.focusSearch())
  assert.ok(await search.evaluate(el => el === document.activeElement))
  assert.match(await items.first().innerText(), /项目组001[\s\S]*1 个小群有新消息/)
  for (const word of ['项目组001', '  摘要-uvw  ', '受邀小群', '项目组076', '项目组001']) {
    await search.fill(word)
    assert.equal(await items.count(), 1)
    assert.ok((await items.innerText()).toLowerCase().includes(word.trim().toLowerCase()))
    await search.press('Escape')
    await grouped()
  }
  await search.fill('draft-abc')
  assert.match(await items.innerText(), /小群 · 核对单/)
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  assert.deepEqual(await page.evaluate(() => window.calls), [])
  await search.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.calls), [['open', 'child']])
  assert.equal(await items.getAttribute('aria-current'), 'true')
  await search.fill('项目组001')
  await search.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), ['open', 'p-1'])
  await button('清空搜索').click()
  await button('已归档').click()
  assert.equal(await items.count(), 1)
  assert.match(await items.innerText(), /上月归档/)
  await search.fill('上月')
  await page.evaluate(() => { window.desk.page.value = 'recent' })
  assert.equal(await search.inputValue(), '')
  assert.ok(await items.count() < 55)
  const rows = page.locator('.list .rows')
  await rows.evaluate(el => { el.scrollTop = 74 * 60 })
  await items.filter({ hasText: '项目组064' }).click()
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), ['open', 'p-64'])
  await rows.evaluate(el => { el.scrollTop = el.scrollHeight })
  await items.filter({ hasText: '真人群' }).click()
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), ['open', 'group'])
  await search.fill('项目组000')
  assert.match(await items.innerText(), /项目组000/)
  assert.equal(await rows.evaluate(el => el.scrollTop), 0)

  const directory = page.locator('.directory')
  const people = page.getByLabel('搜索联系人')
  const shareCopy = page.getByRole('checkbox', { name: '允许真人好友查看副本名片' })
  const copy = async () => {
    await directory.getByText('晓衡', { exact: true }).click()
    await button('复制智能体').click()
    assert.equal(await shareCopy.isChecked(), false)
    await page.getByLabel('副本名称').fill('  复核员  ')
  }
  await mount('contacts', true)
  assert.equal(await directory.getByText('未分享').count(), 0)
  assert.equal(await directory.getByText('管理员').count(), 0)
  assert.equal(await directory.locator('.m-badge').innerText(), '1')
  await people.fill('陈悦')
  assert.equal(await directory.locator('.lookup').count(), 0)
  await people.fill('  晓衡@陈悦  ')
  await directory.getByText('晓衡', { exact: true }).click()
  assert.ok(await button('发消息').isDisabled())
  await page.evaluate(() => { window.desk.state.value.agents[1].canChat = true })
  assert.ok(await button('发消息').isEnabled())
  await page.evaluate(() => { window.desk.state.value.online = false })
  assert.ok(await button('发消息').isDisabled())
  await page.evaluate(() => { window.desk.state.value.online = true; window.busy = true })
  await copy()
  await button('创建副本').click()
  assert.match(await page.getByRole('alert').innerText(), /正在处理/)
  await page.evaluate(() => { window.busy = false })
  await button('创建副本').click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  const jobs = await page.evaluate(() => window.calls)
  assert.equal(jobs.length, 2)
  assert.deepEqual(jobs[0], jobs[1])
  const requestId = jobs[0][1].input.requestId
  assert.ok(requestId)
  assert.deepEqual(jobs[0], ['job', { action: 'agent.copy', input: { agentId: 'shared', name: '复核员', requestId },
    key: 'agent:复核员', label: '正在复制「复核员」…', success: '已复制「复核员」' }])
  await page.evaluate(() => { window.desk.state.value.agents[1].shared = false })
  assert.equal(await button('复制智能体').count(), 0)
  assert.equal(await directory.getByText('晓衡', { exact: true }).count(), 0)
  await mount('contacts')
  await copy()
  await shareCopy.check()
  await shareCopy.uncheck()
  await button('创建副本').click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  const legacy = await page.evaluate(() => window.calls)
  assert.deepEqual(legacy.map(([name]) => name), ['agent.copy', 'created'])
  assert.ok(legacy[0][1].requestId)
  assert.equal('shared' in legacy[0][1], false)
  await copy()
  await shareCopy.check()
  await button('创建副本').click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  const sharedCopy = await page.evaluate(() => window.calls[2][1])
  assert.equal(sharedCopy.shared, true)
  assert.notEqual(sharedCopy.requestId, legacy[0][1].requestId)

  await mount('contacts', true)
  const send = button('发消息')
  await directory.getByText('陈悦', { exact: true }).click()
  await page.evaluate(() => { window.busy = true })
  await send.click()
  await page.evaluate(() => { window.busy = false })
  await send.click()
  await directory.getByText('小程', { exact: true }).click()
  await send.click()
  await page.evaluate(() => { window.desk.state.value.links[0].status = 'accepted' })
  await button('查看互聊').click()
  const chats = await page.evaluate(() => window.calls)
  assert.deepEqual(chats.map(([action]) => action), ['chat', 'notice', 'chat', 'chat', 'chat'])
  assert.deepEqual(chats[0], chats[2])
  assert.deepEqual(chats.filter(([name]) => name === 'chat').map(([, {requestId, ...input}]) => {
    assert.ok(requestId)
    return input
  }), [
    {kind:'direct', memberIds:['peer']}, {kind:'direct', memberIds:['peer']},
    {kind:'ai', agentIds:['owned']}, {kind:'agent', agentIds:['shared','owned']},
  ])
  await mount('contacts')
  await directory.getByText('陈悦', { exact: true }).click()
  await send.click()
  assert.deepEqual(await page.evaluate(() => window.calls.map(([name]) => name)), ['create', 'created'])
  await mount('friend', true)
  await page.evaluate(() => { window.busy = true })
  await send.click()
  assert.match(await page.getByRole('dialog').getByRole('alert').innerText(), /正在打开/)
  await page.evaluate(() => { window.busy = false })
  await send.click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  const fromLookup = await page.evaluate(() => window.calls)
  assert.deepEqual(fromLookup.map(([name]) => name), ['friend.search', 'chat', 'chat'])
  assert.deepEqual(fromLookup[1], fromLookup[2])
  assert.ok(fromLookup[1][1].requestId)
  assert.deepEqual(fromLookup[1][1], { kind:'direct', memberIds:['peer'], requestId:fromLookup[1][1].requestId })
  await mount('friend')
  await send.click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.deepEqual(await page.evaluate(() => window.calls.map(([name]) => name)), ['friend.search', 'create', 'created'])

  data.friends = Array.from({ length: 700 }, (_, i) => ({ accountId: 'f-' + i, username: '同事' + i }))
  data.agents = Array.from({ length: 150 }, (_, i) => card('a-' + i, '核对员' + i))
  await mount('contacts')
  const lines = directory.locator('.line')
  assert.deepEqual(await directory.locator('h3').allTextContents(), ['真人好友 · 700', '我的智能体 · 150', '系统好友 · 1'])
  assert.ok(await lines.count() < 80)
  await directory.evaluate(el => { el.scrollTop = 50 * 349 })
  await directory.getByText('同事350', { exact: true }).click()
  assert.equal(await page.locator('.hero h2').innerText(), '同事350')
  await directory.evaluate(el => { el.scrollTop = el.scrollHeight })
  await directory.getByText('核对员148', { exact: true }).click()
  assert.equal(await page.locator('.hero h2').innerText(), '核对员148')
  await page.keyboard.press('Tab')
  assert.ok(await page.evaluate(() => document.activeElement.textContent.includes('核对员149')))
  await page.keyboard.press('Shift+Tab')
  assert.ok(await page.evaluate(() => document.activeElement.textContent.includes('核对员148')))
  await people.fill('同事585')
  assert.equal(await lines.count(), 3)
  await directory.getByText('同事585', { exact: true }).click()
  assert.equal(await page.locator('.hero h2').innerText(), '同事585')
  await people.fill('')
  assert.ok(await lines.count() < 80)
  assert.equal(await directory.evaluate(el => el.scrollTop), 0)
  await directory.getByText('同事15', { exact: true }).click()
  await page.keyboard.press('Tab')
  assert.ok(await page.evaluate(() => document.activeElement.textContent.includes('同事16')))
})
