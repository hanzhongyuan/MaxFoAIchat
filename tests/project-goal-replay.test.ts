import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, MemoryView, TaskView } from '../src/shared/api.ts'

interface Request {
  url: string
  signal: AbortSignal
  model: string
  reasoning_effort?: string
  messages: { role: string, content: string }[]
}

// Exercise Session, its local account store and the encrypted cloud protocol. Only the model transport is scripted.
async function fixture(t: TestContext, respond: (index: number, request: Request) => Promise<string>,
  addPeer = false) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-goal-'))
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const attachments = { available: true, inspected: [] as string[] }
  const network: Cloud = { ...cloud, call: async (action, input, token) => {
    if (action === 'files.inspect' && typeof input.messageId === 'string') {
      attachments.inspected.push(input.messageId)
      if (!attachments.available) throw new Error('FILES_FORBIDDEN')
    }
    return cloud.call(action, input, token)
  } }
  const calls: Request[] = []
  config.modelPort = { fetch: async (url, init) => {
    const request: Request = { ...JSON.parse(String(init?.body)), url: String(url), signal: init!.signal! }
    calls.push(request)
    const content = await respond(calls.length, request)
    return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  } }
  let session = new Session(config, network)
  t.after(async () => {
    await session.close()
    db.close()
    dir.remove()
  })
  const call = (action: string, input: Input = {}) => session.call(action, { requestId: randomUUID(), ...input })
  const user = { username: '项目复核', password: randomUUID() }
  const settings = (await call('register', user)).data.settings!
  await call('settings.save', { settings: { ...settings,
    model: { ...settings.model, provider: 'local', roles: ['chat'], model: 'writer', effort: 'medium' } } })
  const assigneeId = (await call('agent.create', { name: '小林', role: '编写报告' })).data.agents[0].id
  const peer = addPeer && (await call('agent.create', { name: '小沈', role: '复核报告' })).data.agents
    .find(agent => agent.name === '小沈')!.id
  const conversationId = (await call('create', {
    title: '年度成本报告', kind: 'project', agentIds: peer ? [assigneeId, peer] : [assigneeId],
  })).data.activeId!
  const work = (action: string, input: Input) => call('project.' + action, { conversationId, ...input })
  const task = (data: AppState, id: string) => data.projects.find(p => p.conversationId === conversationId)!
    .tasks.find(task => task.id === id)!
  async function until(id: string, status: TaskView['status'], count: number) {
    const deadline = performance.now() + 10_000
    do {
      const current = task((await call('state')).data, id)
      assert.ok(calls.length <= count, '请求了未授权的模型调用 ' + calls.length + '，应为 ' + count)
      if (current.status === status && calls.length === count) return current
      if (current.status === 'failed') assert.fail(current.reason)
      await delay(25)
    } while (performance.now() < deadline)
    assert.fail('任务未进入预期状态 ' + id + ' ' + status + '，模型调用 ' + calls.length + ' 次')
  }
  async function restart() {
    await session.close()
    session = new Session(config, network)
    return (await call('login', user)).data
  }
  return { call, work, task, until, restart, assigneeId, peer, conversationId, calls, workspace: settings.workspace, attachments }
}

function confirm(task: TaskView, kind: 'approval' | 'material' | 'manual') {
  const wait = task.waits!.find(w => w.kind === kind)!
  return { taskId: task.id, pauseId: task.pauseId, kind, revision: wait.revision }
}

