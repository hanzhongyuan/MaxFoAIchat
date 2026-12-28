import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectScope, reactive, shallowRef } from 'vue'
import { asCopy, asOptions, asReview, asSelection, eligibleReplies, filePathError, fileScope, restorePreview } from './index.ts'
import { useFilePanel } from './useFilePanel.ts'

const chat = { kind: 'project', id: 'room', revision: 1, ownerId: 'owner', memberIds: ['owner', 'writer'],
  members: [{ accountId: 'owner' }, { accountId: 'writer' }] }
const state = { activeId: 'room', online: true, mode: 'embedded', projects: [],
  session: { accountId: 'owner', deviceId: 'desktop' },
  devices: [{ id: 'desktop', current: true, trusted: true, revoked: false }] }
const options = { canSelect: true, grants: [], applications: [], pending: [], submissions: [] }
const file = { selectionId: 'one', fileCode: 'code', path: '周报/进展.md', version: 'base', text: '原稿' }
const target = { id: 'review', version: 'v2' }
const pending = { ...target, path: file.path }
const preview = { ...pending, operationId: 'op', attemptId: 'attempt', baseVersion: 'v1', token: 'one-use-confirmation' }
const closed = { ...state, projects: [{ conversationId: 'room', status: 'closed' }] }

function panel(t, handler) {
  const props = reactive({ chat: { ...chat } })
  const calls = []
  const latest = shallowRef(state)
  const lifetime = effectScope()
  t.after(() => lifetime.stop())
  const view = lifetime.run(() => useFilePanel(props, { me: 'owner', state: latest,
    command: async (action, input) => {
      calls.push({ action, input })
      return handler(action)
    }
  }))
  return { props, view, latest, calls }
}

test('主项目群的在线、已解锁真人可从内嵌安装或连接同一协作服务的独立受信安装进入', () => {
  assert.ok(fileScope(state, 'owner', chat))
  for (const [accountId, deviceId] of [['owner', 'desktop'], ['owner', 'other'], ['writer', 'mobile']]) {
    assert.ok(fileScope({ ...state, mode: 'remote', session: { accountId, deviceId },
      devices: [{ id: deviceId, current: true, trusted: true, revoked: false }] }, accountId, chat))
  }
  for (const changes of [{ online: false }, { activeId: 'elsewhere' },
    { devices: undefined }, { devices: null }, { devices: {} }, { devices: [] },
    { session: { ...state.session, locked: true } }, { devices: [{ ...state.devices[0], revoked: true }] }]) {
    assert.equal(fileScope({ ...state, ...changes }, 'owner', chat), undefined)
  }
  assert.ok(fileScope(closed, 'owner', chat))
  assert.equal(fileScope({ ...closed, session: { ...state.session, accountId: 'writer' } }, 'writer', chat), undefined)
  for (const changes of [{ kind: 'task' }, { asAgentId: 'agent' }, { memberIds: ['writer'] },
    { members: [{ accountId: 'owner', asAgentId: 'agent' }] }]) {
    assert.equal(fileScope(state, 'owner', { ...chat, ...changes }), undefined)
  }
  assert.throws(() => asOptions(options, false, 'writer', 'mobile'))
  assert.throws(() => asOptions({ ...options, canSelect: false, grants: [{ grantId: 'g', fileCode: 'code', role: 'read',
    mine: true, accountId: 'writer', deviceId: 'other', expiresAt: Date.now() + 5000 }] }, false, 'writer', 'mobile'))
})

test('只允许本人已发送、引用群主普通消息的同群文字回复', () => {
  const prompt = { conversationId: 'room', id: 'prompt', seq: 1, text: '请提交', senderId: 'owner', status: 'sent' }
  const reply = { ...prompt, id: 'reply', seq: 2, replyTo: 'prompt', senderId: 'writer', mine: true }
  const invalid = [{ forwarded: true }, { agentId: 'bot' }, { attachment: {} }, { assigneeId: 'bot' },
    { status: 'pending' }, { text: ' ' }, { conversationId: 'elsewhere' }, { seq: 0 }]
  for (const changes of invalid) {
    assert.deepEqual(eligibleReplies([{ ...prompt, ...changes }, reply], chat, 'writer'), [])
  }
  const others = [...invalid, { mine: false }, { senderId: 'someone' }, { replyTo: 'another' }]
  assert.deepEqual(eligibleReplies([prompt, reply, ...others.map(x => ({ ...reply, ...x }))], chat, 'writer'), [reply])
})

