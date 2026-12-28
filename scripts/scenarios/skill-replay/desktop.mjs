/**
 * Use the current desktop renderer through its loopback host. The only model
 * transport is this run's inbox. No answers are provided in advance.
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { listenHost, UserError } from '../../../src/host/http.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'

const base = resolve(import.meta.dirname, '../../../artifacts/skill-replay')
mkdirSync(base, { recursive: true })
const dir = mkdtempSync(join(base, 'desktop-'))
console.log('证据目录', dir)
const save = (name, payload) => writeFileSync(join(dir, name), JSON.stringify(payload, null, 2) + '\n', { flag: 'wx' })
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const allowed = new Set(['login', 'logout', 'state', 'open', 'read', 'draft', 'history.page', 'agent.create',
  'skill.get', 'skill.search', 'skill.save', 'skill.trial', 'skill.copy', 'skill.rollback'])
const timeout = 900_000
const requests = [], actions = [], errors = []
const model = 'replay-inbox', endpoint = 'http://127.0.0.1:11434/v1'
const terminal = process.argv.includes('--terminal') ? createInterface({ input: process.stdin, output: process.stdout }) : null

async function inbox(url, init) {
  assert.equal(String(url), endpoint + '/chat/completions')
  const wire = JSON.parse(String(init.body))
  assert.equal(wire.model, model)
  assert.deepEqual(wire.messages.map(m => m.role), ['system', 'user'])
  assert.equal(wire.tools, undefined)
  const id = String(requests.length + 1).padStart(2, '0')
  const incoming = 'request-' + id + '.json', reply = 'answer-' + id + '.json'
  const path = join(dir, reply)
  assert.ok(!existsSync(path), '不能预写答案')
  save(incoming, wire)
  const entry = { incoming, reply, requestHash: hash(join(dir, incoming)) }
  requests.push(entry)
  console.log(incoming, JSON.stringify(wire.messages))
  if (terminal) {
    const answer = await terminal.question('代答 > ', { signal: init.signal })
    save(reply, { answer })
  }
  const due = Date.now() + timeout
  while (!existsSync(path)) {
    if (Date.now() > due) throw new Error('代答超时')
    await delay(300, undefined, { signal: init.signal })
  }
  const { answer } = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''))
  assert.equal(typeof answer, 'string')
  assert.ok(answer.trim())
  entry.replyHash = hash(path)
  const frame = { id: randomUUID(), choices: [{ index: 0, delta: { content: answer }, finish_reason: 'stop' }] }
  return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
}

async function launch() {
  const args = ['--disable-background-networking', '--disable-sync',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath: process.env.MAXFO_TEST_BROWSER, args })
  const failures = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, args, headless: true }) } catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures, '请提供 Chrome 或 Edge')
}

const clean = new AsyncDisposableStack()
if (terminal) clean.defer(() => { terminal.close(); process.stdin.unref?.() })
try {
  delete process.env.MAXFO_VECTORS_FILE
  const tmp = clean.use(mkdtempDisposableSync(join(base, 'private-')))
  const webRoot = join(tmp.path, 'web')
  cpSync(resolve('dist'), webRoot, { recursive: true })
  const files = ['index.html', ...readdirSync(join(webRoot, 'assets')).map(name => 'assets/' + name)]
  save('inputs.json', {
    node: process.version, inputs: Object.fromEntries(['scripts/scenarios/skill-replay/desktop.mjs',
      'src/host/skills.ts', 'src/host/learning.ts', 'src/host/desk.ts', 'ui/skills/SkillOverview.vue',
      'ui/skills/SkillsPanel.vue', 'ui/skills/SkillEditor.vue'].map(file => [file, hash(file)])),
    dist: Object.fromEntries(files.map(file => [file, hash(join(webRoot, file))])),
  })
  const database = new SqliteStore()
  clean.defer(() => database.close())
  const cloud = createCloud(database, { files: { objectRoot: join(tmp.path, 'objects') } })
  const config = installation(tmp.path, 'embedded')
  clean.defer(() => config.master.fill(0))
  config.modelPort = { fetch: inbox, timeoutMs: timeout }
  const username = '复核' + randomUUID().slice(0, 8), password = randomUUID()
  const setup = new Session(config, cloud)
  try {
    const { data } = await setup.call('register', { username, password })
    assert.deepEqual(data.skills, [])
    await setup.call('settings.save', { settings: { ...data.settings, notifications: false,
      model: { ...data.settings.model, provider: 'local', roles: ['planning'], model, endpoint } } })
  } finally { await setup.close() }
  const app = await listenHost({ webRoot, open() {
    const session = new Session(config, cloud)
    return {
      async call(action, input) {
        if (!allowed.has(action)) {
          errors.push('unexpected action ' + action)
          throw new UserError('未开放该操作')
        }
        const response = await session.call(action, input)
        if (action.startsWith('skill.')) {
          actions.push({ action, input, result: response.result })
          save('action-' + String(actions.length).padStart(2, '0') + '.json', actions.at(-1))
        }
        return response
      },
      close: () => session.close(),
    }
  } })
  clean.defer(() => app.close())
  const browser = await launch()
  clean.defer(() => browser.close())
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1520, height: 1050 },
    serviceWorkers: 'block', acceptDownloads: false })
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === app.url) return route.continue()
    errors.push('unexpected browser destination')
    return route.abort()
  })
  await context.routeWebSocket('**/*', socket => { errors.push('unexpected WebSocket'); return socket.close() })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  page.on('pageerror', err => errors.push(err.name))
  page.on('response', res => {
    if (!res.ok()) errors.push(res.url().endsWith('/api') ? res.request().postDataJSON().action : res.status())
  })
  const dialog = page.locator('dialog[open]')
  const btn = (name, where = page) => where.getByRole('button', { name, exact: true })
  const click = (name, where) => btn(name, where).click()
  const field = name => dialog.getByLabel(name, { exact: true })
  const confirm = async (label, action) => {
    const [response] = await Promise.all([page.waitForResponse(r => r.url().endsWith('/api') &&
      r.request().postDataJSON().action === action, { timeout: timeout + 15_000 }), click(label, dialog)])
    assert.ok(response.ok(), action)
    await dialog.waitFor({ state: 'hidden' })
    return (await response.json()).result
  }
  const shot = async name => {
    assert.equal(await page.locator('.auth-form, input[type=password], .secret, .mf-secret').count(), 0)
    await page.mouse.move(2, 2)
    await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
    save(name + '.json', { screen: await page.locator('body').innerText(), hash: hash(join(dir, name + '.png')) })
  }
  const login = async () => {
    await page.locator('[name=username]').fill(username)
    await page.locator('[name=password]').fill(password)
    await click('登录')
    await btn('新建').waitFor()
  }
  const trial = async () => {
    await click('试跑并启用')
    return confirm('确认试跑', 'skill.trial')
  }
  const switchTo = async label => {
    await click(label)
    return confirm('确认切换', 'skill.rollback')
  }
  const check = (item, revision, active, status) => {
    assert.deepEqual([item.revision, item.activeRevision, item.status], [revision, active, status])
    console.log(item.name, item.version, item.status, '选用', item.activeRevision)
  }
  try {
    await page.goto(app.url)
    await login()
    await click('新建')
    await click('创建智能体', page.locator('.menu'))
    await dialog.getByPlaceholder('为智能体取个名字').fill('小禾')
    await dialog.getByPlaceholder('例如，产品分析师').fill('仓库对账员')
    await click('创建', dialog)
    await page.locator('.heading h2').filter({ hasText: '小禾' }).waitFor()
    await click('设置')
    await click('技能库')
    await click('新建技能')
    const title = '批号重复核对'
    await field('技能名称').fill(title)
    await field('适用场景').fill('核对合并的两批入库单，找出重复批号。')
    await field('操作步骤').fill('英文逗号分隔的批号。只输出重复批号，每个只写一次，按首次出现顺序排列，英文逗号连接。')
    await field('试跑输入').fill('K31,B04,M19,K31,B04')
    await field('预期输出').fill('K31,B04')
    await shot('01-editor')
    const original = await confirm('保存草稿', 'skill.save')
    check(original, 1, undefined, '待试跑')
    if (terminal) await terminal.question('按回车开始。请逐次阅读请求并在 12 秒内回答。')
    check(await trial(), 1, 1, '已启用')
    await shot('02-original')
    await click('起草新版')
    // The new business rule requires alphabetical order. Save an intentionally
    // mistaken draft specifying reverse order, then repair the instructions.
    await field('操作步骤').fill('英文逗号分隔的批号。只输出重复批号，每个只写一次，按字母降序排列，英文逗号连接。')
    await field('试跑输入').fill('Z12,C07,B14,Z12,B14,B14')
    await field('预期输出').fill('B14,Z12')
    check(await confirm('保存草稿', 'skill.save'), 2, 1, '待试跑')
    check(await trial(), 2, 1, '试跑未通过')
    assert.equal(await btn('试跑并启用').count(), 0)
    await shot('03-failed')
    await click('起草新版')
    await field('操作步骤').fill('英文逗号分隔的批号。只输出重复批号，每个只写一次，按字母升序排列，英文逗号连接。')
    check(await confirm('保存草稿', 'skill.save'), 3, 1, '待试跑')
    check(await trial(), 3, 3, '已启用')
    await shot('04-revised')
    check(await switchTo('回退到 v1'), 3, 1, '已验证')
    await shot('05-rollback')
    await click('返回聊天')
    await click('设置')
    await click('退出登录')
    await click('退出登录', dialog)
    await login()
    await click('设置')
    await click('技能库')
    await click('查看' + title + ' v3')
    await btn('选用 v3').waitFor()
    check(actions.at(-1).result, 3, 1, '已验证')
    await shot('06-relogin')
    check(await switchTo('选用 v3'), 3, 3, '已启用')
    await click('复制技能')
    const copy = await confirm('创建副本', 'skill.copy')
    check(copy, 1, undefined, '待试跑')
    assert.deepEqual(copy.copiedFrom, { skillId: original.id, revision: 3 })
    assert.notEqual(copy.id, original.id)
    await shot('07-copy')
    assert.equal(requests.length, 3)
    assert.deepEqual(errors, [])
    save('result.json', { browser: browser.version(), actions: actions.length, requests, errors,
      checks: actions.map(({ action, result }) => [action, result.revision, result.activeRevision, result.status]) })
    console.log('桌面操作复核通过', dir)
  } catch (error) {
    save('incomplete.json', { errors, message: error.message, requests })
    console.log(errors)
    throw error
  }
} finally { await clean.disposeAsync() }
