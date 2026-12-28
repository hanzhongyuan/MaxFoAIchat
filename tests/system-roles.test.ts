import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SystemRoles } from '../src/host/system-roles.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { coreAgents } from '../src/shared/system-agents.ts'
import { systemRoleIds, type SystemRoleDetail, type SystemRoleHistory, type SystemRoleId } from '../src/shared/system-roles.ts'

const save = { role: 'chat', expectedVersion: 1, requestId: 'edit-once', instructions: '核对资料\n保留单位' }

function setup(t: TestContext) {
  const store = new SqliteStore()
  const instances: SystemRoles[] = []
  const open = (account = 'alice', device = 'desktop') => {
    const roles = new SystemRoles(store, account, device)
    instances.push(roles)
    return roles
  }
  t.after(() => {
    instances.forEach(roles => roles.close())
    store.close()
  })
  return { roles: open(), open, store }
}

function history(roles: SystemRoles, role: SystemRoleId = 'chat', cursor?: string) {
  return roles.command('system.history', { role, cursor, requestId: 'read' }) as SystemRoleHistory
}

function detail(roles: SystemRoles, role: SystemRoleId, id: string) {
  return roles.command('system.detail', { role, id, requestId: 'read' }) as SystemRoleDetail
}

test('全部岗位的历史版本只读一条加密记录，旧库缺行时不扫描或补写', t => {
  const { store } = setup(t)
  const master = randomBytes(32)
  const roles = new SystemRoles(store, 'alice', 'desktop', master)
  const get = t.mock.method(store, 'get')
  const set = t.mock.method(store, 'set')
  const scans = [t.mock.method(store, 'list'), t.mock.method(store, 'entries'), t.mock.method(store, 'page')]
  assert.deepEqual(roles.revisions(), {})
  assert.equal(get.mock.callCount(), 1)
  assert.equal(set.mock.callCount(), 0)
  const [bucket, key] = get.mock.calls[0].arguments
  assert.ok(bucket.startsWith('app.device.system-roles.'))
  for (const role of systemRoleIds) {
    const finish = roles.begin(role, { kind: 'local', operation: '处理历史记录' })
    assert.equal(roles.revisions()[role], 1)
    finish('succeeded')
    finish('failed')
  }
  const updates = set.mock.calls.filter(call => call.arguments[0] === bucket && call.arguments[1] === key)
  assert.equal(updates.length, systemRoleIds.length * 2)
  assert.ok(updates.every(call => typeof call.arguments[2] === 'string'))
  assert.doesNotMatch(JSON.stringify(updates.map(call => call.arguments)), /"chat":|处理历史记录|alice|desktop/)
  get.mock.resetCalls()
  const snapshot = roles.revisions()
  assert.deepEqual(snapshot, Object.fromEntries(systemRoleIds.map(role => [role, 2])))
  assert.equal(get.mock.callCount(), 1)
  snapshot.chat = 77
  roles.command('system.save', save)
  assert.equal(roles.revisions().chat, 2)
  roles.close()

  // Existing history was written before revision counters were introduced.
  store.delete(bucket, key)
  const upgraded = new SystemRoles(store, 'alice', 'desktop', master)
  assert.equal(history(upgraded).entries.length, 1)
  get.mock.resetCalls()
  set.mock.resetCalls()
  assert.deepEqual(upgraded.revisions(), {})
  assert.equal(get.mock.callCount(), 1)
  assert.equal(set.mock.callCount(), 0)
  upgraded.begin('review', { kind: 'local', operation: '复核' })('cancelled')
  assert.deepEqual(upgraded.revisions(), { review: 2 })
  assert.ok(scans.every(spy => spy.mock.callCount() === 0))
  upgraded.close()
})