test('核对相对路径、原稿、候选及验收依据，拒绝错版只读结果', () => {
  for (const path of ['../a.md', '/a.md', 'C:\\a.txt', 'test.xlsx', 'a.md/../b.md']) assert.ok(filePathError(path))
  assert.equal(filePathError(file.path), '')
  assert.equal(asSelection(file, file.path), file)
  assert.throws(() => asSelection(file, '其他.md'))
  const entry = { accountId: 'writer', taskId: 'task', replyId: 'reply', fileCode: file.fileCode }
  const review = { ...entry, id: 'id', path: file.path, deviceId: 'device', baseVersion: 'base',
    baseText: file.text, version: 'candidate', text: '候选' }
  const approved = { ...review, evidence: '已逐行核实' }
  assert.equal(asReview(review, file, entry), review)
  assert.equal(asReview(approved, file, entry, review, approved.evidence), approved)
  assert.throws(() => asReview(review, file, { ...entry, fileCode: 'different' }))
  for (const changed of ['deviceId', 'baseVersion', 'baseText', 'replyId', 'taskId', 'text', 'id', 'version', 'evidence']) {
    assert.throws(() => asReview({ ...approved, [changed]: 'changed' }, file, entry, review, approved.evidence))
  }
  assert.throws(() => asCopy({ version: 'older', text: '旧版' }, 'base'))
})

test('同一投影刷新不丢选件，群版本变化清空详情，迟到的候选不得恢复', async t => {
  const delayed = Promise.withResolvers()
  const { view, props, latest, calls } = panel(t, action => action === 'fileText.options' ? options
    : action === 'fileText.select' ? file : delayed.promise)
  assert.deepEqual(calls, [])
  await view.refresh()
  view.path.value = '周报\\进展.md'
  await view.select()
  latest.value = structuredClone(state)
  assert.equal(view.file.value, file)
  assert.equal(calls[1].input.path, file.path)
  let restored = false
  const pending = view.run('preview', { replyId: 'reply' }, () => { restored = true })
  props.chat.revision++
  assert.equal(view.visible.value, false)
  assert.equal(view.file.value, undefined)
  assert.equal(view.path.value, '')
  assert.equal(view.options.value, undefined)
  await view.refresh()
  delayed.resolve({})
  await pending
  assert.equal(restored, false)
  assert.equal(view.options.value, options)
  latest.value = { ...state, online: false }
  assert.equal(view.options.value, undefined)
})

test('授权到期即清空内容，延迟应答不会重新显示，也不后台刷新', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const delayed = Promise.withResolvers()
  const grants = [{ grantId: 'g', role: 'submit', accountId: 'writer', deviceId: 'other',
    expiresAt: 1500, mine: false, fileCode: file.fileCode }]
  const { view, calls } = panel(t, action => action === 'fileText.options' ? { ...options, grants }
    : action === 'fileText.select' ? file : delayed.promise)
  await view.refresh()
  view.path.value = file.path
  await view.select()
  assert.equal(view.file.value, file)
  let restored = false
  const pending = view.run('preview', { replyId: 'reply' }, () => { restored = true })
  t.mock.timers.tick(501)
  assert.match(view.error.value, /到期/)
  assert.equal(view.file.value, undefined)
  assert.equal(view.options.value, undefined)
  delayed.resolve({})
  await pending
  assert.equal(restored, false)
  assert.equal(calls.length, 3)
})

test('写入应答丢失、重复点击及手动刷新都不会重发，只核对原操作', async t => {
  const delayed = Promise.withResolvers()
  let first = true
  const { view, calls } = panel(t, action => action === 'fileText.options' ? (first ? options : { ...options, pending: [pending] })
    : action === 'fileText.commit' ? delayed.promise : { status: 'delivered', deliveryId: 'receipt' })
  await view.refresh()
  const write = () => view.run('commit', { ...target, confirmed: true })
  const inFlight = write()
  await write()
  delayed.reject(new Error('应答丢失'))
  await inFlight
  first = false
  assert.match(view.error.value, /核对原操作/)
  await write()
  await view.refresh()
  await view.run('reconcile', target)
  assert.match(view.status.value, /receipt/)
  assert.deepEqual(calls.map(c => c.action), ['fileText.options', 'fileText.commit', 'fileText.options', 'fileText.reconcile'])
  assert.equal(new Set(calls.map(c => c.input.requestId)).size, calls.length)
  assert.deepEqual(Object.keys(calls.at(-1).input).sort(), ['conversationId', 'id', 'requestId', 'version'])
})

