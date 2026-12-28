import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CHECK_SUITES, ProjectChecks, type CheckResult, type CheckSuite } from '../src/app/maintenance/checks.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const ctx = { actorId: 'developer', taskId: 'review-one', operationId: 'run-1' }
const allowed = { authorize: () => true }
const basic = "test('checks the selected entry', () => assert.equal(7, 7))"
const pending = "test('waits for cancellation', async () => new Promise(resolve => setTimeout(resolve, 20000)))"

/** A reviewed, minimal synthetic checkout, never a user project. */
function checkout(t: TestContext, source = basic) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'maxfo-checks-')))
  const marker = join(root, 'package.json')
  const tests = join(root, 'tests')
  const file = join(tests, 'review-materials.test.ts')
  mkdirSync(tests)
  writeFileSync(marker, JSON.stringify({ name: 'maxfoaichat', type: 'module' }))
  writeFileSync(file, "import test from 'node:test'\nimport assert from 'node:assert/strict'\n" + source)
  t.after(() => {
    unlinkSync(file)
    unlinkSync(marker)
    rmdirSync(tests)
    rmdirSync(root)
  })
  return { root, file, marker }
}

test('maintenance · fixed suites, approved local root, scoped grants and no path or command arguments', async t => {
  const { root } = checkout(t)
  assert.throws(() => new ProjectChecks({ root: '.' }))
  assert.throws(() => new ProjectChecks({ root, timeoutMs: 0 }))
  assert.ok(Object.isFrozen(CHECK_SUITES) && Object.isFrozen(CHECK_SUITES.review))
  const checks = new ProjectChecks({ root })
  for (const unknown of ['constructor', '__proto__', 'review;node', '../scripts/x', '--eval', 'tests/review-materials.test.ts']) {
    await assert.rejects(checks.run(unknown as CheckSuite, ctx), /许可/)
  }
  const denied = await checks.run('review', ctx)
  assert.equal(denied.status, 'denied')
  assert.equal(denied.evidence, undefined)
  const other = new ProjectChecks({ root, ...allowed })
  assert.equal((await other.run('kernel', ctx)).status, 'denied')
  assert.equal((await other.run('review', { ...ctx, expectedRevision: 'wrong' })).status, 'denied')
  const plan = other.plan('review')
  assert.ok(Object.isFrozen(plan))
  assert.ok(!JSON.stringify(plan).includes(root))
  const ran = await other.run('review', { ...ctx, expectedRevision: plan.revision })
  assert.equal(ran.status, 'passed')
  assert.equal(ran.passed, 1)
  assert.deepEqual(ran.evidence?.files, ['tests/review-materials.test.ts'])
  assert.equal(ran.evidence?.exitCode, 0)
  assert.match(ran.evidence!.stdoutSha256, /^[a-f0-9]{64}$/)
  assert.ok(ran.evidence!.stdoutBytes > 0)
})

test('maintenance · refuse replaced, hard-linked or retargeted entries, including changes during approval', async t => {
  const { root, file, marker } = checkout(t)
  const checks = new ProjectChecks({ root, ...allowed })
  const plan = checks.plan('review')
  const alias = join(root, 'same.ts')
  linkSync(file, alias)
  try { assert.equal((await checks.run('review', ctx)).status, 'denied') }
  finally { unlinkSync(alias) }
  writeFileSync(file, '// replacement')
  assert.equal((await checks.run('review', ctx)).status, 'denied')
  const swapped = new ProjectChecks({ root, authorize: grant => {
    assert.equal(grant.stage, 'start')
    assert.notEqual(grant.revision, plan.revision)
    writeFileSync(file, '// replaced again')
    return true
  } })
  assert.equal((await swapped.run('review', ctx)).status, 'denied')
  const rebound = new ProjectChecks({ root, ...allowed })
  writeFileSync(marker, JSON.stringify({ name: 'foreign', type: 'module' }))
  assert.equal((await rebound.run('review', ctx)).status, 'denied')
  assert.throws(() => new ProjectChecks({ root }))
})