test('P03 / P06 / P21 · 两次校正前置稿后按暂停任务明确指定的模型重做汇总，逐级验收后交付', async t => {
  const first = '第三章原稿：预算 526 万元。'
  const corrected = '第三章复核：预算 537 万元。'
  const latest = '第三章审定：预算 548 万元。'
  const summary = '成本汇总：预算 548 万元。'
  const final = '# 执行摘要\n核准预算 548 万元。'
  const { call, work, task, until, restart, assigneeId, conversationId, calls, workspace } = await fixture(t,
    async (index, { signal }) => {
      if (index === 2) {
        await once(signal, 'abort')
        return '迟到的旧汇总'
      }
      return index === 1 ? first : index === 3 ? summary : final
    })
  await work('plan', { steps: [
    { id: 'source', title: '撰写第三章', assigneeId },
    { id: 'summary', title: '汇总第三章的成本', assigneeId, dependsOn: ['source'] },
    { id: 'final', title: '编写执行摘要', assigneeId, dependsOn: ['summary'] },
  ] })
  const original = await until('source', 'submitted', 1)
  await work('accept', { taskId: original.id, version: original.version })
  await until('summary', 'running', 2)
  const paused = task((await work('pause', {
    taskId: 'summary', waits: ['approval', 'material'],
  })).data, 'summary')
  assert.ok(calls[1].signal.aborted)
  assert.equal(paused.text, undefined)
  await work('satisfy', confirm(paused, 'approval'))
  await call('memory.save', { scopeId: conversationId, text: '年度成本报告按审定预算汇总。' })
  let source = original
  let held = paused
  for (const text of [corrected, latest]) {
    const revision = await work('revise', { taskId: source.id, version: source.version, text })
    source = task(revision.data, (revision.result as { taskId: string }).taskId)
    await work('accept', { taskId: source.id, version: source.version })
    await assert.rejects(work('satisfy', confirm(held, 'approval')), /版本/)
    held = task(revision.data, 'summary')
    assert.ok(held.waits!.every(w => !w.satisfied))
    await work('satisfy', confirm(held, 'material'))
    await work('satisfy', confirm(held, 'approval'))
  }
  const selection = { model: 'auditor', effort: 'high' }
  await call('task.model', { conversationId, taskId: held.id, ...selection, confirmed: true })
  const restored = task(await restart(), held.id)
  assert.deepEqual(restored.modelOverride, selection)
  assert.deepEqual(restored.waits!.filter(w => !w.satisfied).map(w => w.kind), ['manual'])
  assert.equal(calls.length, 2)
  const release = { ...confirm(restored, 'manual'), requestId: randomUUID() }
  const resumed = await work('satisfy', release)
  assert.deepEqual((await work('satisfy', release)).result, resumed.result)
  const merged = await until((resumed.result as { taskId: string }).taskId, 'submitted', 3)
  assert.deepEqual(merged.dependsOn, [source.id])
  assert.equal(merged.text, summary)
  assert.match(JSON.stringify(calls[2].messages), /第三章审定：预算 548 万元/)
  assert.doesNotMatch(JSON.stringify(calls[2].messages), /526 万元|537 万元|迟到的旧汇总/)
  await work('accept', { taskId: merged.id, version: merged.version })
  const retried = await work('retry', { taskId: 'final' })
  const result = await until((retried.result as { taskId: string }).taskId, 'submitted', 4)
  assert.deepEqual(result.dependsOn, [merged.id])
  assert.equal(calls[3].model, 'writer')
  assert.ok(JSON.stringify(calls[3].messages).includes(summary))
  const target = { taskId: result.id, version: result.version }
  const delivery = { ...target, filename: '正式报告.md', requestId: randomUUID() }
  await assert.rejects(work('deliver', delivery))
  assert.deepEqual(readdirSync(workspace), [])
  await work('accept', target)
  const saved = await work('deliver', delivery)
  assert.equal(task(await restart(), result.id).status, 'delivered')
  assert.deepEqual((await work('deliver', delivery)).result, saved.result)
  assert.deepEqual(readdirSync(workspace), [delivery.filename])
  assert.equal(readFileSync(join(workspace, delivery.filename), 'utf8'), final)
  assert.equal(calls.length, 4)
  assert.deepEqual([calls[2].model, calls[2].reasoning_effort], ['auditor', 'high'])
  assert.deepEqual(merged.modelOverride, selection)
})