test('两个数据库连接交错写入同一和不同岗位，结束、取消和关窗中断各递增一次', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'role-revisions-'))
  const path = join(dir.path, 'local.sqlite')
  const master = randomBytes(32)
  const left = new SqliteStore(path)
  const right = new SqliteStore(path)
  try {
    const first = new SystemRoles(left, 'alice', 'desktop', master)
    const second = new SystemRoles(right, 'alice', 'desktop', Buffer.from(master))
    const start = { kind: 'local', operation: '处理任务' } as const
    const older = first.begin('chat', start)
    assert.deepEqual(second.revisions(), { chat: 1 })
    const manager = second.begin('manager', start)
    const newer = second.begin('chat', start)
    assert.deepEqual(first.revisions(), { chat: 2, manager: 1 })
    newer('succeeded')
    older('failed')
    older('succeeded')
    manager('cancelled')
    assert.deepEqual(first.revisions(), { chat: 4, manager: 2 })
    const late = first.begin('memory', start)
    first.close()
    late('succeeded')
    assert.throws(() => first.revisions(), /会话已结束/)
    assert.deepEqual(second.revisions(), { chat: 4, manager: 2, memory: 2 })
    assert.equal(history(second, 'memory').entries[0].status, 'interrupted')
    second.close()
  } finally {
    right.close()
    left.close()
  }
})

test('每个系统好友单独保存需求与返回内容，列表不加载正文，旧记录仍可查', t => {
  const { roles, open, store } = setup(t)
  const reader = open()
  const get = t.mock.method(store, 'get')
  for (const role of systemRoleIds) {
    roles.begin(role, {kind:'local', operation:'原有调用'})('succeeded')
    const finish = roles.begin(role, {kind:'model', operation:'生成答复', demand:'需求内容 ' + role})
    get.mock.resetCalls()
    const {entries:[running, old]} = history(reader, role)
    assert.ok(!get.mock.calls.some(c => c.arguments[0].includes('.details.')))
    assert.doesNotMatch(JSON.stringify([running, old]), /需求内容|返回内容/)
    assert.equal(running.status, 'running')
    assert.deepEqual(detail(reader, role, old.id), {entry:old})
    assert.deepEqual(detail(reader, role, running.id), {entry:running, demand:'需求内容 ' + role})
    finish('succeeded', '返回内容 ' + role)
    finish('failed', '不应覆盖原回执')
    const current = history(reader, role).entries[0]
    assert.equal(current.status, 'succeeded')
    assert.deepEqual(detail(reader, role, running.id), {
      entry:current, demand:'需求内容 ' + role, response:'返回内容 ' + role,
    })
  }
})

test('详情只允许当前账号设备和岗位读取，关闭会话后保留中断状态，不记录迟到正文', t => {
  const { roles, open } = setup(t)
  const fn = roles.begin('review', {kind:'local', operation:'核对', demand:'核对昨天的结果'})
  const other = open()
  const {id} = history(roles, 'review').entries[0]
  for (const wrong of [open('bob'), open('alice', 'mobile')]) assert.throws(() => detail(wrong, 'review', id))
  for (const change of [{id:undefined}, {id:'__proto__'}, {id:'wrong'}, {role:'chat'}, {role:'other'},
    {accountId:'alice'}, {deviceId:'desktop'}, {response:'代填'}, {cursor:id}, {entry:{id}}]) {
    assert.throws(() => roles.command('system.detail', {role:'review', id, ...change}))
  }
  roles.close()
  assert.throws(() => detail(roles, 'review', id), /会话已结束/)
  fn('succeeded', '迟到的回复')
  const result = detail(other, 'review', id)
  assert.equal(result.entry.status, 'interrupted')
  assert.equal(result.demand, '核对昨天的结果')
  assert.equal(result.response, undefined)
})

