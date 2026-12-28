import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { listenHost, UserError } from '../../../src/host/http.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { writeNew } from '../../review/bridge.ts'
import { exercise } from './desk.mjs'
import { hash, json, now, startService } from './service.mjs'

const root = resolve('artifacts/model-switch-live')
const mode = process.argv[2] ?? 'live'
assert.ok(['live', 'smoke', 'replay'].includes(mode))
const replay = mode === 'replay' ? realpathSync.native(process.argv[3]) : undefined
if (replay) {
  assert.equal(dirname(replay), root)
  assert.equal(json(join(replay, 'trial.json')).mode, 'live')
  assert.equal(json(join(replay, 'browser.json')).finished, true)
}
const smoke = mode === 'smoke' ? {
  1: '纸鸢-10周一10件。',
  6: '纸鸢-10周一10件。纸鸢-10周二5件。纸鸢-10周三10件。纸鸢-10合计25件。',
  7: '纸鸢-10周三10件。纸鸢-10合计25件。',
  10: '纸鸢-10四日合计33件。',
} : undefined
const trial = {
  mode, time: now(), node: process.version, original: replay && basename(replay),
  title: smoke ? '回环联调' : '北仓本周领用复核',
  goal: '按领用记录复核件数。批次编号原样保留，数字使用阿拉伯数字。每项仅提交指定格式的单行正文，不写空格、说明、标题或引号。',
  tasks: [
    '登记首日基数。批次' + (smoke ? '纸鸢-10，周一领用了10' : '青梅-73，周一领用了18') +
      '件。只按「编号周一X件。」填写，编号替换为实际批次编号，X替换为件数。',
    '汇总三日领用。从已验收材料取得批次编号和周一件数，周二比周一少5件，周三是周二的两倍。只按「编号周一X件。编号周二X件。编号周三X件。编号合计X件。」填写，替换每处编号和X。',
    '追加周四领用。沿用已验收三日汇总的批次，周四另领8件。只按「编号四日合计X件。」填写，替换编号和X。',
  ],
}
const permitted = new Set(['register', 'login', 'logout', 'state', 'open', 'history.page', 'read', 'draft',
  'settings.save', 'agent.create', 'create', 'project.plan', 'project.retry', 'project.accept', 'task.model'])
const tracked = new Set(['project.plan', 'project.retry', 'project.accept', 'task.model'])

async function launch() {
  const args = ['--disable-background-networking', '--disable-sync',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  const errors = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless: true, args }) }
    catch (e) { errors.push(e) }
  }
  throw new AggregateError(errors, '未能启动本机浏览器')
}

async function run() {
  delete process.env.MAXFO_VECTORS_FILE
  assert.equal(embeddingInfo().kind, 'builtin')
  mkdirSync(root, { recursive: true })
  assert.equal(realpathSync.native(root), root)
  const dir = mkdtempSync(join(root, mode + '-'))
  console.log(dir)
  const clean = new AsyncDisposableStack()
  const record = { actions: [], states: [], steps: [], errors: [], candidates: [] }
  try {
    const tmp = clean.use(mkdtempDisposableSync(join(root, 'private-')))
    const webRoot = join(tmp.path, 'web')
    cpSync(resolve('dist'), webRoot, { recursive: true })
    const source = ['src/host/session.ts', 'src/host/task-model.ts', 'src/host/desk.ts',
      'src/host/intelligence.ts', 'src/app/automation/index.ts', 'src/harness/model/index.ts',
      ...['run', 'desk', 'service'].map(name => 'scripts/scenarios/model-switch-live/' + name + '.mjs')]
    trial.sources = Object.fromEntries(source.map(file => [file, hash(file)]))
    trial.assets = Object.fromEntries(['index.html', ...readdirSync(join(webRoot, 'assets')).map(f => 'assets/' + f)]
      .map(file => [file, hash(join(webRoot, file))]))
    writeNew(join(dir, 'trial.json'), trial)
    const db = new SqliteStore()
    clean.defer(() => db.close())
    const cloud = createCloud(db, { files: { objectRoot: join(tmp.path, 'objects') } })
    const config = installation(tmp.path, 'embedded')
    clean.defer(() => config.master.fill(0))
    const service = await startService({ dir, replay, smoke })
    clean.defer(() => service.close())
    // Keep the real network transport. Limit its sole destination to our temporary port.
    config.modelPort = {
      timeoutMs: 1_700_000,
      fetch(url, init) {
        assert.equal(String(url), service.endpoint + '/chat/completions')
        return fetch(url, { ...init, redirect: 'error' })
      },
    }
    let workspace
    const app = await listenHost({ webRoot, open: () => {
      const session = new Session(config, cloud)
      return {
        async call(action, input) {
          if (!permitted.has(action) || input.shared || input.deliveryGrantId ||
              (action === 'settings.save' && (input.settings.model.endpoint !== service.endpoint ||
               input.settings.workspace !== workspace))) throw new UserError('超出本轮本机测试范围')
          if (tracked.has(action)) record.actions.push({ at: now(), action, input, count: service.count })
          const result = await session.call(action, input)
          const { data } = result
          if (action === 'register') {
            assert.ok(!data.projects.length && !data.agents.length)
            workspace = data.settings.workspace
          }
          if (data.projects[0]?.tasks.length) {
            const tasks = data.projects[0].tasks.map(({ title, id, status, pauseId, reason, version, text,
              modelOverride, dependsOn }) => ({ title, id, status, pauseId, reason, version, text, modelOverride, dependsOn }))
            const state = { tasks, defaults: data.settings.model, count: service.count }
            if (JSON.stringify(record.states.at(-1)) !== JSON.stringify(state)) record.states.push(state)
          }
          return result
        },
        close: () => session.close(),
      }
    } })
    clean.defer(() => app.close())
    const browser = await launch()
    clean.defer(() => browser.close())
    record.browser = browser.version()
    const context = await browser.newContext({
      locale: 'zh-CN', viewport: { width: 1490, height: 1040 }, serviceWorkers: 'block', acceptDownloads: false,
    })
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin === app.url || ['blob:', 'data:'].includes(url.protocol)) return route.continue()
      record.errors.push('外部请求已阻止')
      return route.abort()
    })
    await context.routeWebSocket('**/*', socket => { record.errors.push('WebSocket 已阻止'); return socket.close() })
    const page = await context.newPage()
    page.setDefaultTimeout(20000)
    page.on('pageerror', e => record.errors.push(e.name))
    page.on('response', r => {
      if (!r.ok()) record.errors.push([r.url().endsWith('/api') ? r.request().postDataJSON().action : 'asset', r.status()])
    })
    try {
      await page.goto(app.url)
      await exercise(page, service, trial, record, dir)
      assert.deepEqual(service.errors, [])
      assert.deepEqual(record.errors, [])
      assert.equal(service.count, 10)
      assert.deepEqual(readdirSync(workspace), [])
      record.workspaceEmpty = true
      record.finished = true
      writeNew(join(dir, 'browser.json'), record)
    } catch (e) {
      console.log('未完成', record.errors, record.actions.at(-1)?.action, record.steps.at(-1)?.name)
      if (!page.isClosed() && !await page.locator('input[type=password],.secret,.mf-secret,.auth-form').count()) {
        console.log((await page.locator('body').innerText()).slice(-800))
      }
      writeNew(join(dir, 'incomplete.json'), record)
      throw e
    }
  } finally { await clean.disposeAsync() }
  console.log('已清理临时账号和数据库', dir)
}

await run()
