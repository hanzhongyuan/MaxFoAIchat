import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import type { OwnerStatus } from '../src/host/control-snapshots.ts'
import { HostControl } from '../src/host/control.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { TakeoverPreview } from '../src/shared/api.ts'

async function returnAfterNewGroup(t: TestContext, localChange: 'none' | 'acceptance' | 'draft') {
  let now = Date.now()
  const db = new SqliteStore()
  const cloud = createCloud(db, { auth: { now: () => now } })
  const generated: string[] = []
  const device = (deviceId: string) => new SyncClient({
    deviceId, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
    call: (action, input, token) => cloud.call(action, input, token), now: () => now,
  })
  const a = device('original'), b = device('spare')
  const running: { panel: HostControl, app: ProjectAutomation }[] = []
  const files = mkdtempDisposableSync(join(tmpdir(), 'maxfo-handoff-'))
  t.after(async () => {
    for (const { app, panel } of running) {
      panel.close()
      app.stop()
      await app.idle()
    }
    a.expire()
    b.expire()
    db.close()
    files.remove()
  })
  const password = randomUUID()
  const account = await a.register('年报编委', password)
  const agent = await a.call<{ id: string }>('chat.createAgent', {
    requestId: randomUUID(), name: '小陈', role: '撰稿', shared: false,
  })
  const create = (client: SyncClient, title: string, parentId?: string) => client.call<ConversationView>('chat.create', {
    requestId: randomUUID(), kind: parentId ? 'task' : 'project', title, parentId,
    memberIds: [], agentIds: [agent.id],
  })
  const { id: projectId } = await create(a, '年报')
  const { id: existingId } = await create(a, '第一章', projectId)
  await b.login(account.username, password)
  await b.unlockHistory(account.recoveryKey!)
  const status = () => a.call<OwnerStatus>('control.status', { projectId })

  async function prepare(client: SyncClient) {
    const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
    const app = new ProjectAutomation(client.store, {
      workspace: files.path, accountId: rooms.accountId,
      generate: async ({ taskId }) => { generated.push(taskId); return '候选稿 ' + taskId },
      post: async (id, text, agentId, clientId) => { await client.send(id, text, { agentId, clientId }) },
      authorize: (id, kind) => panel.authorize(id, kind),
    })
    const panel: HostControl = new HostControl(client, rooms, {
      snapshot: id => app.snapshot(id),
      restore: (id, value, expected) => app.restore(id, value, expected),
      suspendForTransfer: id => app.suspendForTransfer(id),
      recover: id => app.recover(id),
    })
    running.push({ app, panel })
    const syncRooms = async () => {
      rooms.update(await client.refresh())
      const groups = rooms.state.conversations.filter(r => r.id === projectId || r.parentId === projectId)
      for (const group of groups.sort((x, y) => Number(!!x.parentId) - Number(!!y.parentId))) {
        app.ensure(rooms.view(group), rooms.state.agents)
      }
    }
    const refresh = async () => { await syncRooms(); await panel.refresh() }
    const plan = async (conversationId: string, id: string) => {
      await app.command('project.plan', { conversationId, requestId: randomUUID(),
        steps: [{ id, title: rooms.room(conversationId).title, assigneeId: agent.id }] })
      await app.idle()
      assert.equal(app.view(conversationId)?.tasks[0].status, 'submitted')
    }
    const takeover = async () => {
      const preview = await panel.command('control.preview', { conversationId: projectId }) as TakeoverPreview
      await panel.command('control.takeover', { conversationId: projectId, requestId: randomUUID(),
        confirmed: true, expectedFence: preview.expectedFence, headHash: preview.headHash })
      return preview
    }
    await refresh()
    return { app, panel, plan, syncRooms, refresh, takeover }
  }

  const original = await prepare(a)
  await original.plan(existingId, 'chapter1')
  await original.refresh()
  const lastHead = (await status()).head
  assert.ok(lastHead)
  const lastRoot = original.app.snapshot(projectId)
  const lastChapter = original.app.snapshot(existingId)
  const accept = async (app: ProjectAutomation) => {
    await app.command('project.accept', { conversationId: existingId, taskId: 'chapter1',
      version: 'v1', requestId: randomUUID() })
    await app.idle()
  }
  // Chat and project progress sync separately. A new room may already be visible
  // even though its local candidate has never reached a project snapshot.
  const unsyncedAcceptance = localChange === 'acceptance'
  if (unsyncedAcceptance) await accept(original.app)
  let draftGroup: ConversationView | undefined
  if (localChange === 'draft') {
    draftGroup = await create(a, '第二章', projectId)
    await original.syncRooms()
    await original.plan(draftGroup.id, 'local-draft')
  }
  assert.equal((await status()).head?.hash, lastHead.hash)
  now += 301_000
  const spare = await prepare(b)
  await spare.takeover()
  assert.equal(spare.app.view(existingId)?.tasks[0].status, 'submitted')
  if (!unsyncedAcceptance) await accept(spare.app)
  const { id: addedId } = draftGroup ?? await create(b, '第二章', projectId)
  await spare.refresh()
  await spare.plan(addedId, 'chapter2')
  await spare.refresh()
  await original.refresh()
  assert.deepEqual(original.app.snapshot(projectId), lastRoot)
  const localChapter = original.app.snapshot(existingId)
  if (unsyncedAcceptance) assert.notDeepEqual(localChapter, lastChapter)
  else assert.deepEqual(localChapter, lastChapter)
  assert.deepEqual(original.app.view(addedId)?.tasks.map(task => task.id), draftGroup ? ['local-draft'] : [])
  const preview = await original.takeover()
  assert.deepEqual(Object.fromEntries(preview.tasks.map(task => [task.id, [task.conversationId, task.status]])), {
    chapter1: [existingId, unsyncedAcceptance ? 'submitted' : 'accepted'],
    chapter2: [addedId, 'submitted'],
  })
  await spare.refresh()
  assert.equal((await status()).recoveryPending, true)
  await original.refresh()
  await original.refresh()
  return { ...original, status, projectId, existingId, addedId, generated }
}

