// Retrospective, local comparison. Never run a repair or alter an archived verdict.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { ProjectChecks } from '../../../src/app/maintenance/checks.ts'
import { verifyRepair } from '../../review/verify.ts'

const root = realpathSync.native(resolve(import.meta.dirname, '../../..'))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const hashJson = value => sha(JSON.stringify(value))
const cases = [
  ['fix-rulingcarry-9OPS4Q', 'src/app/automation/governance.ts', '群主调整项目目标并撤下旧安排'],
  ['fix-multifix-ZZHH5h', 'src/host/learning.ts', '第二版已被纠错，迟到的第一版和第二版验收'],
]
const directory = join(root, 'artifacts/verification/paired-maintenance')
mkdirSync(directory, { recursive: true })
assert.equal(realpathSync.native(directory), directory)
const out = mkdtempSync(join(directory, 'run-'))
const save = (name, data) => {
  const path = join(out, name)
  writeFileSync(path, data, { flag: 'wx' })
  return { path, bytes: data.length, sha256: sha(data) }
}
const json = (name, data) => save(name, Buffer.from(JSON.stringify(data, null, 2) + '\n'))
console.log(out)

function list(base, name) {
  return readdirSync(join(base, name), { withFileTypes: true }).flatMap(entry => {
    const path = name ? name + '/' + entry.name : entry.name
    assert.ok(entry.isDirectory() || entry.isFile(), 'Unexpected link or special file ' + path)
    return entry.isDirectory() ? list(base, path) : [path]
  }).sort()
}
const hashes = files => Object.fromEntries([...files].sort(([a], [b]) => a < b ? -1 : 1)
  .map(([name, bytes]) => [name, sha(bytes)]))
const snapshot = (base, paths) => new Map(paths.map(path => [path, readFileSync(join(base, path))]))

function inspect([name, target, boundary]) {
  const dir = join(root, 'artifacts/review', name)
  const archive = hashes(snapshot(dir, list(dir, '')))
  // The existing immutable ledger verifier checks approval digest, original, candidate,
  // answer, local delivery, workspace receipt and the identity of the live target.
  const review = verifyRepair(root, name)
  assert.equal(review.state, 'testsChanged', review.problem)
  assert.equal(review.items.length, 1)
  assert.equal(review.after.length, 1)
  const [item] = review.items
  const [after] = review.after
  const read = filename => JSON.parse(readFileSync(join(dir, filename), 'utf8'))
  const [patch] = read('pending.json')
  assert.equal(item.state, 'committed')
  assert.equal(item.current, 'match')
  assert.equal(item.path, target)
  assert.equal(item.digest, patch.digest)
  assert.equal(after.sameTests, false)
  assert.equal(after.sameSources, true)
  assert.equal(after.total, review.before.total + 1)
  const plan = new ProjectChecks({ root }).plan(review.suite)
  assert.equal(plan.projectId, after.projectId)
  assert.equal(plan.projectId, review.before.projectId)
  assert.equal(plan.revision, after.revision)
  assert.deepEqual(plan.files, after.files)
  assert.deepEqual(plan.files, review.before.files)
  const expected = read('before.json').failedTests

  // Confirm the exact old test revision by recomputing the original binding, including
  // file identities. No original test is opened for writing. Only the last case is new.
  const identities = plan.files.map(file => {
    const path = join(root, file)
    const stat = lstatSync(path, { bigint: true })
    return [file, [stat.dev, stat.ino, stat.birthtimeNs].join(':'), sha(readFileSync(path))]
  })
  const revision = rows => hashJson([plan.projectId, plan.suite, rows])
  assert.equal(revision(identities), after.revision)
  const test = plan.files[0]
  const data = readFileSync(join(root, test))
  const offset = data.lastIndexOf("\ntest('")
  assert.ok(offset > 0)
  const prefix = data.subarray(0, offset)
  const added = data.subarray(offset)
  const title = /^\ntest\('([^']+)'/.exec(added.toString())[1]
  assert.ok(title.startsWith(boundary))
  const original = structuredClone(identities)
  original[0][2] = sha(prefix)
  assert.equal(revision(original), review.before.revision)
  const tests = { identities, original, test, prefixBytes: offset, title, addedSha256: sha(added) }
  return { review, dir, archive, patch, tests, expected }
}

function replaceOnce(data, before, after) {
  const start = data.indexOf(before)
  assert.ok(before.length && start >= 0 && data.indexOf(before, start + 1) === -1)
  return Buffer.concat([data.subarray(0, start), Buffer.from(after), data.subarray(start + Buffer.byteLength(before))])
}

