import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyWorker } from './verify-worker.mjs'

const project = resolve(import.meta.dirname, '../..')

// Do not use an existing profile or any configured collaboration server in this smoke test.
export async function verifyRuntime(root, packaged, { standalone = false } = {}) {
  const { hostExecutable, launchHost } = createRequire(join(root, 'package.json'))('./desktop/host.cjs')
  const executable = hostExecutable(root, packaged, process.execPath)
  // Windows Store temp paths can exceed SQLite's limit once account paths are appended.
  // Only test data goes here. The packaged code must stay outside the checkout.
  const base = join(project, '.cache')
  mkdirSync(base, { recursive: true })
  assert.equal(realpathSync.native(base), base)
  const scratch = mkdtempSync(join(base, 'maxfo-verify-'))
  const fresh = name => mkdtempSync(join(scratch, name + '-'))
  const env = process.env
  const cloud = env.MAXFO_CLOUD_URL
  const vectors = env.MAXFO_VECTORS_FILE
  const parts = env.MAXFO_HARNESS_DIR
  delete env.MAXFO_CLOUD_URL
  delete env.MAXFO_VECTORS_FILE
  delete env.MAXFO_HARNESS_DIR
  let service
  async function start(home, key, personal = false) {
    service = launchHost({ root, home, executable, key, standalone: personal })
    const { origin, secret } = await service.ready
    assert.equal(await service.probe(), true, 'Host heartbeat did not respond')
    const call = (path, options = {}) => fetch(origin + path, {
      signal: AbortSignal.timeout(10000), redirect: 'error', ...options,
    })
    const headers = { 'X-Maxfo-Secret': secret }
    assert.equal((await call('/')).status, 403, 'Anonymous desktop access must be denied')
    const page = await call('/', { headers })
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /id="app"/)
    const cookie = page.headers.get('set-cookie')
    assert.ok(cookie?.includes('HttpOnly') && cookie.includes('SameSite=Strict'))
    const asset = html.match(/src="([^"]+\.js)"/)?.[1]
    assert.ok(asset)
    const local = new URL(asset, origin)
    assert.equal(local.origin, origin)
    const response = await call(local.pathname, { headers })
    assert.equal(response.status, 200)
    await response.body.cancel()
    return async function api(action, input = {}, status = 200) {
      const response = await call('/api', {
        method: 'POST', body: JSON.stringify({ action, input }),
        headers: { ...headers, Cookie: cookie.split(';')[0], 'Content-Type': 'application/json', Origin: origin },
      })
      // Never print the body. Registration returns private recovery material.
      assert.equal(response.status, status, '本机宿主检查失败 ' + action)
      return (await response.json()).data
    }
  }
  async function stop() {
    assert.equal((await service.close()).code, 0, 'IPC shutdown did not complete')
    service = undefined
  }
  try {
    if (packaged) verifyWorker(root, fresh('worker'))
    const api = await start(fresh('legacy'), randomBytes(32).toString('base64'))
    const data = await api('state')
    assert.ok(data.mode === 'embedded' && !data.standalone && !data.session && !data.messages.length)
    // A crypto API can exist yet reject Argon2 at runtime. Exercise the real
    // registration and password verification paths using this exact executable.
    const username = '打包验证'
    const password = randomBytes(32).toString('base64url')
    const registered = (await api('register', { username, password })).session
    assert.ok(registered?.accountId && registered.username === username && !registered.locked)
    assert.ok(!(await api('logout')).session)
    await api('login', { username, password: password + 'x' }, 400)
    assert.ok(!(await api('state')).session)
    const loggedIn = (await api('login', { username, password })).session
    assert.ok(loggedIn?.accountId === registered.accountId && loggedIn.username === username && !loggedIn.locked)
    assert.ok(!(await api('logout')).session)
    await stop()
    if (standalone) {
      // A standalone home must be empty before first use. Never reuse the
      // worker's files, the registration fixture, its vault key or its cookie.
      const home = fresh('单机 工作台')
      const key = randomBytes(32).toString('base64')
      let first
      for (const phase of ['首次启动', '冷启动']) {
        const local = await start(home, key, true)
        const state = await local('state')
        const user = state.session
        assert.ok(state.standalone === true && state.mode === 'embedded' && !state.initializing &&
          !state.modelSetupRequired && state.settings && !state.messages.length && !state.conversations.length &&
          user?.accountId && user.deviceId && user.username && !user.locked, phase + '没有直接进入单机工作台')
        if (first) assert.ok(user.accountId === first.accountId && user.deviceId === first.deviceId &&
          user.username === first.username, '单机工作台重启后身份不一致')
        first = user
        await local('logout', {}, 400)
        assert.ok((await local('state')).session?.accountId === user.accountId, '单机身份被账号操作改变')
        await stop()
        for (const path of ['identity.sealed', 'device.id', 'embedded/routing.sqlite']) {
          assert.ok(lstatSync(join(home, 'personal', path)).isFile(), '单机工作台持久化数据不完整')
        }
        assert.ok(!existsSync(join(home, 'embedded')), '单机工作台误用了旧版数据目录')
      }
    }
  } finally {
    if (cloud !== undefined) env.MAXFO_CLOUD_URL = cloud
    if (vectors !== undefined) env.MAXFO_VECTORS_FILE = vectors
    if (parts !== undefined) env.MAXFO_HARNESS_DIR = parts
    await service?.close()
    if (realpathSync.native(scratch) === scratch && dirname(scratch) === base && /^maxfo-verify-[a-zA-Z0-9]+$/.test(basename(scratch))) {
      rmSync(scratch, { recursive: true, maxRetries: 4 })
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await verifyRuntime(project, false, { standalone: true })
  console.log('桌面独立宿主、窗口会话、注册、错密拒绝、重登、单机免登录启动、身份恢复和退出验证通过')
}
