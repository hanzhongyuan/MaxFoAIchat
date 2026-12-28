import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { installation } from '../src/host/config.ts'
import { HostControl } from '../src/host/control.ts'
import { MemoryLibrary } from '../src/host/library.ts'
import { memoryImplementation } from '../src/host/library-components.ts'
import { Rooms } from '../src/host/rooms.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { MemoryView } from '../src/shared/api.ts'

const original = { implementation: 'scan', memory: 'hybrid', generation: 0 }
const priority = { implementation: 'priority', memory: 'recent', generation: 1 }

/** Both accounts use signed messages, the normal encrypted membership partitions,
 * a real project lease and file-backed SQLite. Only generation is synthetic. */
async function fixture(t: TestContext) {
  const files = mkdtempDisposableSync(join(tmpdir(), 'maxfo-sealed-components-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const client = (deviceId: string) => new SyncClient({
    deviceId, masterKey: randomBytes(32), call: cloud.call,
    openStore: id => SqliteStore.forAccount(join(files.path, deviceId), id),
  })
  const a = client('owner-device'), b = client('member-device')
  const password = randomUUID()
  const owner = await a.register('项目负责人', password)
  const member = await b.register('项目成员', randomUUID())
  const request = await a.call<{ id: string }>('chat.request', { username: member.username })
  await b.call('chat.respond', { requestId: request.id, accept: true })
  const bot = await a.call<{ id: string }>('chat.createAgent', {
    requestId: randomUUID(), name: '小程', role: '汇总', shared: false,
  })
  const room = await a.call<ConversationView>('chat.create', {
    requestId: randomUUID(), kind: 'project', title: '年报', memberIds: [member.accountId], agentIds: [bot.id],
  })
  const scopeId = room.id
  const members = new Rooms(b, await b.refresh(), randomBytes(32))
  const proposals = new MemoryLibrary(b, members)
  await proposals.refresh()
  let calls = 0
  const started = Promise.withResolvers<void>()
  async function open() {
    const rooms = new Rooms(a, await a.refresh(), randomBytes(32))
    const library = new MemoryLibrary(a, rooms)
    await library.refresh()
    const app = new ProjectAutomation(a.store, {
      accountId: owner.accountId, workspace: files.path, basis: id => library.basis(id),
      authorize: (id, kind) => control.authorize(id, kind),
      generate: async ({ signal }) => {
        if (++calls === 1) {
          started.resolve()
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        }
        return '年报汇总稿'
      },
      post: async (id, text, agentId, clientId) => {
        assert.equal((await a.send(id, text, { agentId, clientId })).status, 'sent')
      },
    })
    app.ensure(rooms.view(rooms.room(scopeId)), rooms.state.agents)
    const control: HostControl = new HostControl(a, rooms, {
      recover: id => app.recover(id),
      restore: (id, snapshot, digest) => app.restore(id, snapshot, digest),
      snapshot: id => app.snapshot(id),
      suspendForTransfer: id => app.suspendForTransfer(id),
    })
    await control.refresh()
    const port = {
      scheduler: app,
      authorize: () => control.authorize(scopeId, 'dispatch'),
      current: () => control.status(scopeId).canRun,
    }
    return { rooms, library, app, control, port, components: () => library.components(scopeId, app),
      replace: (name: string, generation: number) => library.replaceComponents(scopeId, name, generation, port),
      close: async () => { control.close(); app.stop(); await app.idle(); library.close() } }
  }
  let host = await open()
  t.after(async () => {
    try {
      await host.close()
      proposals.close()
    } finally {
      a.expire()
      b.expire()
      db.close()
      files.remove()
    }
  })
  return {
    a, b, room, scopeId, proposals, member, started, assigneeId: bot.id,
    get host() { return host },
    get calls() { return calls },
    async restart() {
      await host.close()
      await a.logout()
      await a.login(owner.username, password)
      return host = await open()
    },
  }
}

