import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { Workspace } from '../src/app/workspace/index.ts'
import { createCloud, createCloudClient, listenCloud } from '../src/cloud/index.ts'
import type { Decision } from '../src/cloud/control/effects.ts'
import type { CopyRef, CopyResult } from '../src/harness/copies/index.ts'
import { digest, initialState, installation } from '../src/host/config.ts'
import type { OwnerStatus } from '../src/host/control-snapshots.ts'
import { Desk } from '../src/host/desk.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, TakeoverPreview } from '../src/shared/api.ts'

type Release = Decision & { maySend: boolean }

// Each installation has its own durable account, HTTP listener and signing client.
// Keep the model and the external exit entirely in process.
function fixture(t: TestContext) {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'maxfo-lease-'))
  const home = realpathSync.native(temp.path)
  const store = new SqliteStore(join(home, 'cloud.db'))
  let offset = 0
  const now = () => Date.now() + offset
  const cloud = createCloud(store, { auth: { now }, files: { objectRoot: join(home, 'objects') } })
  const credentials = { username: '项目调度', password: randomUUID() }
  const close: (() => Promise<void>)[] = []
  const calls: { device: string, action: string, clientId: unknown }[] = []
  const snapshotFault = { drop: false, count: 0 }
  const models: { device: string, prompt: string }[] = []
  const late = Promise.withResolvers<string>()
  const second = Promise.withResolvers<string>()
  t.after(async () => {
    late.resolve('测试结束')
    second.resolve('测试结束')
    for (const finish of close.reverse()) await finish()
    store.close()
    temp.remove()
  })

  async function install(device: string) {
    const config = installation(join(home, device), 'remote', randomBytes(32).toString('base64'))
    config.modelPort = {
      fetch: async (_url, init) => {
        const prompt = String(init?.body)
        models.push({ device, prompt })
        const content = prompt.includes('复查数字') ? await second.promise : prompt.includes('汇总数据')
          ? device === 'original' ? await late.promise : '新端汇总 315'
          : '已核实的基数 315'
        return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
      },
    }
    let listener = await listenCloud(cloud, { port: 0 })
    close.push(() => listener.close())
    let network = createCloudClient(listener.url)
    const client = new SyncClient({
      deviceId: config.deviceId, masterKey: config.master,
      openStore: key => SqliteStore.forAccount(join(config.home, 'accounts'), key),
      call: async (action, input, token) => {
        calls.push({ device, action, clientId: input.clientId })
        if (device === 'original' && snapshotFault.drop && ['control.append', 'control.stage', 'control.commit'].includes(action)) {
          snapshotFault.count++
          throw new Error('CLOUD_UNAVAILABLE')
        }
        return network.call(action, input, token)
      },
    })
    close.push(async () => client.expire())
    const login = async (key: string) => {
      await client.login(credentials.username, credentials.password)
      await client.unlockHistory(key)
    }
    const disconnect = () => listener.close()
    const reconnect = async () => {
      listener = await listenCloud(cloud, { port: 0 })
      network = createCloudClient(listener.url)
    }
    return { client, login, config, network, disconnect, reconnect }
  }

  async function desktop(device: string, recoveryKey?: string) {
    const installation = await install(device)
    const { client, config } = installation
    if (recoveryKey) await installation.login(recoveryKey)
    else recoveryKey = (await client.register(credentials.username, credentials.password)).recoveryKey!
    const desk = new Desk(client, config)
    close.push(() => desk.close())
    await desk.start()
    const state = async () => {
      const data = initialState('remote')
      await desk.project(data)
      return data
    }
    const run = (action: string, input: Input = {}) => desk.action(action, { requestId: randomUUID(), ...input })
    const settings = (await state()).settings!
    await run('settings.save', { settings: { ...settings, model: {
      ...settings.model, provider: 'local', model: 'local-test', roles: ['chat'],
    } } })
    return { ...installation, run, state, recoveryKey, workspace: settings.workspace }
  }
  return { install, desktop, credentials, close, calls, models, late, second, now, snapshotFault, expireLease: () => { offset += 301_000 } }
}

async function until(state: () => Promise<AppState>, condition: (data: AppState) => boolean, reason: string) {
  const deadline = Date.now() + 15_000
  do {
    const data = await state()
    if (condition(data)) return data
    await delay(25)
  } while (Date.now() < deadline)
  assert.fail(reason)
}

function operation(projectId: string, status: OwnerStatus, action: 'send' | 'spend' | 'write', expiresAt: number) {
  return {
    projectId, action, expectedRevision: status.revision, fence: status.fence,
    confirmed: true, recoverable: true, expiresAt, actorDeviceId: status.deviceId!,
    approvalId: randomUUID(), decisionId: randomUUID(), operationId: randomUUID(),
    effectId: randomUUID(), attemptId: randomUUID(), objectId: 'report.md', purpose: 'submit',
    recipientId: 'local-reviewer', endpointId: 'simulation', inputVersion: 'v1',
    contentHash: digest('已核实的基数 315'), parametersHash: digest(action),
  }
}