test('P13 · 原端离线期间接管端新增任务小群，接回时旧群延续、新群首次导入且不重跑', async t => {
  const f = await returnAfterNewGroup(t, 'none')
  const control = f.panel.status(f.projectId)
  assert.equal(control.canRun, true, control.label)
  assert.equal((await f.status()).recoveryPending, false)
  assert.equal(f.app.view(f.existingId)?.tasks[0].status, 'accepted')
  assert.deepEqual(f.app.view(f.addedId)?.tasks.map(task => [task.id, task.status, task.text]),
    [['chapter2', 'submitted', '候选稿 chapter2']])
  assert.equal(await f.panel.authorize(f.addedId, 'deliver'), true)
  assert.deepEqual(f.generated, ['chapter1', 'chapter2'])
})

test('P13 · 新增小群时原端旧群另有未同步验收，接回仍保留冲突且不部分导入', async t => {
  const f = await returnAfterNewGroup(t, 'acceptance')
  const control = f.panel.status(f.projectId)
  assert.equal(control.canRun, false)
  assert.match(control.label!, /冲突|不一致|已有变化/)
  assert.equal((await f.status()).recoveryPending, true)
  assert.equal(f.app.view(f.existingId)?.tasks[0].status, 'accepted')
  assert.deepEqual(f.app.view(f.addedId)?.tasks, [])
  assert.deepEqual(f.generated, ['chapter1', 'chapter2'])
})

test('P13 · 新群已在本机生成未同步草稿时拒绝覆盖，旧群也不提前导入远端验收', async t => {
  const f = await returnAfterNewGroup(t, 'draft')
  assert.equal(f.panel.status(f.projectId).canRun, false)
  assert.equal((await f.status()).recoveryPending, true)
  assert.equal(f.app.view(f.existingId)?.tasks[0].status, 'submitted')
  assert.deepEqual(f.app.view(f.addedId)?.tasks.map(task => [task.id, task.status, task.text]),
    [['local-draft', 'submitted', '候选稿 local-draft']])
  assert.deepEqual(f.generated, ['chapter1', 'local-draft', 'chapter2'])
})
