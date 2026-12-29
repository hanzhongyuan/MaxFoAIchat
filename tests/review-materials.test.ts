import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { reviewMaterials } from '../scripts/review/materials.ts'
import { reviewRoles } from '../src/app/defaults/index.ts'
import { sanitizeText } from '../src/harness/copies/guard.ts'

const repository = fileURLToPath(new URL('../', import.meta.url))
const roles = ['architecture', 'harness', 'product', 'verification']

test('only the four independently dispatched reviewers receive bounded, traceable source evidence', () => {
  assert.deepEqual(reviewRoles.filter(id => id !== 'synthesis'), roles)
  for (const role of roles) {
    const { text, files } = reviewMaterials(role)
    assert.ok(text.length >= 16_000 && text.length <= 24_000)
    assert.ok(files.length >= 4 && files.length <= 8)
    assert.equal(new Set(files.map(f => f.path)).size, files.length)
    assert.ok(files.some(f => f.path.startsWith('tests/')))
    assert.ok(files.some(f => f.path.startsWith('src/')))
    assert.equal(sanitizeText(text).status, 'complete')
    assert.equal(text.includes(repository), false)
    assert.match(text, /未覆盖/)
    for (const file of files) {
      assert.match(file.path, /^(?:src|ui|tests)\/[A-Za-z0-9_./-]+\.(?:ts|vue)$/)
      assert.ok(!file.path.includes('..'))
      const bytes = readFileSync(join(repository, file.path))
      assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'))
      assert.ok(text.includes(file.sha256))
      const rows = bytes.toString('utf8').replace(/^\uFEFF/u, '').split(/\r\n|[\r\n\u2028\u2029]/u)
      assert.ok(file.start >= 1 && file.end <= rows.length && file.end >= file.start)
      const expected = rows.slice(file.start - 1, file.end)
        .map((row, i) => file.path + ':' + (file.start + i) + ' ' + row)
      assert.deepEqual(text.split('\n').filter(line => line.startsWith(file.path + ':')), expected)
    }
  }
})

test('role lookup refuses arbitrary paths, inherited properties, summary-only and unassigned roles', () => {
  for (const value of ['', 'synthesis', 'assistant', 'harness ', 'ARCHITECTURE', '__proto__', 'constructor',
    '../README.md', 'tests/kernel-store.test.ts', 'src/host/config.ts', '/etc/passwd']) {
    assert.throws(() => reviewMaterials(value), /许可范围/)
  }
})

/** Clone the reviewed source and reader into a disposable tree. Never mutate a live source file. */
async function fixture(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(parent, 'maxfo-review-'))
  t.after(() => {
    assert.equal(dirname(resolve(root)), parent)
    assert.ok(basename(root).startsWith('maxfo-review-'))
    rmSync(root, { recursive: true, force: true })
  })
  const { files } = reviewMaterials('architecture')
  const reader = 'scripts/review/materials.ts'
  for (const path of [reader, 'src/harness/copies/guard.ts', 'src/harness/parts/index.ts', ...files.map(f => f.path)]) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    copyFileSync(join(repository, path), file)
  }
  const local = await import(pathToFileURL(join(root, reader)).href) as typeof import('../scripts/review/materials.ts')
  const collect = () => local.reviewMaterials('architecture')
  assert.deepEqual(collect().files, files)
  const path = join(root, files[0].path)
  const original = readFileSync(path)
  const blocked = () => assert.throws(collect, (err: Error) =>
    err.message.includes('许可范围') && !err.message.includes('never-release') && !err.message.includes(root))
  return { path, original, blocked, collect }
}

test('a secret or local profile path even outside the requested lines blocks the entire role', async t => {
  const { path, original, blocked, collect } = await fixture(t)
  const samples = [
    'const apiKey = "never-release"',
    'const Password =\n "never-release"',
    'Authorization: Bearer never-release',
    'const remote = "https://user:never-release@invalid.test/"',
    'C:\\\\Users\\\\never-release\\\\draft.txt',
    '/home/never-release/project',
    '%2FUsers%2Fnever-release',
    '-----BEGIN PRIVATE KEY-----',
    'forbidden\u0000binary',
  ]
  for (const sample of samples) {
    writeFileSync(path, Buffer.concat([original, Buffer.from('\n// ' + sample)]))
    blocked()
  }
  for (const invalid of [Buffer.alloc(0), Buffer.alloc(256 * 1024), Buffer.from([0xff]), Buffer.from('unrelated code'),
    Buffer.concat([original, original])]) {
    writeFileSync(path, invalid)
    blocked()
  }
  writeFileSync(path, original)
  assert.ok(collect().files.length)
})

test('the reader refuses a missing file, a hard-linked file and a linked directory', async t => {
  const { path, blocked, collect } = await fixture(t)
  const alternate = join(dirname(path), 'old')
  copyFileSync(path, alternate)
  unlinkSync(path)
  blocked()
  linkSync(alternate, path)
  blocked()
  unlinkSync(alternate)
  assert.ok(collect().files.length)
  const folder = dirname(path)
  const elsewhere = folder + '-real'
  mkdirSync(elsewhere)
  copyFileSync(path, join(elsewhere, basename(path)))
  unlinkSync(path)
  rmdirSync(folder)
  try {
    symlinkSync(elsewhere, folder, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('此环境禁止创建目录联接，另测将目录替换为普通文件。目录联接仍需在支持的环境核验。')
    writeFileSync(folder, 'not a directory')
  }
  blocked()
})