async function reserve(client: SyncClient, plan: Input) {
  await client.call('control.approve', plan)
  const prepared = await client.call<Release>('control.prepare', plan)
  assert.equal(prepared.status, 'PREPARED')
  assert.equal(prepared.maySend, false)
}

test('P13 · 验收未同步时群通知不能替代验收，确认接管复用候选和摘录，迟到的生成与发送回执不能重派', async t => {
  const f = fixture(t)
  const old = await f.desktop('original')
  const { conversationId: privateConversationId } = await old.run('agent.create', { name: '小程', role: '撰稿' }) as Input
  const agentId = (await old.state()).agents[0].id
  const { conversationId } = await old.run('create', {
    title: '联合验收', kind: 'project', agentIds: [agentId],
  }) as { conversationId: string }
  const room = { conversationId }
  const projectId = conversationId
  const project = (state: AppState) => state.projects.find(p => p.conversationId === projectId)!
  const task = (state: AppState, id: string) => project(state).tasks.find(task => task.id === id)!
  const authority = (client: SyncClient) => client.call<OwnerStatus>('control.status', { projectId })
  const assignment = '请核实第一章的基数'
  await old.run('send', { ...room, agentId, text: assignment })
  const first = await until(old.state, s => project(s).tasks[0]?.status === 'submitted', '未收到原群消息的候选')
  const source = first.messages.find(m => m.mine && m.text === assignment)!
  const original = project(first).tasks[0]
  assert.equal(original.sourceMessageId, source.id)
  assert.equal(original.text, '已核实的基数 315')
  const scope = { ...room, taskId: original.id, actorId: agentId }
  const path = '原始依据.txt'
  writeFileSync(join(old.workspace, path), '未选行\n抽查数 315\n末行')
  const ref = await old.run('temporary.capture', {
    ...scope, path, from: 2, to: 2, confirmed: true,
  }) as CopyRef
  await old.run('project.plan', { ...room, steps: [
    { id: 'chapter', title: '撰写第三章', assigneeId: agentId, dependsOn: [original.id] },
    { id: 'summary', title: '汇总数据', assigneeId: agentId, dependsOn: [original.id] },
  ] })
  await old.run('project.pausePrivate', { ...room, taskId: 'chapter', privateConversationId, agentId })
  await old.run('open', room)
  const paused = task(await old.state(), 'chapter')
  assert.equal(paused.status, 'paused')
  const next = await f.desktop('next', old.recoveryKey)
  const remote = await f.install('remote')
  await remote.login(old.recoveryKey)
  await next.run('open', room)
  const approval = { ...room, taskId: original.id, version: original.version }
  f.snapshotFault.drop = true
  await old.run('project.accept', approval)
  assert.ok(f.snapshotFault.count > 0)
  assert.match(project(await old.state()).control!.label!, /待同步/)
  await until(old.state, s => task(s, 'summary').status === 'running' && f.models.length === 2, '旧端未进入生成')
  const active = await authority(old.client)
  const send = operation(projectId, active, 'send', f.now() + 600_000)
  const spend = operation(projectId, active, 'spend', f.now() + 600_000)
  await Promise.all([reserve(old.client, send), reserve(old.client, spend)])
  const simulations: string[] = []
  const release = async (client: SyncClient, plan: Input) => {
    const result = await client.call<Release>('control.release', plan)
    if (result.maySend) simulations.push(result.attemptId!)
    return result
  }
  assert.equal((await release(old.client, send)).maySend, true)
  await old.disconnect()
  const draft = { ...room, requestId: randomUUID(), agentId, text: '第四章待确认' }
  await old.run('send', draft)
  const offline = await old.state()
  assert.equal(offline.online, false)
  assert.equal(offline.outbox.find(m => m.id === draft.requestId)?.status, 'pending')

  await next.run('control.pause', room)
  const pending = await authority(next.client)
  assert.equal(pending.pendingPauseCount, 1)
  assert.equal(pending.paused, false)
  const pauseId = randomUUID()
  const both = await remote.client.call<OwnerStatus>('control.pause', {
    projectId, requestId: pauseId, expectedRevision: pending.revision,
  })
  assert.equal(both.pendingPauseCount, 2)
  const remaining = await remote.client.call<OwnerStatus>('control.withdrawPause', {
    projectId, requestId: randomUUID(), pauseId, expectedRevision: both.revision,
  })
  assert.equal(remaining.pendingPauseCount, 1)
  assert.equal(remaining.restricted, true)
  assert.equal((await release(next.client, spend)).status, 'ABORTED')
  assert.equal((await release(next.client, send)).maySend, false)
  f.expireLease()
  await next.run('open', room)
  const expired = await authority(next.client)
  assert.equal(expired.active, false)
  const preview = await next.run('control.preview', room) as TakeoverPreview
  assert.equal(preview.expectedFence, active.fence)
  assert.equal(preview.headHash, active.head?.hash)
  assert.equal(preview.pending, 1)
  assert.equal(preview.tasks.find(t => t.id === 'chapter')?.status, 'paused')
  assert.equal(preview.tasks.find(t => t.id === original.id)?.status, 'submitted')
  assert.equal(preview.tasks.find(t => t.id === 'summary')?.status, 'waiting')
  assert.deepEqual(project(await next.state()).tasks, [])
  const takeover = { ...room, requestId: randomUUID(), expectedFence: preview.expectedFence, headHash: preview.headHash }
  await assert.rejects(next.run('control.takeover', takeover), /确认接管/)
  assert.deepEqual(await authority(next.client), expired)
  await next.run('control.takeover', { ...takeover, confirmed: true })
  await next.run('control.takeover', { ...takeover, confirmed: true })
  const taken = await authority(next.client)
  assert.equal(taken.fence, active.fence + 1)
  assert.equal(taken.deviceId, next.config.deviceId)
  assert.equal(taken.recoveryPending, false)
  assert.equal(taken.paused, true)
  assert.equal(taken.pendingPauseCount, 0)
  await assert.rejects(next.run('project.accept', approval), /调度|授权/)
  assert.equal(f.models.length, 2)
  await next.run('control.resume', room)
  const recovered = await next.state()
  assert.match(project(recovered).control!.label!, /1 项外部操作待核对/)
  assert.equal(task(recovered, 'chapter').pauseId, paused.pauseId)
  assert.equal(task(recovered, original.id).sourceMessageId, source.id)
  assert.equal(task(recovered, original.id).text, original.text)
  const excerpt = await next.run('temporary.read', { ...scope, id: ref.id, version: ref.version }) as CopyResult
  assert.equal(excerpt.text, '抽查数 315')
  assert.equal(existsSync(join(next.workspace, path)), false)
  await next.run('project.accept', approval)
  const done = await until(next.state, s => task(s, 'summary').status === 'submitted', '新端没有复用候选完成汇总')
  assert.equal(task(done, 'summary').text, '新端汇总 315')
  assert.equal(task(done, 'chapter').status, 'paused')
  assert.match(f.models.at(-1)!.prompt, /已核实的基数 315/)
  await old.reconnect()
  f.late.resolve('旧端迟到 999')
  const back = await until(old.state, s => task(s, 'summary').status !== 'running', '旧端没有核实在途结果')
  assert.equal(task(back, 'summary').text, undefined)
  await old.run('open', room)
  const synced = await old.state()
  assert.equal(project(synced).control?.canRun, false)
  assert.equal(project(synced).control?.holderId, next.config.deviceId)
  assert.equal(synced.outbox.find(m => m.id === draft.requestId)?.status, 'pending')
  assert.equal((await release(old.client, spend)).maySend, false)
  assert.equal((await release(old.client, send)).maySend, false)
  const receipt = { ...send, result: 'completed', evidenceHash: digest('原模拟出口已完成') }
  await assert.rejects(old.client.call('control.receipt', { ...receipt, attemptId: randomUUID() }), /RECEIPT_CONFLICT/)
  assert.equal((await next.run('control.preview', room) as TakeoverPreview).pending, 1)
  const confirmed = await old.client.call<Release>('control.receipt', receipt)
  assert.equal(confirmed.receipt?.source, 'sender')
  assert.deepEqual(await old.client.call('control.receipt', receipt), confirmed)
  await next.run('open', room)
  const final = await next.state()
  assert.doesNotMatch(project(final).control!.label!, /待核对/)
  assert.equal(task(final, 'summary').text, '新端汇总 315')
  assert.equal(project(final).tasks.length, 3)
  assert.deepEqual(final.messages.filter(m => /本次运行未完成/.test(m.text)).map(m => m.text), [])
  assert.equal(final.messages.filter(m => m.text === assignment).length, 1)
  assert.ok(!final.messages.some(m => m.text.includes('旧端迟到') || m.text === draft.text))
  assert.ok(!f.calls.some(c => c.action === 'chat.send' && c.clientId === draft.requestId))
  assert.deepEqual(f.calls.filter(c => c.action === 'control.confirmRecovery').map(c => c.device), ['next'])
  assert.deepEqual(f.models.map(m => m.device), ['original', 'original', 'next'])
  assert.deepEqual(simulations, [send.attemptId])
})