test('P06 / P13 · 项目暂停中断在途模型，恢复调度后重试改版任务仍要核对先前批准的服务', async t => {
  const { call, work, task, until, restart, assigneeId, conversationId, calls } = await fixture(t,
    async (index, { signal }) => {
      if (index !== 2) return index === 1 ? '本期只列已审核支出。' : '结论已按二次复核意见重写。'
      await once(signal, 'abort')
      return '被中止的旧结论'
    })
  await work('plan', { steps: [
    { id: 'evidence', title: '整理凭据', assigneeId },
    { id: 'review', title: '按凭据撰写结论', assigneeId, dependsOn: ['evidence'] },
  ] })
  await until('evidence', 'submitted', 1)
  const binding = { model: 'audit-only', effort: 'low' }
  await call('task.model', { conversationId, taskId: 'review', confirmed: true, ...binding })
  await work('accept', { taskId: 'evidence', version: 'v1' })
  await until('review', 'running', 2)
  const paused = (await call('control.pause', { conversationId })).data
  assert.ok(calls[1].signal.aborted)
  assert.equal(calls[1].model, binding.model)
  assert.equal(task(paused, 'review').status, 'paused')
  assert.equal(task(paused, 'review').text, undefined)
  const restored = await restart()
  const hold = task(restored, 'review')
  assert.ok(restored.projects[0].control?.paused)
  await assert.rejects(work('resume', { taskId: hold.id, pauseId: hold.pauseId }))
  const enabled = (await call('control.resume', { conversationId })).data
  assert.equal(task(enabled, hold.id).pauseId, hold.pauseId)
  assert.equal(calls.length, 2)
  const text = '二次复核后，仅纳入已付款的支出。'
  const corrected = await work('revise', { taskId: 'evidence', version: 'v1', text })
  const next = task(corrected.data, (corrected.result as { taskId: string }).taskId)
  await work('accept', { taskId: next.id, version: next.version })
  const settings = enabled.settings!
  await call('settings.save', { settings: { ...settings,
    model: { ...settings.model, endpoint: 'http://127.0.0.1:11499/v1' } } })
  const action = await work('resume', { taskId: hold.id, pauseId: hold.pauseId })
  const key = (action.result as { taskId: string }).taskId
  const refused = await until(key, 'failed', 2)
  assert.deepEqual(refused.modelOverride, binding)
  assert.equal(refused.text, undefined)
  assert.equal(calls.length, 2)
  await call('task.model', { conversationId, taskId: key, confirmed: true, ...binding })
  await work('retry', { taskId: key, pauseId: refused.pauseId })
  const completed = await until(key, 'submitted', 3)
  assert.equal(completed.text, '结论已按二次复核意见重写。')
  assert.equal(calls.length, 3)
  assert.equal(calls[2].model, binding.model)
  assert.equal(calls[2].url, 'http://127.0.0.1:11499/v1/chat/completions')
  assert.ok(JSON.stringify(calls[2].messages).includes(text))
  assert.doesNotMatch(JSON.stringify(calls[2].messages), /只列已审核支出|被中止的旧结论/)
})

