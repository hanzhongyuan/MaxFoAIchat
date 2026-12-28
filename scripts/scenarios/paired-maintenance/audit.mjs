// Read a saved run without evaluating any code from its snapshot or running tests.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'

const [id] = process.argv.slice(2)
assert.match(id ?? '', /^run-[a-zA-Z0-9]{6}$/)
const root = resolve(import.meta.dirname, '../../..')
const dir = join(root, 'artifacts/verification/paired-maintenance', id)
const read = name => readFileSync(join(dir, name))
const sha = data => createHash('sha256').update(data).digest('hex')
const digest = data => sha(JSON.stringify(data))
const report = JSON.parse(read('report.json'))
assert.equal(report.runner, sha(readFileSync(join(import.meta.dirname, 'run.mjs'))))
const archive = read('snapshot.json.gz')
assert.equal(sha(archive), report.source.sha256)
const { bytes, inputs } = JSON.parse(gunzipSync(archive))
assert.deepEqual(report.inputs, inputs.map(({ patch, ...input }) => input))
const manifest = Object.fromEntries(Object.keys(bytes).sort().map(k => [k, sha(Buffer.from(bytes[k], 'base64'))]))
assert.deepEqual(manifest, report.manifest)
assert.deepEqual(report.pairs.map(p => p.label), ['rulingcarry-revisionDecision', 'rulingcarry-original',
  'rulingcarry-extended', 'multifix-original', 'multifix-extended'])
for (const [label, pair] of report.pairs.map(p => [p.label, p])) {
  assert.deepEqual(JSON.parse(read(label + '.json')), pair)
  const { patch, review, tests } = inputs.find(i => i.review.suite === pair.plan.suite)
  const original = label.endsWith('-original')
  const bound = original ? review.before : review.after[0]
  const expected = { ...manifest }
  const data = Buffer.from(bytes[tests.test], 'base64')
  assert.equal(sha(data.subarray(tests.prefixBytes)), tests.addedSha256)
  if (original) expected[tests.test] = sha(data.subarray(0, tests.prefixBytes))
  const rows = original ? tests.original : tests.identities
  assert.equal(digest([bound.projectId, pair.plan.suite, rows]), bound.revision)
  for (const [name,, version] of rows) assert.equal(expected[name], version)
  assert.deepEqual(pair.plan.files, bound.files)
  const target = Buffer.from(bytes[patch.path], 'base64').toString()
  const fragments = target.split(patch.after)
  assert.equal(fragments.length, 2)
  assert.equal(sha(fragments.join(patch.before)), patch.sha256)
  assert.equal(sha(target), patch.nextSha256)
  assert.equal(review.items[0].digest, patch.digest)
  for (const side of ['before', 'after']) {
    const result = pair[side]
    expected[patch.path] = side === 'before' ? patch.sha256 : patch.nextSha256
    assert.equal(expected[patch.path], result.target)
    assert.equal(digest(expected), result.input)
    const stdout = read(label + '-' + side + '.tap')
    assert.equal(sha(stdout), result.stdout.sha256)
    assert.equal(sha(read(label + '-' + side + '.stderr')), result.stderr.sha256)
    const seen = Array.from(stdout.toString().matchAll(/^(not )?ok (\d+) - (.+)$/gm),
      ([, fail, number, name]) => ({ number: Number(number), name, pass: !fail }))
    assert.deepEqual(seen, result.rows)
    assert.equal(seen.length, label.endsWith('-revisionDecision') ? 1 : bound.total)
    assert.equal(seen.length, result.total)
    assert.equal(seen.filter(t => t.pass).length, result.passed)
    assert.deepEqual(seen.filter(t => !t.pass).map(t => t.name), result.failed)
    assert.equal(result.failed.length > 0, side === 'before')
    assert.equal(result.exitCode, side === 'before' ? 1 : 0)
  }
  assert.deepEqual(pair.before.rows.map(t => t.name), pair.after.rows.map(t => t.name))
  console.log(label, pair.before.passed, '->', pair.after.passed, '/', pair.after.total)
}
console.log('Verified', Object.keys(manifest).length, 'inputs. report.json SHA-256', sha(read('report.json')))