test('P13 · 另一项生成仍在运行，接管保留验收与原交付回执，旧机接回不重复提交', async t => {
  const f = fixture(t)
  const old = await f.desktop('original')
  await old.run('agent.create', { name: '小程', role: '制表' })
  const assigneeId = (await old.state()).agents[0].id
  const room = await old.run('create', {
    title: '周报', kind: 'project', agentIds: [assigneeId],
  }) as { conversationId: string }
  const tasks = (s: AppState) => s.projects.find(p => p.conversationId === room.conversationId)!.tasks
  const current = (s: AppState, id: string) => tasks(s).find(t => t.id === id)!
  await old.run('project.plan', { ...room, steps: [
    { id: 'slow', title: '上周汇总数据', assigneeId },
    { id: 'other', title: '上周复查数字', assigneeId },
    { id: 'accepted', title: '本周基数', assigneeId },
    { id: 'done', title: '本周核实', assigneeId },
  ] })
  await until(old.state, s => tasks(s).filter(t => t.status === 'submitted').length === 2, '未收到两份候选')
  const accepted = { ...room, requestId: randomUUID(), taskId: 'accepted', version: 'v1' }
  const done = { ...room, requestId: randomUUID(), taskId: 'done', version: 'v1' }
  const write = { ...done, requestId: randomUUID(), filename: '本周.md', backup: false }
  const acceptance = await old.run('project.accept', accepted)
  await old.run('project.accept', done)
  const receipt = await old.run('project.deliver', write)
  const authority = () => old.client.call<OwnerStatus>('control.status', { projectId: room.conversationId })
  const head = (await authority()).head!
  await old.run('open', room)
  await old.run('open', room)
  assert.equal((await authority()).head?.hash, head.hash, '同一在途任务的重复刷新不应生成新暂停号')
  assert.equal(current(await old.state(), 'slow').status, 'running')
  assert.equal(readFileSync(join(old.workspace, write.filename), 'utf8'), '已核实的基数 315')
  await old.disconnect()
  f.expireLease()
  const next = await f.desktop('next', old.recoveryKey)
  const preview = await next.run('control.preview', room) as TakeoverPreview
  assert.equal(preview.headHash, head.hash)
  assert.deepEqual(preview.tasks.map(t => [t.id, t.status]), [['slow', 'paused'], ['other', 'paused'], ['accepted', 'accepted']])
  await next.run('control.takeover', { ...room, expectedFence: preview.expectedFence, headHash: head.hash, confirmed: true })
  const recovered = await next.state()
  assert.deepEqual(tasks(recovered).map(t => t.status), ['paused', 'paused', 'accepted', 'delivered'])
  assert.equal(current(recovered, 'done').text, '已核实的基数 315')
  assert.equal(current(recovered, 'slow').text, undefined)
  assert.deepEqual(await next.run('project.accept', accepted), acceptance)
  assert.deepEqual(await next.run('project.deliver', write), receipt)
  await assert.rejects(next.run('project.deliver', { ...write, requestId: randomUUID() }), /调度|授权/)
  assert.equal(existsSync(join(next.workspace, write.filename)), false)
  f.second.resolve('旧端另一项迟到 111')
  const earlier = await until(old.state, s => current(s, 'other').status !== 'running', '旧端第二项未停止')
  assert.equal(current(earlier, 'other').pauseId, current(recovered, 'other').pauseId)
  f.late.resolve('旧端迟到 999')
  const stopped = await until(old.state, s => current(s, 'slow').status !== 'running', '旧端未停止')
  assert.equal(current(stopped, 'slow').pauseId, current(recovered, 'slow').pauseId)
  await old.reconnect()
  await old.run('open', room)
  await next.run('project.plan', { ...room, steps: [{ id: 'extra', title: '另一期独立任务', assigneeId }] })
  await until(next.state, s => current(s, 'extra')?.status === 'submitted', '独立工作未继续')
  await next.run('open', room)
  const back = await old.run('control.preview', room) as TakeoverPreview
  await old.run('control.takeover', { ...room, expectedFence: back.expectedFence, headHash: back.headHash, confirmed: true })
  await next.run('open', room)
  await old.run('open', room)
  const restored = await old.state()
  assert.equal(restored.projects[0].control?.canRun, true, restored.projects[0].control?.label)
  assert.equal(current(restored, 'extra').status, 'submitted')
  assert.deepEqual(await old.run('project.deliver', write), receipt)
  await assert.rejects(old.run('project.deliver', { ...write, requestId: randomUUID(), filename: '重复.md' }), /已交付/)
  assert.equal(existsSync(join(old.workspace, '重复.md')), false)
  assert.equal(readFileSync(join(old.workspace, write.filename), 'utf8'), '已核实的基数 315')
  assert.deepEqual(f.models.map(m => m.device), ['original', 'original', 'original', 'original', 'next'])
})
