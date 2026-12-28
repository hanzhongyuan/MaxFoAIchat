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
import { systemRoleIds, type SystemRoleHistory, type SystemRoleId } from '../src/shared/system-roles.ts'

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
    other.close()
  }
  const reopened = new SystemRoles(store, 'alice', 'desktop', Buffer.from(master))
  assert.deepEqual(history(reopened), expected)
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
    'roles.begin("chat", { operation: "群内问答", kind: "model" })("succeeded")',
    'roles.command("system.save", ' + JSON.stringify(save) + ')',
    'roles.begin("chat", { operation: "生成任务答复", kind: "model" })',
    'store.close()',
  ].join('\n'), path], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.equal(child.status, 0, child.error?.message ?? child.stderr)
  const store = new SqliteStore(path)
  try {
    const roles = new SystemRoles(store, 'alice', 'desktop', Buffer.alloc(32, 7))
    const { entries, profile } = history(roles)
    assert.deepEqual(entries.map(e => [e.version, e.status]), [[2, 'interrupted'], [1, 'succeeded']])
    assert.equal(entries[0].endedAt, undefined)
    assert.equal(profile.instructions, save.instructions)
    assert.deepEqual(roles.command('system.save', save), profile)
    assert.deepEqual(roles.command('system.version', { role: 'chat', version: 1 }),
      { id: 'chat', version: 1, instructions: coreAgents.chat.instructions, customized: false })
    roles.close()
  } finally {
    store.close()
  }
})