test('P02 / P10 · 已验收的点名工作因争议返工，重启后仍按原签名消息核对同名附件', async t => {
  const source = '地区,核定金额\n华南区,72145'
  const stale = '华南区金额为 72154 元。'
  const expected = '华南区金额为 72145 元。'
  const { call, work, task, until, restart, assigneeId, conversationId, calls, workspace, attachments } =
    await fixture(t, async (index, request) => {
      if (index === 1) return stale
      const input = request.messages.find(m => m.role === 'user' && m.content.includes('地区,核定金额'))
      const amount = input?.content.match(/华南区,(\d+)/)?.[1]
      return amount ? '华南区金额为 ' + amount + ' 元。' : '没有可核对的底表。'
    })
  const attachment = (text: string) => ({ name: '核对表.csv', base64: Buffer.from(text).toString('base64') })
  const sent = await call('send', { conversationId, agentId: assigneeId, text: '根据本条附件填写华南区金额',
    attachment: attachment(source) })
  const original = await until(sent.data.projects[0].tasks[0].id, 'submitted', 1)
  assert.ok(original.sourceMessageId)
  assert.ok(calls[0].messages.some(m => m.role === 'user' && m.content.includes(source)))
  const originalRef = { taskId: original.id, version: original.version }
  const selection = { model: 'finance-reviewer', effort: 'high' }
  await call('task.model', { conversationId, taskId: original.id, confirmed: true, ...selection })
  await work('accept', originalRef)
  const formatted = '# 华南区核定结果\n' + stale
  const revision = await work('revise', { ...originalRef, text: formatted })
  const target = revision.result as { taskId: string, version: string }
  assert.notEqual(target.taskId, original.id)
  await work('accept', target)
  await call('send', { conversationId, text: '其他项目留档', attachment: attachment('地区,核定金额\n华南区,88431') })
  const disputed = await work('openDispute', { ...target, issue: '候选稿金额与底表不符' })
  const { taskId, disputeId } = disputed.result as { taskId: string, disputeId: string }
  assert.notEqual(taskId, target.taskId)
  await assert.rejects(work('deliver', { ...target, filename: '旧版.md' }))
  assert.equal(task(await restart(), taskId).text, formatted)
  // Only the original file's current authorization can unlock a re-read, even with local encrypted chunks.
  attachments.inspected.length = 0
  attachments.available = false
  const decision = '请对照原指派附件重新填写华南区金额。'
  await work('resolveDispute', { taskId, disputeId, decision, needsRevision: true })
  const blocked = await until(taskId, 'failed', 1)
  assert.match(blocked.reason!, /附件/)
  assert.equal(blocked.text, undefined)
  assert.deepEqual(attachments.inspected, [original.sourceMessageId])
  attachments.available = true
  await work('retry', { taskId, pauseId: blocked.pauseId })
  const corrected = await until(taskId, 'submitted', 2)
  assert.deepEqual(attachments.inspected, Array(3).fill(original.sourceMessageId))
  const messages = calls[1].messages
  assert.deepEqual(corrected.modelOverride, selection)
  assert.deepEqual([calls[1].model, calls[1].reasoning_effort], [selection.model, selection.effort])
  assert.ok(messages.some(m => m.content.includes(decision) && m.content.includes(stale)))
  assert.doesNotMatch(JSON.stringify(messages), /88431/)
  assert.deepEqual(messages.filter(m => m.content.includes(source)).map(m => m.role), ['user'])
  assert.equal(corrected.text, expected)
  assert.equal(corrected.version, 'v3')
  await assert.rejects(work('accept', { taskId, version: target.version }), /候选版本/)
  const delivery = { taskId, version: corrected.version, filename: '核定结果.md' }
  await assert.rejects(work('deliver', delivery))
  assert.deepEqual(readdirSync(workspace), [])
  await work('accept', { taskId, version: corrected.version })
  await work('deliver', delivery)
  assert.equal(readFileSync(join(workspace, delivery.filename), 'utf8'), expected)
  assert.equal(calls.length, 2)
})