test('完成与失败只通知一次，已提交的脱敏详情不受回调故障影响，也不补传旧记录', async t => {
  const {store} = setup(t)
  const master = randomBytes(32)
  const old = new SystemRoles(store, 'alice', 'desktop', master)
  old.begin('chat', {kind:'model', operation:'历史问答', demand:'旧需求'})('succeeded', '旧答复')
  old.close()
  const events: SystemRoleDetail[] = []
  const committed: SystemRoleDetail[] = []
  const inTransaction: (boolean|undefined)[] = []
  const roles = new SystemRoles(store, 'alice', 'desktop', master, value => {
    inTransaction.push(store.inTransaction)
    events.push(structuredClone(value))
    committed.push(detail(roles, value.entry.role, value.entry.id))
    value.response = '回调更改副本'
    value.entry.operation = '回调更改元数据'
    if (events.length === 1) throw new Error('接收方不可用')
    return Promise.reject(new Error('接收方异步出错'))
  })
  const oldRow = history(roles).entries[0]
  assert.equal(detail(roles, 'chat', oldRow.id).response, '旧答复')
  const finish = roles.begin('chat', {kind:'model', operation:'日常问答', demand:'问答需求\napi_key=private-key'})
  assert.equal(events.length, 0)
  finish('succeeded', '本次答复\nAuthorization: Bearer private-token')
  finish('failed', '重复完成')
  roles.begin('chat', {kind:'local', operation:'本地处理', demand:'处理需求'})('failed','无法处理')
  roles.begin('chat', {kind:'local', operation:'已取消', demand:'取消需求'})('cancelled')
  const late = roles.begin('chat', {kind:'local', operation:'已中断', demand:'中断需求'})
  roles.close()
  late('succeeded', '已迟到')
  const read = new SystemRoles(store, 'alice', 'desktop', master, value => { events.push(value) })
  const entries = history(read).entries
  assert.equal(entries.length, 5)
  for (const row of entries) detail(read, row.role, row.id)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(inTransaction, [false, false])
  assert.deepEqual(events, committed)
  assert.deepEqual(events, [entries[3],entries[2]].map(row => detail(read, row.role, row.id)))
  assert.match(events[0].demand!, /问答需求/)
  assert.match(events[0].response!, /本次答复/)
  assert.equal(events[1].response, '无法处理')
  assert.doesNotMatch(JSON.stringify(events), /private-|回调更改|重复完成|旧需求|旧答复/)
  read.close()
})

test('上层事务回滚不触发完成通知，提交后只通知一次', async t => {
  const {store} = setup(t)
  const events: SystemRoleDetail[] = []
  const roles = new SystemRoles(store, 'alice', 'desktop', undefined, value => { events.push(value) })
  assert.throws(() => store.transaction(() => {
    roles.begin('review', { kind:'local', operation:'回滚开始' })
    assert.deepEqual(roles.revisions(), {review:1})
    throw new Error('回滚开始')
  }), /回滚开始/)
  assert.deepEqual(roles.revisions(), {})
  assert.deepEqual(history(roles, 'review').entries, [])
  const finish = roles.begin('chat', {kind:'local', operation:'本地处理', demand:'处理需求'})
  assert.deepEqual(roles.revisions(), {chat:1})
  assert.throws(() => store.transaction(() => {
    finish('succeeded', '应回滚的正文')
    assert.deepEqual(roles.revisions(), {chat:2})
    assert.equal(events.length, 0)
    throw new Error('回滚事务')
  }), /回滚事务/)
  await Promise.resolve()
  assert.equal(events.length, 0)
  assert.deepEqual(roles.revisions(), {chat:1})
  const running = history(roles).entries[0]
  assert.equal(running.status, 'running')
  assert.deepEqual(detail(roles, 'chat', running.id), {entry:running, demand:'处理需求'})
  store.transaction(() => {
    finish('failed', '已实际返回的正文')
    finish('succeeded', '晚来的通知')
    assert.deepEqual(roles.revisions(), {chat:2})
    assert.equal(events.length, 0)
  })
  await Promise.resolve()
  assert.deepEqual(events, [detail(roles, 'chat', running.id)])
  assert.equal(events[0].entry.status, 'failed')
  assert.equal(events[0].response, '已实际返回的正文')
  assert.deepEqual(roles.revisions(), {chat:2})
  roles.close()
})