test('maintenance · subprocess does not inherit secrets, NODE_OPTIONS, other applications or user paths', async t => {
  const { root } = checkout(t, [
    "test('uses a clean environment', () => {",
    "  for (const key of ['MAXFO_SECRET', 'TEST_INJECTED_VALUE', 'NODE_OPTIONS','MAXFO_TEST_DATABASE_URL']) {",
    "    assert.equal(process.env[key], undefined)",
    '  }',
    '})',
  ].join('\n'))
  const previous = new Map<string, string | undefined>()
  const checks = new ProjectChecks({ root, ...allowed })
  try {
    for (const key of ['MAXFO_SECRET', 'TEST_INJECTED_VALUE', 'NODE_OPTIONS', 'MAXFO_TEST_DATABASE_URL']) {
      previous.set(key, process.env[key])
      process.env[key] = 'simulated-only'
    }
    const result = await checks.run('review', ctx)
    assert.equal(result.status, 'passed')
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('maintenance · disclose only bounded failure names, not raw test output, secrets or diagnostics', async t => {
  const { root } = checkout(t, [
    "test('known failed assertion', () => { console.error('secret=simulated-only'); throw Error('untrusted-stack') })",
    "test('password: simulated-only', () => assert.fail('arbitrary-data'))",
    "test('动态' + process.cwd(), () => assert.fail('simulated-only'))",
    "test('works', () => assert.ok(true))",
  ].join('\n'))
  const result = await new ProjectChecks({ root, ...allowed }).run('review', ctx)
  assert.equal(result.status, 'failed')
  assert.equal(result.failed, 3)
  assert.equal(result.passed, 1)
  assert.equal(result.failedTests[0], 'known failed assertion')
  assert.equal(result.failures?.[0].file, 'tests/review-materials.test.ts')
  assert.equal(result.failures?.[0].line, 3)
  assert.equal(result.failures?.[1].code, 'ERR_ASSERTION')
  assert.deepEqual(result.failedTests.slice(1), ['测试用例 #2', '测试用例 #3'])
  assert.equal(result.evidence?.exitCode, 1)
  assert.ok(result.evidence!.stderrBytes > 0)
  const wire = JSON.stringify(result)
  for (const needle of ['simulated-only', 'untrusted-stack', 'arbitrary-data', 'maxfo-checks-', 'password']) {
    assert.equal(wire.includes(needle), false)
  }
})

test('maintenance · cancellation, timeout and revocation stop a running test and never report a pass', async t => {
  const { root } = checkout(t, pending)
  const checks = new ProjectChecks({ root, ...allowed, timeoutMs: 150 })
  const early = AbortSignal.abort()
  assert.equal((await checks.run('review', { ...ctx, signal: early })).evidence, undefined)
  const expired = await checks.run('review', ctx)
  assert.equal(expired.status, 'timeout')
  assert.ok(expired.evidence)
  const interrupt = new AbortController()
  const job = checks.run('review', { ...ctx, signal: interrupt.signal })
  assert.equal((await checks.run('review', ctx)).status, 'unavailable')
  interrupt.abort()
  assert.equal((await job).status, 'cancelled')
  const restricted = new ProjectChecks({ root, authorize: request => request.stage === 'start' })
  const revoked = await restricted.run('review', ctx)
  assert.equal(revoked.status, 'denied')
  assert.ok(revoked.evidence)
  assert.equal(revoked.passed, 0)
  assert.deepEqual(revoked.failedTests, [])
})

test('maintenance · zero actual tests and revoked result access cannot produce a pass', async t => {
  const { root } = checkout(t, "test.skip('pending verification', () => assert.fail())")
  const skipped = await new ProjectChecks({ root, ...allowed }).run('review', ctx)
  assert.equal(skipped.status, 'unavailable')
  assert.equal(skipped.skipped, 1)
  assert.equal(skipped.passed, 0)
  const privateRun = checkout(t, "test('internal known failure', () => assert.fail())")
  const withheld = await new ProjectChecks({
    root: privateRun.root,
    authorize: grant => grant.stage !== 'return'
  }).run('review', ctx)
  assert.equal(withheld.status, 'denied')
  assert.equal(withheld.evidence?.exitCode, 1)
  assert.equal(withheld.failures, undefined)
  assert.deepEqual(withheld.failedTests, [])
  assert.ok(!JSON.stringify(withheld).includes('internal known failure'))
})

test('maintenance · ToolManager approves the exact fixed suite, reuses the real receipt and never runs extra arguments', async t => {
  const { root } = checkout(t)
  let starts = 0
  const checks = new ProjectChecks({
    root, authorize: grant => {
      if (grant.stage === 'start') starts++
      return grant.suite === 'review' && grant.taskId === ctx.taskId && grant.actorId === ctx.actorId
    }
  })
  const store = new SqliteStore()
  t.after(() => store.close())
  const tools = new ToolManager(store, allowed)
  const ref = tools.register(checks.tool())
  const context = { taskId: ctx.taskId, actorId: ctx.actorId, runId: 'run', main: true }
  const call = { id: 'check-1', ref, args: { suite: 'review' } }
  for (const args of [{ suite: 'review', path: '..' }, { suite: 'kernel' }, { suite: 'review', command: 'node' }]) {
    assert.equal((await tools.execute(context, { id: JSON.stringify(args), ref, args })).status, 'blocked')
  }
  const request = await tools.execute(context, call)
  assert.equal(request.status, 'approval')
  assert.equal(starts, 0)
  tools.approve(context, request.id, { digest: request.digest })
  const actual = await tools.execute(context, call)
  assert.equal(actual.status, 'succeeded')
  assert.equal((actual.output as CheckResult).status, 'passed')
  assert.equal((actual.output as CheckResult).evidence?.runId, actual.receipt)
  assert.equal((await tools.execute(context, call)).receipt, actual.receipt)
  assert.equal(starts, 1)
})