test('P03 / P21 · 已批准的在途请求暂停后，直接采用的项目预算变更须复核材料和批准', async t => {
  const before = '年度成本报告第三章预算为 275 万元。'
  const after = '年度成本报告第三章预算改为 450 万元。'
  const { call, work, task, until, restart, assigneeId, conversationId, calls } =
    await fixture(t, async (index, { signal }) => {
      if (index !== 1) return after
      await once(signal, 'abort')
      return before
    })
  const source = (await call('memory.save', { scopeId: conversationId, text: before })).result as MemoryView
  const taskId = 'budget'
  await work('plan', { steps: [{ id: taskId, title: '按项目记忆核对年度成本报告第三章预算', assigneeId }] })
  await until(taskId, 'running', 1)
  assert.ok(calls[0].messages.some(m => m.content.includes(before)))
  const paused = task((await work('pause', { taskId, waits: ['material', 'approval'] })).data, taskId)
  await work('satisfy', confirm(paused, 'approval'))
  await work('satisfy', confirm(paused, 'material'))
  const resumed = await restart()
  const old = task(resumed, taskId)
  assert.deepEqual(old.waits!.filter(w => !w.satisfied).map(w => w.kind), ['manual'])
  const personal = await call('memory.save', { scopeId: resumed.session!.accountId, text: '个人预算另计。' })
  assert.deepEqual(task(personal.data, taskId).waits, old.waits)
  const updated = task((await call('memory.save', { ...source, text: after })).data, taskId)
  await assert.rejects(work('satisfy', confirm(old, 'manual')), /版本|变化/)
  assert.equal(calls.length, 1)
  assert.ok(updated.waits!.every(w => !w.satisfied))
  await work('satisfy', confirm(updated, 'manual'))
  await work('satisfy', confirm(updated, 'material'))
  await work('satisfy', confirm(updated, 'approval'))
  const result = await until(taskId, 'submitted', 2)
  assert.equal(result.text, after)
  assert.ok(calls[1].messages.some(m => m.content.includes(after)))
  assert.ok(!calls[1].messages.some(m => m.content.includes(before)))
})

test('P03 / P10 / P12 · 争议返工暂停会撤销旧催问资格，改派不能跳过最初指派的原件授权', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { call, work, task, until, assigneeId, conversationId, calls, peer } =
    await fixture(t, async (index, { signal }) => {
      if (index === 1) return '据底表抄录，本期金额 73142 元。'
      if (index === 2 || index === 3) {
        await once(signal, 'abort')
        return '原执行者迟交稿'
      }
      return '未经原件授权的返工稿'
    }, true)
  const sent = await call('send', { conversationId, agentId: assigneeId, text: '按本条原件填写本期金额',
    attachment: { name: '本期.csv', base64: Buffer.from('本期,73142').toString('base64') } })
  const original = await until(sent.data.projects[0].tasks[0].id, 'submitted', 1)
  const target = { taskId: original.id, version: original.version }
  await work('accept', target)
  const copy = await work('openDispute', { ...target, issue: '口径需再确认' })
  const { taskId, disputeId } = copy.result as { taskId: string, disputeId: string }
  await work('resolveDispute', { taskId, disputeId, decision: '重读本条原件', needsRevision: true })
  await until(taskId, 'running', 2)
  async function offer() {
    const deadline = performance.now() + 8_000
    do {
      const view = task((await call('state')).data, taskId)
      if (view.reassignment) {
        const { attempt, nudgedAt, candidates } = view.reassignment
        assert.deepEqual(candidates, [peer])
        return { taskId, expectedAssigneeId: assigneeId, assigneeId: peer, attempt, nudgedAt,
          reason: '原执行者无法继续', confirmed: true }
      }
      await delay(40)
    } while (performance.now() < deadline)
    assert.fail('未收到返工任务的催问')
  }
  now += 180_001
  const old = await offer()
  const paused = task((await work('pause', { taskId, waits: ['approval'] })).data, taskId)
  await assert.rejects(work('reassign', old), /重新确认/)
  await work('satisfy', confirm(paused, 'approval'))
  await work('satisfy', confirm(paused, 'manual'))
  await until(taskId, 'running', 3)
  await assert.rejects(work('reassign', old), /重新确认/)
  now += 60_000
  await call('state')
  now += 120_001
  const ready = await offer()
  assert.notEqual(ready.attempt, old.attempt)
  await work('reassign', ready)
  const blocked = await until(taskId, 'failed', 3)
  assert.ok(calls[1].signal.aborted && calls[2].signal.aborted)
  assert.equal(blocked.assigneeId, peer)
  assert.equal(blocked.text, undefined)
  assert.match(blocked.reason!, /附件|原件/)
  assert.equal(calls.length, 3)
})