function parse(raw, total, code) {
  const rows = Array.from(raw.matchAll(/^(not )?ok (\d+) - (.+)$/gm),
    ([, fail, number, name]) => ({ number: Number(number), name, pass: !fail }))
  const failed = rows.filter(t => !t.pass).map(t => t.name)
  assert.equal(rows.length, total)
  assert.equal(new Set(rows.map(row => row.name)).size, total)
  rows.forEach((row, i) => assert.equal(row.number, i + 1))
  for (const [label, value] of Object.entries({ tests: total, pass: total - failed.length,
    fail: failed.length, skipped: 0, todo: 0, cancelled: 0 })) {
    const matches = [...raw.matchAll(new RegExp('^# ' + label + ' (\\d+)$', 'gm'))]
    assert.equal(matches.length, 1)
    assert.equal(Number(matches[0][1]), value)
  }
  assert.equal(code, failed.length ? 1 : 0)
  assert.equal([...raw.matchAll(/^\s*code: ['"]?ERR_ASSERTION['"]?$/gm)].length, failed.length)
  return { passed: total - failed.length, total, failed, rows }
}

function pair(inputs, frozen, edition, focus = false) {
  const { review, patch, tests } = inputs
  const suite = review.suite
  const label = suite + '-' + (focus ? 'revisionDecision' : edition)
  const total = focus ? 1 : (edition === 'original' ? review.before : review.after[0]).total
  const files = new Map(frozen)
  if (edition === 'original') files.set(tests.test, files.get(tests.test).subarray(0, tests.prefixBytes))
  for (const [name,, version] of tests[edition === 'original' ? 'original' : 'identities']) {
    assert.equal(sha(files.get(name)), version)
  }
  const current = files.get(patch.path)
  assert.equal(sha(current), patch.nextSha256)
  const old = replaceOnce(current, patch.after, patch.before)
  assert.equal(sha(old), patch.sha256)
  assert.ok(replaceOnce(old, patch.before, patch.after).equals(current))

  // Use the same physical checkout for both executions to preserve ProjectChecks
  // identity. Every comparison gets a separate disposable directory.
  const copy = mkdtempDisposableSync(join(out, 'w-'))
  const cwd = copy.path
  try {
    files.set(patch.path, old)
    for (const [file, bytes] of files) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true })
      writeFileSync(join(cwd, file), bytes, { flag: 'wx' })
    }
    const checks = new ProjectChecks({ root: cwd })
    const plan = checks.plan(suite)
    const args = ['--test', '--test-isolation=none', '--test-concurrency=1', '--test-reporter=tap',
      ...(focus ? ['--test-name-pattern=^revisionDecision '] : []), ...plan.files]
    const env = { TEMP: cwd, TMP: cwd, TMPDIR: cwd, NO_COLOR: '1', SystemRoot: process.env.SystemRoot }
    const check = () => {
      assert.deepEqual(checks.plan(suite), plan)
      const observed = hashes(snapshot(cwd, list(cwd, '')))
      assert.deepEqual(observed, hashes(files))
      return hashJson(observed)
    }
    const run = side => {
      const input = check()
      const startedAt = new Date().toISOString()
      const result = spawnSync(process.execPath, args, { cwd, env, windowsHide: true, timeout: 120000 })
      const finishedAt = new Date().toISOString()
      if (result.error) throw result.error
      const stdout = save(label + '-' + side + '.tap', result.stdout)
      const stderr = save(label + '-' + side + '.stderr', result.stderr)
      assert.equal(result.signal, null)
      assert.equal(check(), input)
      const tap = parse(result.stdout.toString(), total, result.status)
      console.log(label, side, tap.passed + '/' + total, tap.failed)
      return { startedAt, finishedAt, input, target: sha(files.get(patch.path)),
        exitCode: result.status, stdout, stderr, ...tap }
    }
    const before = run('before')
    files.set(patch.path, current)
    writeFileSync(join(cwd, patch.path), current)
    const after = run('after')
    assert.deepEqual(before.rows.map(t => t.name), after.rows.map(t => t.name))
    assert.ok(before.failed.length && !after.failed.length)
    if (focus) assert.match(before.failed[0], /^revisionDecision /)
    else assert.equal(after.rows.some(t => t.name === tests.title), edition === 'extended')
    const result = { label, cwd, plan, args, before, after }
    json(label + '.json', result)
    return result
  } finally {
    copy.remove()
  }
}

const inputs = cases.map(inspect)
const paths = [...list(root, 'src'), 'package.json', 'package-lock.json', 'scripts/scenarios/bilingual-weekly/case.ts',
  ...inputs.flatMap(i => i.review.before.files)]
const frozen = snapshot(root, paths)
const manifest = hashes(frozen)
const bytes = Object.fromEntries([...frozen].map(([file, data]) => [file, data.toString('base64')]))
const source = save('snapshot.json.gz', gzipSync(JSON.stringify({ bytes, inputs })))
const evidence = { root, out, node: process.version, executable: process.execPath, runner: sha(readFileSync(import.meta.filename)),
  source, manifest, inputs: inputs.map(({ patch, ...i }) => i), pairs: [] }
for (const input of inputs) {
  if (input.review.suite === 'rulingcarry') evidence.pairs.push(pair(input, frozen, 'extended', true))
  const original = pair(input, frozen, 'original')
  const extended = pair(input, frozen, 'extended')
  assert.deepEqual(original.before.rows.map(t => [t.name, t.pass]),
    extended.before.rows.filter(t => t.name !== input.tests.title).map(t => [t.name, t.pass]))
  if (input.review.suite === 'multifix') assert.deepEqual(original.before.failed, input.expected)
  else assert.ok(original.before.failed.includes(input.expected.find(t => t.startsWith('revisionDecision '))))
  evidence.pairs.push(original, extended)
}
assert.deepEqual(cases.map(inspect), inputs)
const live = hashes(snapshot(root, paths))
evidence.liveDifferencesAtEnd = paths.filter(file => manifest[file] !== live[file])
json('report.json', evidence)
console.log('Saved retrospective comparisons', join(out, 'report.json'))