test('结项后群主仅可核对本机未决记录，预览并确认原件后仅恢复一次', async t => {
  const { view, calls, latest } = panel(t, action => action === 'fileText.options' ? { ...options, pending: [pending] }
    : action === 'fileText.reconcile' ? { status: 'pending', restore: { ...preview, extra: 'ignored' } } : { status: 'restored' })
  latest.value = closed
  await view.refresh()
  assert.ok(view.closed.value)
  assert.equal(view.options.value.canSelect, false)
  for (const action of ['request', 'select', 'grant', 'delegate', 'submit', 'preview', 'accept', 'commit', 'share', 'read', 'restore']) {
    await view.run(action, { ...preview, confirmed: true })
  }
  await view.run('reconcile', { ...target, id: 'other' })
  assert.equal(calls.length, 1)
  await view.run('reconcile', target)
  assert.deepEqual(view.restore.value, preview)
  await view.run('restore', { confirmed: true })
  assert.equal(calls.length, 2)
  view.confirmed.value = true
  await view.refresh()
  assert.equal(view.restore.value, undefined)
  assert.equal(view.confirmed.value, false)
  await view.run('reconcile', target)
  view.confirmed.value = true
  await Promise.all([view.run('restore', {}), view.run('restore', {})])
  assert.match(view.status.value, /原件已恢复.+候选未交付/)
  assert.equal(view.restore.value, undefined)
  assert.deepEqual(calls.map(c => c.action), ['fileText.options','fileText.reconcile','fileText.options','fileText.reconcile','fileText.restore'])
  const { requestId, ...payload } = calls.at(-1).input
  assert.ok(requestId)
  assert.deepEqual(payload, { ...preview, conversationId: chat.id, confirmed: true })
})

test('拒绝不匹配的原件预览，结项信息先于本机到达时不再提供写入', async t => {
  for (const changes of [{ path: '其他.md' }, { id: 'other' }, { version: 'v3' }, { baseVersion: 'v2' },
    { operationId: '' }, { attemptId: '' }, { token: '' }]) {
    assert.throws(() => restorePreview({ status: 'pending', restore: { ...preview, ...changes } }, pending))
  }
  assert.throws(() => restorePreview({ status: 'delivered', restore: preview }, pending))
  const { view, latest, calls } = panel(t, action => action === 'fileText.options'
    ? { ...options, closed: true, pending: [pending] } : { status: 'pending', restore: preview })
  await view.refresh()
  assert.ok(view.closed.value)
  await view.run('commit', target)
  await view.run('reconcile', target)
  view.confirmed.value = true
  latest.value = { ...state, settings: { workspace: '另一工作区' } }
  assert.equal(view.confirmed.value, false)
  assert.equal(view.restore.value, undefined)
  await view.run('restore', {})
  assert.equal(calls.length, 2)
})

test('恢复失败或应答丢失须重新核对，不重放原确认', async t => {
  const { view, calls } = panel(t, action => {
    if (action === 'fileText.options') return { ...options, pending: [pending] }
    if (action === 'fileText.reconcile') return { status: 'pending', restore: preview }
    throw new Error('原路径已有文件')
  })
  await view.refresh()
  await view.run('reconcile', target)
  view.confirmed.value = true
  await view.run('restore', {})
  assert.match(view.error.value, /原路径已有文件.+核对原操作/)
  assert.equal(view.restore.value, undefined)
  assert.equal(view.confirmed.value, false)
  await view.refresh()
  await view.run('restore', {})
  assert.equal(calls.filter(c => c.action === 'fileText.restore').length, 1)
})

test('恢复确认到期即清除预览和勾选状态，不触发自动恢复', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const { view, calls } = panel(t, action => action === 'fileText.options'
    ? { ...options, pending: [pending] } : { status: 'pending', restore: preview })
  await view.refresh()
  await view.run('reconcile', target)
  view.confirmed.value = true
  t.mock.timers.tick(300001)
  assert.match(view.error.value, /恢复确认已失效/)
  assert.equal(view.restore.value, undefined)
  assert.equal(view.confirmed.value, false)
  await view.run('restore', {})
  assert.equal(calls.length, 2)
})

test('核对完毕解除工作区暂停时保留回显，活动项目失去写入资格时仍清空详情', async t => {
  const projection = canCaptureWorkspace => ({ ...state, projects: [{ conversationId: chat.id,
    status: 'active', control: { canRun: true, canCaptureWorkspace } }] })
  const { view, latest } = panel(t, action => {
    if (action === 'fileText.options') return { ...options, pending: [pending] }
    if (action === 'fileText.reconcile') return { status: 'pending', restore: preview }
    if (action === 'fileText.select') return file
    latest.value = projection(true)
    return { status: 'restored' }
  })
  latest.value = projection(false)
  await view.refresh()
  await view.run('reconcile', target)
  view.confirmed.value = true
  await view.run('restore', {})
  assert.equal(view.visible.value, true)
  assert.match(view.status.value, /原件已恢复/)
  assert.equal(view.restore.value, undefined)
  await view.refresh()
  view.path.value = file.path
  await view.select()
  assert.equal(view.file.value, file)
  latest.value = projection(false)
  assert.equal(view.visible.value, false)
  assert.equal(view.file.value, undefined)
})