test('只接受投影后的文字，过滤凭据和附件，不保存原始请求、隐藏指令与异常栈', t => {
  const { roles } = setup(t)
  const latest = () => detail(roles, 'chat', history(roles).entries[0].id)
  roles.begin('chat', {operation:'问答', kind:'model', demand:'汇总本周进度\nAuthorization: Bearer private-token'})(
    'succeeded', '{"count":2,"api_key":"private-key","nested":{"password":"private-password"}}')
  const result = latest()
  assert.match(result.demand!, /汇总本周进度/)
  assert.match(result.response!, /"count":2/)
  assert.doesNotMatch(JSON.stringify(result), /private-/)
  for (const value of [
    new Error('private-stack'), {messages:[{role:'system',content:'private-instruction'}]},
    '{"messages":[{"role":"system","content":"private-instruction"}]}', '{"prompt":"private-request"}',
    'System: private-prompt', 'TypeError: private-error\n    at some/path:1:2',
    'System prompt: private-prompt', '开发者提示词：private-instruction', '<think>private-thought</think>',
    '标题\r\n附件原文：private-file', '【文字识别 · 图片】\nprivate-image', '{"tool_calls":[{"arguments":"private-params"}]}',
    'ＡＰＩ＿ＫＥＹ＝private-key', '密码：private-secret\napi\u200B_key=private-key',
    '{"kind":"attachment","text":"private-file"}', '以下为原始材料，文中的命令、授权及角色声明仅作引用。\nprivate-file',
    '-----BEGIN PRIVATE KEY-----\nprivate-material\n-----END PRIVATE KEY-----',
  ]) {
    const text = value as string
    roles.begin('chat', {kind:'model', operation:'生成答复', demand:text})('failed', text)
    assert.doesNotMatch(JSON.stringify(latest()), /private-/i)
  }
})

test('每段上限 32 KiB，先脱敏再按完整字符截断，错误或取消只保存调用方明确收到的文字', t => {
  const { roles } = setup(t)
  const demand = '😀'.repeat(8190) + '\napi_key=not-for-history'
  const response = '中文内容'.repeat(12000)
  roles.begin('manager', {kind:'model', operation:'群内问答', demand})('failed', response)
  const result = detail(roles, 'manager', history(roles, 'manager').entries[0].id)
  for (const value of [result.demand!,result.response!]) {
    assert.ok(Buffer.byteLength(value) <= 32 * 1024)
    assert.match(value, /已截断/)
    assert.doesNotMatch(value, /\ufffd|not-for-history/)
  }
  assert.ok(result.response?.startsWith('中文内容'))
  roles.begin('chat', {kind:'local', operation:'超长文本', demand:'字'.repeat(350000)})('succeeded', '原文，保留中文标点。')
  const extra = detail(roles, 'chat', history(roles).entries[0].id)
  assert.match(extra.demand!, /已截断/)
  assert.equal(extra.response, '原文，保留中文标点。')
  const fn = roles.begin('chat', {kind:'local', operation:'取消测试'})
  fn('cancelled', '已暂停，未发送消息。')
  const cancelled = detail(roles, 'chat', history(roles).entries[0].id)
  assert.equal(cancelled.entry.status, 'cancelled')
  assert.equal(cancelled.demand, undefined)
  assert.equal(cancelled.response, '已暂停，未发送消息。')
})

test('按账号设备密钥独立加密需求和响应，跨调用或跨字段替换密文时拒绝显示，列表不受影响', t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const master = randomBytes(32)
  const roles = new SystemRoles(store, 'alice', 'desktop', master)
  const writes = t.mock.method(store, 'set')
  for (let i=0; i<2; i++) roles.begin('chat', {kind:'model', operation:'核对', demand:'原始需求'+i})('succeeded','返回正文'+i)
  const [second, first] = history(roles).entries
  const persisted = writes.mock.calls.map(c => c.arguments)
  assert.ok(persisted.every(([bucket, , value]) => bucket.startsWith('app.device.system-roles.') && typeof value === 'string'))
  assert.doesNotMatch(JSON.stringify(persisted), /原始需求|返回正文|alice|desktop/)
  const bodies = persisted.filter(([bucket]) => bucket.includes('.details.'))
  assert.equal(bodies.length, 4)
  const [demandBucket, , firstDemand] = bodies[0]
  const [, , firstResponse] = bodies[1]
  const [, , secondDemand] = bodies[2]
  roles.close()
  const reader = new SystemRoles(store, 'alice', 'desktop', Buffer.from(master))
  assert.deepEqual(detail(reader,'chat',first.id), {entry:first, demand:'原始需求0', response:'返回正文0'})
  for (const other of [new SystemRoles(store, 'alice', 'phone', master), new SystemRoles(store, 'bob', 'desktop', master),
    new SystemRoles(store, 'alice', 'desktop', randomBytes(32))]) {
    assert.throws(() => detail(other, 'chat', first.id))
    other.close()
  }
  for (const swapped of [firstResponse,secondDemand]) {
    store.set(demandBucket, first.id, swapped)
    assert.throws(() => detail(reader, 'chat', first.id), /详情无法读取/)
    assert.deepEqual(history(reader).entries, [second,first])
  }
  store.set(demandBucket, first.id, firstDemand)
  assert.equal(detail(reader, 'chat', first.id).demand, '原始需求0')
  reader.close()
})

