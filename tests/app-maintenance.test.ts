import assert from 'node:assert/strict'
import {
  linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, renameSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { SourceMaintenance, type MaintenanceOptions, type SourceApproval } from '../src/app/maintenance/index.ts'
import { digest } from '../src/app/workspace/index.ts'

const ownerId = 'source-owner'
const source = 'src/example.ts'
const code = '\ufeffexport const answer = 10\r\nexport const fraction = 10\r\n'
const proposal = { path: source, sha256: digest(code), before: 'answer = 10', after: 'answer = 42' }
const approval = (digest: string): SourceApproval => ({
  actorId: ownerId, confirmed: true, evidence: '经协调端核对源码和隔离构建的结果', digest,
})

/** The repository under test exists only in the OS temporary directory. */
function fixture(t: TestContext) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-review-'))
  const directory = realpathSync.native(tmp.path)
  const root = join(directory, 'fixture')
  for (const part of ['src', 'ui', 'tests', 'scripts/review']) mkdirSync(join(root, part), { recursive: true })
  const filename = join(root, source)
  writeFileSync(filename, code)
  const store = new SqliteStore()
  t.after(() => { store.close(); tmp.remove() })
  const options = { root, ownerId, allowedPaths: [source] }
  const open = (extra?: Partial<MaintenanceOptions>) => new SourceMaintenance(store, { ...options, ...extra })
  const api = open()
  return { directory, root, store, options, filename, open, api }
}

test('单文件精确替换先供复验，单独确认后才提交，保留 BOM 和 CRLF，回滚也必须重新确认', t => {
  const { api, filename, root, open } = fixture(t)
  const expected = code.replace('answer = 10', 'answer = 42')
  assert.deepEqual(api.read(source), { path: source, text: code, sha256: digest(code) })
  const plan = api.prepare(JSON.parse(JSON.stringify(proposal)))
  assert.equal(api.preview(plan.id), expected)
  assert.equal(api.plan(plan.id).digest, plan.digest)
  assert.match(plan.summary, /src\/example\.ts/)
  assert.ok(plan.diff.includes('-\ufeffexport const answer = 10\r\n'))
  assert.ok(plan.diff.includes('+\ufeffexport const answer = 42\r\n'))
  assert.equal(plan.nextSha256, digest(expected))
  assert.equal(readFileSync(filename, 'utf8'), code)
  const confirm = approval(plan.digest)
  for (const invalid of [{ ...confirm, actorId: 'model' }, { ...confirm, evidence: '' },
    { ...confirm, confirmed: false }, { ...confirm, digest: plan.sha256 },
    { ...confirm, after: 'secret change' }]) {
    assert.throws(() => api.commit(plan.id, invalid))
  }
  assert.equal(readFileSync(filename, 'utf8'), code)
  plan.after = 'not saved'
  const receipt = open().commit(plan.id, confirm)
  assert.deepEqual(api.commit(plan.id, confirm), receipt)
  assert.equal(receipt.version, digest(expected))
  assert.equal(receipt.previousVersion, digest(code))
  assert.equal(readFileSync(filename, 'utf8'), expected)
  const rollback = open().rollbackPlan(receipt.id)
  assert.equal(rollback.rollbackOf, receipt.id)
  assert.equal(rollback.nextSha256, digest(code))
  assert.throws(() => api.commit(rollback.id, confirm))
  assert.equal(readFileSync(filename, 'utf8'), expected)
  assert.equal(api.commit(rollback.id, approval(rollback.digest)).version, digest(code))
  assert.equal(readFileSync(filename, 'utf8'), code)
  assert.deepEqual(readdirSync(join(root, 'src')), ['example.ts'])
})

test('拒绝多文件、命令、审批夹带、错版、缺失和重复或交叠前像，按字节限制体积', t => {
  const { api, open, filename } = fixture(t)
  for (const invalid of [null, [proposal], JSON.stringify(proposal), { ...proposal, command: 'anything' },
    { ...proposal, approval: approval('ignored') }, { ...proposal, sha256: digest('changed') },
    { ...proposal, before: '10' }, { ...proposal, before: '' }, { ...proposal, before: 'missing' },
    { ...proposal, after: proposal.before }, { ...proposal, after: '\0' },
    { ...proposal, after: '\udaff' }, { ...proposal, after: true }]) {
    assert.throws(() => api.prepare(invalid))
  }
  assert.throws(() => open({ maxFileBytes: 10 }).read(source))
  assert.throws(() => open({ maxEditBytes: 16 }).prepare({ ...proposal, after: '一二三四五六' }))
  assert.throws(() => open({ maxFileBytes: Buffer.byteLength(code) })
    .prepare({ ...proposal, after: 'answer = 3333333' }))
  assert.equal(readFileSync(filename, 'utf8'), code)
  writeFileSync(filename, 'aaaa')
  assert.throws(() => api.prepare({ path: source, sha256: digest('aaaa'), before: 'aaa', after: 'b' }))
  writeFileSync(filename, Buffer.from([255, 255]))
  assert.throws(() => api.read(source))
})

