import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createRenderer } from 'vue'
import { useHost } from '../ui/host.ts'

// Mount the real lifecycle hooks without a browser or a rendered view.
const renderer = createRenderer({
  patchProp() {}, insert() {}, remove() {}, setText() {}, setElementText() {},
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  parentNode: () => null, nextSibling: () => null
})

async function mount(t: TestContext, signedIn = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const document = Object.assign(new EventTarget(), { hidden: false })
  const window = Object.assign(new EventTarget(), {
    setTimeout, clearTimeout, location: { reload: t.mock.fn() }
  })
  Object.assign(globalThis, { window, document })
  const server = { polls: 0, next: undefined as Promise<Response> | undefined }
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { action } = JSON.parse(String(init.body))
    if (action === 'state') server.polls++
    if (server.next) {
      const next = server.next
      server.next = undefined
      return next
    }
    if (action === 'login' || action === 'register') signedIn = true
    if (action === 'logout') signedIn = false
    const session = signedIn ? { accountId: 'a', deviceId: 'd' } : undefined
    return Response.json({ data: { session, online: server.polls > 1 } })
  })
  let host!: ReturnType<typeof useHost>
  const app = renderer.createApp({ setup() { host = useHost(); return () => null } })
  let mounted = true
  function unmount() {
    if (mounted) app.unmount()
    mounted = false
  }
  t.after(() => {
    unmount()
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
  })
  async function tick(ms: number, expectedPolls: number) {
    t.mock.timers.tick(ms)
    await setImmediate() // Finish fetch, JSON decoding and the next timeout.
    assert.equal(server.polls, expectedPolls)
  }
  app.mount({})
  await tick(0, 1)
  return { host, server, document, window, tick, unmount }
}

for (const action of ['register', 'login']) {
  test(`${action} switches to a single foreground poll within 3.5s`, async t => {
    const { host, tick } = await mount(t)
    await host.command(action)
    await tick(3500, 2)
    assert.equal(host.state.value?.online, true)
    for (let polls = 3; polls <= 5; polls++) await tick(3500, polls)
    await tick(1000, 5) // The original signed-out timeout must have been cancelled.
  })
}

test('logout and hidden windows poll every 15s', async t => {
  const { host, document, tick } = await mount(t, true)
  await host.command('logout')
  await tick(14999, 1)
  await tick(1, 2)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  await host.command('login')
  await tick(14999, 2)
  await tick(1, 3)
})

test('a failed login spanning a poll deadline resumes polling', async t => {
  const { host, server, tick } = await mount(t)
  const pending = Promise.withResolvers<Response>()
  server.next = pending.promise
  const login = host.command('login')
  await tick(15000, 1)
  pending.resolve(Response.json({ error: 'login failed' }, { status: 400 }))
  await assert.rejects(login, /login failed/)
  await tick(15000, 2)
  await tick(15000, 3)
})

test('401 stops automatic polling', async t => {
  const { host, server, tick, window } = await mount(t)
  server.next = Promise.resolve(new Response(null, { status: 401 }))
  await assert.rejects(host.command('login'), /会话已过期/)
  assert.equal(host.state.value, undefined)
  await tick(30000, 1)
  assert.equal(window.location.reload.mock.callCount(), 0)
})

test('unmount stops polling', async t => {
  const { host, tick, unmount } = await mount(t)
  const login = host.command('login')
  unmount()
  await assert.rejects(login, /会话已切换/)
  await tick(30000, 1)
})