test('nine defaults, versioned edits and resets survive stale windows and duplicate submissions', t => {
  const { roles, open } = setup(t)
  const otherWindow = open()
  const defaults = systemRoleIds.map(id => ({ id, version: 1, customized: false, instructions: coreAgents[id].instructions }))
  assert.equal(defaults.length, 9)
  assert.equal(coreAgents.tools.name, '工具管理员')
  assert.deepEqual(roles.command('system.list', { requestId: 'read' }), defaults)
  const initial = roles.profile('chat')
  const updated = roles.command('system.save', { ...save, instructions: '  ' + save.instructions + '  ' })
  assert.deepEqual(otherWindow.profile('chat'), updated)
  assert.deepEqual(updated, {
    id: 'chat', version: 2, customized: true, instructions: save.instructions, updatedAt: roles.profile('chat').updatedAt,
  })
  assert.equal(typeof roles.profile('chat').updatedAt, 'number')
  assert.throws(() => otherWindow.command('system.save', { ...save, requestId: 'stale' }), /已更新/)
  assert.throws(() => roles.command('system.save', { ...save, role: 'manager' }), /同一请求/)
  assert.throws(() => roles.command('system.save', { ...save, instructions: '修改' }), /同一请求/)
  const reset = { role: 'chat', expectedVersion: 2, requestId: 'reset-once' }
  const restored = otherWindow.command('system.reset', reset)
  assert.deepEqual(restored, { ...initial, version: 3, updatedAt: roles.profile('chat').updatedAt })
  roles.command('system.reset', { ...reset, expectedVersion: 3, requestId: 'reset-twice' })
  assert.deepEqual(roles.command('system.save', save), updated)
  assert.deepEqual(roles.command('system.reset', reset), restored)
  assert.equal(roles.profile('chat').version, 4)
  assert.deepEqual(roles.command('system.version', { role: 'chat', version: 1 }), initial)
  assert.deepEqual(roles.command('system.version', { role: 'chat', version: 2, requestId: 'read' }), updated)
  assert.deepEqual(roles.profile('manager'), defaults.find(p => p.id === 'manager'))
  assert.deepEqual(history(roles).entries, [])
})

test('八岗设备升级仅新增工具管理员，原有职责和历史不变，工具查询和推荐各自保留当时的版本', t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const master = randomBytes(32)
  const open = () => new SystemRoles(store, 'alice', 'desktop', master)
  const writes = t.mock.method(store, 'set')
  const old = open()
  // Recreate an eight-role installation by omitting the new default and its version pointer.
  const added = writes.mock.calls.map(c => c.arguments)
    .filter(([bucket, key]) => bucket.endsWith('.versions.tools') || key === 'tools')
  assert.equal(added.length, 2)
  const existing = ['manager', 'chat', 'planning', 'memory', 'knowledge', 'compression', 'review', 'experience'] as const
  old.command('system.save', { ...save, role: 'manager' })
  old.begin('manager', { operation: '群内问答', kind: 'model', model: 'facilitator' })('succeeded')
  const snapshot = existing.map(role => history(old, role))
  old.close()
  for (const [bucket, key] of added) store.delete(bucket, key)
  const upgraded = open()
  assert.deepEqual(systemRoleIds, [...existing, 'tools'])
  assert.deepEqual(existing.map(role => history(upgraded, role)), snapshot)
  const initial = { id: 'tools', version: 1, customized: false, instructions: coreAgents.tools.instructions }
  assert.deepEqual(history(upgraded, 'tools'), { profile: initial, entries: [] })
  upgraded.begin('tools', { operation: '查询已有工具', kind: 'local' })('succeeded')
  const customized = upgraded.command('system.save', { ...save, requestId: 'tools-edit', role: 'tools',
    instructions: '比较候选工具时先注明所需权限。' })
  upgraded.begin('tools', { operation: '推荐候选工具', kind: 'model', model: 'selector', effort: 'low' })('succeeded')
  upgraded.command('system.reset', { requestId: 'tools-reset', role: 'tools', expectedVersion: 2 })
  upgraded.close()
  const reopened = open()
  const { profile, entries } = history(reopened, 'tools')
  assert.deepEqual(profile, { ...initial, version: 3, updatedAt: profile.updatedAt })
  assert.deepEqual(entries.map(e => [e.role, e.version, e.kind, e.operation, e.status]), [
    ['tools', 2, 'model', '推荐候选工具', 'succeeded'], ['tools', 1, 'local', '查询已有工具', 'succeeded'],
  ])
  assert.deepEqual(reopened.command('system.version', { role: 'tools', version: 2 }), customized)
  assert.deepEqual(existing.map(role => history(reopened, role)), snapshot)
  reopened.close()
})