test('P24 · a signed project proposal, its deletion controls and partially satisfied waits survive the joint switch', async t => {
  const f = await fixture(t)
  const { host, scopeId, assigneeId, proposals, a, b } = f
  const { library, app } = host
  assert.deepEqual(host.components(), original)
  const earlier = await library.command('memory.save', { scopeId, text: '交付 交付 交付' }) as MemoryView
  const later = await library.command('memory.save', {
    scopeId, text: '读取报表，汇总数据，复核资料，通过审批之后交付文件',
  }) as MemoryView
  assert.deepEqual(await library.search(scopeId, '交付'), [earlier.text, later.text])
  const erased = await library.command('memory.save', { scopeId, text: '过期条目，仅限本群' }) as MemoryView
  await library.command('memory.delete', { ...erased })
  const proposal = await proposals.command('memory.propose', { ...earlier, text: '交付中英文年报' }) as MemoryView
  host.rooms.update(await a.refresh())
  await library.refresh()
  assert.ok(library.view().some(row => row.id === proposal.id && !row.confirmed))
  const before = library.basis(scopeId)
  await app.command('project.plan', { conversationId: scopeId, requestId: 'plan',
    steps: [{ id: 'review', title: '复核年报', assigneeId }] })
  await f.started.promise
  await assert.rejects(host.replace('priority', 0))
  assert.deepEqual(host.components(), original)
  const { pauseId } = await app.command('project.pause', { conversationId: scopeId, requestId: 'pause',
    taskId: 'review', waits: ['material', 'approval'] }) as { pauseId: string }
  await app.idle()
  const approved = { conversationId: scopeId, requestId: 'approved', taskId: 'review',
    pauseId, kind: 'approval', revision: 1 }
  const receipt = await app.command('project.satisfy', approved)
  await app.idle()
  const paused = app.view(scopeId)!.tasks[0]
  assert.equal(paused.status, 'paused')
  assert.equal(paused.waits!.filter(row => row.satisfied).length, 1)
  const messages = await a.sync(scopeId)
  assert.deepEqual(await host.replace('priority', 0), priority)
  assert.equal((await a.sync(scopeId)).length, messages.length)
  assert.deepEqual(await library.search(scopeId, '交付'), [later.text, earlier.text])
  assert.equal(library.basis(scopeId), before)
  assert.equal(f.calls, 1)
  assert.deepEqual(app.view(scopeId)!.tasks[0], paused)
  assert.deepEqual(a.store.entries('harness.memory.positions'), [])
  assert.deepEqual(a.store.entries('harness.memory.binding'), [])
  assert.deepEqual(a.store.entries('components'), [])
  const resumed = await f.restart()
  assert.deepEqual(resumed.components(), priority)
  assert.deepEqual(await resumed.library.search(scopeId, '交付'), [later.text, earlier.text])
  assert.deepEqual(resumed.app.view(scopeId)!.tasks[0], paused)
  assert.deepEqual(await resumed.app.command('project.satisfy', approved), receipt)
  assert.equal(f.calls, 1)
  const material = { ...approved, kind: 'material', requestId: 'material' }
  const manual = { ...approved, kind: 'manual', requestId: 'manual' }
  await resumed.app.command('project.satisfy', material)
  const released = await resumed.app.command('project.satisfy', manual)
  await resumed.app.idle()
  assert.deepEqual(await resumed.app.command('project.satisfy', manual), released)
  assert.equal(resumed.app.view(scopeId)!.tasks[0].status, 'submitted')
  assert.equal(f.calls, 2)
  const oldSave = messages.find(row => (row.data as { text?: string })?.text === erased.text)!
  await a.send(scopeId, '重送已删除的旧修订', { data: oldSave.data })
  await assert.rejects(resumed.library.command('memory.history', { ...erased }))
  assert.ok(!(await resumed.library.search(scopeId, erased.text)).includes(erased.text))
  assert.ok(!resumed.library.view().some(row => row.id === erased.id))
  await assert.rejects(proposals.command('memory.confirm', { ...proposal }))
  const confirm = { ...proposal, requestId: 'confirm-signed' }
  const revised = await resumed.library.command('memory.confirm', confirm) as MemoryView
  assert.deepEqual(await resumed.library.command('memory.confirm', confirm), revised)
  assert.equal(revised.version, 2)
  assert.equal(revised.id, earlier.id)
  assert.equal(revised.text, proposal.text)
  await proposals.refresh()
  assert.deepEqual(await proposals.command('memory.history', { ...revised }), [earlier, revised])
  const feed = await b.sync(scopeId)
  assert.equal(feed.filter(row => (row.data as { candidate?: string })?.candidate === proposal.id).length, 1)
  assert.equal(feed.filter(row => JSON.stringify(row.data ?? {}).includes('recent')).length, 0)
  assert.deepEqual(await resumed.replace('scan', 1), { ...original, generation: 2 })
  assert.deepEqual(await resumed.library.command('memory.history', { ...revised }), [earlier, revised])
})