test('授权范围只认宿主事先指定的自有源码，收窄权限后不能沿用已准备的提案', t => {
  const { api, root, filename, open, options } = fixture(t)
  for (const path of ['src/../ui/a.vue', 'ui\\a.vue', '../src/example.ts', 'package.json', 'outside/index.ts',
    'src/.internal/a.ts', 'src/vendor/a.ts', 'scripts/other.ts', 'src/a.mjs', 'ui/index.html',
    'src/node_modules/p/a.ts', 'src/a.ts:other', filename]) {
    assert.throws(() => open({ allowedPaths: [path] }))
  }
  const other = 'ui/own.vue'
  writeFileSync(join(root, other), 'valid')
  options.allowedPaths.push(other)
  assert.throws(() => api.read(other))
  assert.throws(() => api.prepare({ ...proposal, path: other }))
  const plan = api.prepare(proposal)
  const restricted = open({ allowedPaths: [other] })
  assert.throws(() => open({ maxEditBytes: 3 }).commit(plan.id, approval(plan.digest)))
  assert.throws(() => restricted.commit(plan.id, approval(plan.digest)))
  assert.throws(() => restricted.preview(plan.id))
  assert.throws(() => open({ ownerId: 'another' }).plan(plan.id))
  assert.equal(readFileSync(filename, 'utf8'), code)
  for (const path of [other, 'scripts/review/assert.ts', 'tests/own.test.ts']) {
    writeFileSync(join(root, path), 'valid')
    const m = open({ allowedPaths: [path] })
    const change = m.prepare({ path, sha256: digest('valid'), before: 'valid', after: '$&=$1' })
    m.commit(change.id, approval(change.digest))
    assert.equal(readFileSync(join(root, path), 'utf8'), '$&=$1')
  }
})

test('同一基线的并发提案、同名同文替换和回滚前的外部修改均不会覆盖现场', t => {
  const { api, filename, directory, store } = fixture(t)
  const a = api.prepare(proposal)
  const b = api.prepare({ ...proposal, after: 'answer = 101' })
  assert.throws(() => api.commit(a.id, approval(b.digest)))
  assert.throws(() => store.transaction(() => api.commit(a.id, approval(a.digest))))
  renameSync(filename, join(directory, 'saved.ts'))
  writeFileSync(filename, code)
  assert.throws(() => api.commit(a.id, approval(a.digest)))
  assert.equal(readFileSync(filename, 'utf8'), code)
  const c = api.prepare(proposal)
  const other = api.prepare({ ...proposal, after: 'answer = 7' })
  api.commit(c.id, approval(c.digest))
  assert.throws(() => api.commit(other.id, approval(other.digest)))
  const rollback = api.rollbackPlan(c.id)
  writeFileSync(filename, 'newer')
  assert.throws(() => api.rollbackPlan(c.id))
  assert.throws(() => api.commit(rollback.id, approval(rollback.digest)))
  assert.equal(readFileSync(filename, 'utf8'), 'newer')
})

test('拒绝硬链接与重解析目录，不能用白名单写入外部文件', t => {
  const { api, root, directory, filename } = fixture(t)
  const plan = api.prepare(proposal)
  const alias = join(directory, 'other.ts')
  linkSync(filename, alias)
  assert.throws(() => api.read(source))
  assert.throws(() => api.commit(plan.id, approval(plan.digest)))
  assert.equal(readFileSync(alias, 'utf8'), code)
  renameSync(join(root, 'src'), join(directory, 'original'))
  // A parent replacement also invalidates approval when the selected file itself
  // retains both its bytes and identity. This works without junction privileges.
  mkdirSync(join(root, 'src'))
  writeFileSync(filename, code)
  const moved = api.prepare(proposal)
  renameSync(join(root, 'src'), join(directory, 'held'))
  mkdirSync(join(root, 'src'))
  renameSync(join(directory, 'held', 'example.ts'), filename)
  assert.throws(() => api.commit(moved.id, approval(moved.digest)))
  assert.equal(readFileSync(filename, 'utf8'), code)
  const external = join(directory, 'external')
  mkdirSync(external)
  writeFileSync(join(external, 'example.ts'), code)
  renameSync(join(root, 'src'), join(directory, 'formerly-selected'))
  try {
    symlinkSync(external, join(root, 'src'), 'junction')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('当前环境禁止创建目录联接，已检查硬链接与替换目录，未运行真实联接分支')
    return
  }
  assert.throws(() => api.read(source))
  assert.throws(() => api.commit(plan.id, approval(plan.digest)))
  assert.equal(readFileSync(join(external, 'example.ts'), 'utf8'), code)
})

test('真实 SQLite 重启后仍能核验待审变更和原件，删除一段后回退不会猜测插入位置', t => {
  const { directory, options, filename } = fixture(t)
  const db = join(directory, 'review.sqlite')
  const session = <T>(fn: (api: SourceMaintenance) => T) => {
    const store = new SqliteStore(db)
    try { return fn(new SourceMaintenance(store, options)) } finally { store.close() }
  }
  const plan = session(api => api.prepare({ ...proposal, before: 'export const fraction = 10\r\n', after: '' }))
  const receipt = session(api => api.commit(plan.id, approval(plan.digest)))
  assert.deepEqual(session(api => api.commit(plan.id, approval(plan.digest))), receipt)
  assert.equal(readFileSync(filename, 'utf8'), '\ufeffexport const answer = 10\r\n')
  const recovery = session(api => api.rollbackPlan(receipt.id))
  assert.equal(session(api => api.preview(recovery.id)), code)
  session(api => api.commit(recovery.id, approval(recovery.digest)))
  assert.equal(readFileSync(filename, 'utf8'), code)
})