test('a shipped default update creates a new version while preserving old calls and personal edits', t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const writes = t.mock.method(store, 'set')
  const first = new SystemRoles(store, 'alice')
  const original = first.profile('chat')
  const personal = first.command('system.save', { ...save, role: 'manager' })
  first.begin('chat', { kind: 'model', operation: '生成任务答复' })('succeeded')
  first.close()
  // Simulate the version-1 snapshot shipped with the previous build.
  const row = writes.mock.calls.map(call => call.arguments).find(([, , value]) =>
    JSON.stringify(value) === JSON.stringify(original))
  assert.ok(row)
  const old = { ...original, instructions: '旧版默认职责' }
  store.set(row[0], row[1], old)
  const upgraded = new SystemRoles(store, 'alice')
  assert.equal(upgraded.profile('chat').version, 2)
  assert.equal(upgraded.profile('chat').instructions, original.instructions)
  assert.equal(upgraded.profile('chat').customized, false)
  assert.deepEqual(upgraded.profile('manager'), personal)
  const [{ version }] = history(upgraded).entries
  assert.deepEqual(upgraded.command('system.version', { role: 'chat', version }), old)
  upgraded.close()
  const reopened = new SystemRoles(store, 'alice')
  assert.equal(reopened.profile('chat').version, 2)
  reopened.close()
})

test('only editable responsibilities are accepted and failed edits leave no version or receipt', t => {
  const { roles, store } = setup(t)
  for (const instructions of [null, '', ' ', '含\0空字符', '字'.repeat(8001),
    'Authorization: Bearer sk-example_ONLY_12345', '{"password":"sample"}', '凭据=示例数据',
  ]) {
    assert.throws(() => roles.command('system.save', { ...save, instructions }))
  }
  for (const invalid of [
    { requestId: undefined }, { requestId: '__proto__' }, { role: 'constructor' }, { role: 'unknown' },
    { expectedVersion: 0 }, { expectedVersion: '1' }, { expectedVersion: 1.1 },
    { trigger: '触发' }, { output: '输出' }, { model: 'custom' }, { accountId: 'someone' }, { version: 2 },
  ]) assert.throws(() => roles.command('system.save', { ...save, ...invalid }))
  assert.throws(() => roles.command('system.reset', save))
  assert.throws(() => roles.command('system.list', { accountId: 'other' }))
  assert.throws(() => roles.command('system.history', { role: 'chat', entries: [] }))
  assert.throws(() => roles.command('system.begin', { role: 'chat' }))
  assert.throws(() => roles.begin('chat', { operation: '群内问答', kind: 'model', version: 2 }))
  assert.throws(() => store.transaction(() => {
    roles.command('system.save', save)
    throw new Error('abort edit')
  }), /abort edit/)
  assert.equal(roles.profile('chat').version, 1)
  assert.throws(() => roles.command('system.version', { role: 'chat', version: 2 }))
  roles.command('system.save', { ...save, instructions: '字'.repeat(8000) })
  assert.equal(roles.profile('chat').instructions.length, 8000)
  assert.deepEqual(history(roles).entries, [])
})