test('P24 · the encrypted writer and scheduler both roll back on a failed trial, failed commit or lost authority', async t => {
  const f = await fixture(t)
  const { host, scopeId, proposals } = f
  const { library, app, port } = host
  const row = await library.command('memory.save', { scopeId, text: '保留旧版' }) as MemoryView
  const before = library.basis(scopeId)
  const reject = async () => {
    assert.deepEqual(host.components(), original)
    assert.equal(library.basis(scopeId), before)
    assert.deepEqual(await library.command('memory.history', { ...row }), [row])
  }
  await assert.rejects(host.replace('unknown', 0))
  await assert.rejects(host.replace('priority', 9))
  await assert.rejects(proposals.replaceComponents(scopeId, 'priority', 0, port))
  await assert.rejects(library.replaceComponents(scopeId, 'priority', 0, { ...port, authorize: async () => false }))
  await reject()
  const Candidate = memoryImplementation({ implementation: 'priority', generation: 1 })
  const failed = t.mock.method(Candidate.prototype, 'lookup', () => { throw new Error('successor lookup failed') })
  await assert.rejects(host.replace('priority', 0), /successor lookup failed/)
  failed.mock.restore()
  await reject()
  await assert.rejects(library.replaceComponents(scopeId, 'priority', 0, {
    ...port, current: () => port.current() && app.schedulerComponent(scopeId).generation === 0,
  }), /无权/)
  await reject()
  const replace = app.replaceSchedulerComponent.bind(app)
  const interrupted = t.mock.method(app, 'replaceSchedulerComponent', (...args: Parameters<typeof replace>) => {
    replace(...args)
    throw new Error('after scheduling activation')
  })
  await assert.rejects(host.replace('priority', 0), /after scheduling activation/)
  interrupted.mock.restore()
  await reject()
  const setSecret = f.a.setSecret.bind(f.a)
  const denied = t.mock.method(f.a, 'setSecret', (table: string, id: string, value: unknown) => {
    const record = value as { key?: string, value?: { implementation?: string } }
    if (record?.key === 'current' && record.value?.implementation === 'priority') {
      throw new Error('encrypted selection unavailable')
    }
    setSecret(table, id, value)
  })
  await assert.rejects(host.replace('priority', 0), /encrypted selection unavailable/)
  denied.mock.restore()
  await reject()
  const restarted = await f.restart()
  assert.deepEqual(restarted.components(), original)
  assert.deepEqual(await restarted.library.command('memory.history', { ...row }), [row])
  assert.deepEqual(await restarted.replace('priority', 0), priority)
  await assert.rejects(restarted.replace('scan', 0))
  assert.deepEqual(restarted.components(), priority)
})

test('P24 · changing the signed project membership during authorization invalidates the pending replacement', async t => {
  const f = await fixture(t)
  const { host, scopeId, room, member } = f
  const { library, port } = host
  const row = await library.command('memory.save', { scopeId, text: '继续使用原群规' }) as MemoryView
  await assert.rejects(library.replaceComponents(scopeId, 'priority', 0, {
    ...port,
    async authorize() {
      assert.equal(await port.authorize(), true)
      await f.a.call('chat.remove', { conversationId: scopeId, revision: room.revision, accountId: member.accountId })
      return true
    },
  }))
  host.rooms.update(await f.a.refresh())
  await library.refresh()
  assert.deepEqual(host.components(), original)
  assert.deepEqual(await library.command('memory.history', { ...row }), [row])
})

test('P24 · the session requires explicit confirmation and retains each project choice after a fresh login', async t => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'maxfo-component-session-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const start = () => new Session(installation(directory.path, 'embedded'), cloud)
  let session = start()
  t.after(async () => {
    try { await session.close() } finally { db.close(); directory.remove() }
  })
  const account = { username: '组件验收', password: randomUUID() }
  await session.call('register', account)
  const { data } = await session.call('agent.create', { name: '翻译', role: '翻译', requestId: randomUUID() })
  const create = async (title: string) => (await session.call('create', {
    requestId: randomUUID(), kind: 'project', title, agentIds: [data.agents[0].id],
  })).data.activeId!
  const first = await create('中文年报')
  const second = await create('英文年报')
  const request = { conversationId: first, implementation: 'priority', generation: 0, confirmed: true }
  await assert.rejects(session.call('components.replace', { ...request, confirmed: false }), /确认/)
  await assert.rejects(session.call('components.replace', { ...request, conversationId: data.activeId }), /群主/)
  await assert.rejects(session.call('components.replace', { ...request, implementation: 'other' }), /选择/)
  const receipt = await session.call('components.replace', request)
  assert.deepEqual(receipt.result, priority)
  assert.deepEqual(receipt.data.projects.find(p => p.conversationId === first)?.components, priority)
  assert.deepEqual(receipt.data.projects.find(p => p.conversationId === second)?.components, original)
  await assert.rejects(session.call('components.replace', request), /版本已变化/)
  await session.close()
  session = start()
  const login = await session.call('login', account)
  assert.deepEqual(login.data.projects.find(p => p.conversationId === first)?.components, priority)
  assert.deepEqual(login.data.projects.find(p => p.conversationId === second)?.components, original)
  const restored = await session.call('components.replace', { ...request, implementation: 'scan', generation: 1 })
  assert.deepEqual(restored.result, { ...original, generation: 2 })
})