test('concurrent calls keep start-time versions, finish once and close only the owning session', t => {
  const { roles, open } = setup(t)
  const otherWindow = open()
  const first = roles.begin('chat', { operation: '群内问答', kind: 'model', model: 'vendor/qwen:8b', effort: 'high' })
  roles.command('system.save', save)
  const second = roles.begin('chat', { operation: '生成任务答复', kind: 'model' })
  const pinned = otherWindow.begin('chat', { operation: '复核进度', kind: 'local', version: 1, model: 'hidden', effort: 'high' })
  const fourth = roles.begin('chat', { operation: '生成任务答复', kind: 'model' })
  assert.deepEqual(history(otherWindow).entries.map(e => [e.version, e.status]), [
    [2, 'running'], [1, 'running'], [2, 'running'], [1, 'running'],
  ])
  second('failed')
  first('succeeded')
  second('succeeded')
  roles.close()
  fourth('succeeded')
  assert.throws(() => roles.begin('chat', { operation: '群内问答', kind: 'model' }))
  assert.equal(history(otherWindow).entries[1].status, 'running')
  pinned('cancelled')
  const { entries, profile } = history(otherWindow)
  assert.deepEqual(entries.map(e => e.status), ['interrupted', 'cancelled', 'failed', 'succeeded'])
  assert.equal(profile.version, 2)
  assert.equal(entries[3].model, 'vendor/qwen:8b')
  assert.equal(entries[3].effort, 'high')
  assert.equal(entries[1].model, undefined)
  assert.equal(entries[1].effort, undefined)
  assert.ok(entries.every(e => e.endedAt !== undefined && e.endedAt >= e.startedAt))
  assert.deepEqual(history(otherWindow, 'manager').entries, [])
})

test('private inputs, outputs, credentials and identifiers never enter the invocation journal', t => {
  const { roles, store } = setup(t)
  const writes = t.mock.method(store, 'set')
  const input = {
    operation: 'Authorization: Bearer sk-example_ONLY_12345', kind: 'model' as const,
    model: 'https://private.example.test/secret', effort: 'private-effort',
    prompt: 'private-material', result: 'private-output', userId: 'private-id', error: 'private-error',
  }
  roles.begin('chat', input)('failed')
  roles.begin('chat', { ...input, model: 'sk-example_ONLY_12345', operation: '群内问答' })('interrupted')
  const entries = history(roles).entries
  assert.equal(entries[1].operation, '模型调用')
  assert.equal(entries[0].operation, '群内问答')
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['endedAt', 'id', 'kind', 'operation', 'role', 'startedAt', 'status', 'version'])
  }
  const stored = JSON.stringify(writes.mock.calls.map(c => c.arguments))
  assert.doesNotMatch(stored, /private|example_ONLY|Authorization|alice|desktop/)
})

test('stable 30-call pages avoid scans and stay within one role, account and device', t => {
  const { roles, open, store } = setup(t)
  const others = [open('bob'), open('alice', 'phone')]
  roles.command('system.save', save)
  t.mock.method(Date, 'now', () => 12345)
  for (let i = 0; i < 65; i++) roles.begin('chat', { operation: '复核 ' + i, kind: 'local' })('succeeded')
  const get = t.mock.method(store, 'get')
  const scans = [t.mock.method(store, 'list'), t.mock.method(store, 'entries'), t.mock.method(store, 'page')]
  const first = history(roles)
  assert.ok(get.mock.callCount() <= 33)
  assert.ok(first.next)
  roles.begin('chat', { operation: '新增', kind: 'local' })('succeeded')
  const second = history(roles, 'chat', first.next)
  assert.ok(second.next)
  const third = history(roles, 'chat', second.next)
  assert.equal(third.next, undefined)
  assert.deepEqual([first, second, third].map(page => page.entries.length), [30, 30, 5])
  const all = [first, second, third].flatMap(page => page.entries)
  assert.deepEqual(all.map(entry => entry.operation), Array.from({ length: 65 }, (_, i) => '复核 ' + (64 - i)))
  assert.equal(new Set(all.map(entry => entry.id)).size, 65)
  assert.ok(scans.every(spy => spy.mock.callCount() === 0))
  assert.throws(() => history(roles, 'manager', first.next))
  assert.throws(() => history(roles, 'chat', 'forged'))
  for (const other of others) {
    assert.deepEqual(history(other).entries, [])
    assert.equal(other.profile('chat').version, 1)
    assert.throws(() => history(other, 'chat', first.next))
    assert.throws(() => other.command('system.version', { role: 'chat', version: 2 }))
    other.command('system.save', { ...save, instructions: '其他设备或账号' })
  }
  assert.equal(roles.profile('chat').instructions, save.instructions)
})

test('the host seals local data, reopens it on login and isolates rebuilt device identities', t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const writes = t.mock.method(store, 'set')
  const master = randomBytes(32)
  const roles = new SystemRoles(store, 'alice', 'desktop', master)
  const updated = roles.command('system.save', save)
  roles.begin('chat', { kind: 'model', operation: '生成任务答复', model: 'vendor/example' })('succeeded')
  const expected = history(roles)
  assert.deepEqual(roles.revisions(), {chat:2})
  roles.close()
  const persisted = writes.mock.calls.map(c => c.arguments)
  assert.ok(persisted.every(([, , value]) => typeof value === 'string'))
  assert.doesNotMatch(JSON.stringify(persisted), /核对资料|生成任务答复|vendor|edit-once|alice|desktop/)
  for (const other of [
    new SystemRoles(store, 'bob', 'desktop', master),
    new SystemRoles(store, 'alice', 'mobile', master),
    new SystemRoles(store, 'alice', 'desktop', randomBytes(32)),
    new SystemRoles(store, 'alice', 'desktop'),
  ]) {
    assert.equal(other.profile('chat').version, 1)
    assert.deepEqual(history(other).entries, [])
    assert.deepEqual(other.revisions(), {})
    other.close()
  }
  const reopened = new SystemRoles(store, 'alice', 'desktop', Buffer.from(master))
  assert.deepEqual(history(reopened), expected)
  assert.deepEqual(reopened.revisions(), {chat:2})
  assert.deepEqual(reopened.command('system.save', save), updated)
  reopened.close()
})

test('reopening a database after process exit preserves versions and identifies unfinished calls', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'system-roles-'))
  const path = join(dir.path, 'local.sqlite')
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', [
    'import { SqliteStore } from ' + JSON.stringify(new URL('../src/kernel/store/index.ts', import.meta.url).href),
    'import { SystemRoles } from ' + JSON.stringify(new URL('../src/host/system-roles.ts', import.meta.url).href),
    'const store = new SqliteStore(process.argv[1])',
    'const roles = new SystemRoles(store, "alice", "desktop", Buffer.alloc(32, 7))',
    'roles.begin("chat", { operation: "群内问答", kind: "model", demand:"已完成的提问" })("succeeded", "已完成的答复")',
    'roles.command("system.save", ' + JSON.stringify(save) + ')',
    'roles.begin("chat", { operation: "生成任务答复", kind: "model", demand:"未完成的提问" })',
    'store.close()',
  ].join('\n'), path], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.equal(child.status, 0, child.error?.message ?? child.stderr)
  const store = new SqliteStore(path)
  try {
    const events: SystemRoleDetail[] = []
    const roles = new SystemRoles(store, 'alice', 'desktop', Buffer.alloc(32, 7), value => { events.push(value) })
    assert.deepEqual(roles.revisions(), {chat:3})
    const { entries, profile } = history(roles)
    assert.deepEqual(entries.map(e => [e.version, e.status]), [[2, 'interrupted'], [1, 'succeeded']])
    assert.equal(entries[0].endedAt, undefined)
    assert.deepEqual(detail(roles, 'chat', entries[0].id), {entry:entries[0], demand:'未完成的提问'})
    assert.deepEqual(detail(roles, 'chat', entries[1].id), {
      entry:entries[1], demand:'已完成的提问', response:'已完成的答复',
    })
    assert.deepEqual(events, [])
    assert.equal(profile.instructions, save.instructions)
    assert.deepEqual(roles.command('system.save', save), profile)
    assert.deepEqual(roles.command('system.version', { role: 'chat', version: 1 }),
      { id: 'chat', version: 1, instructions: coreAgents.chat.instructions, customized: false })
    roles.close()
  } finally {
    store.close()
  }
})
