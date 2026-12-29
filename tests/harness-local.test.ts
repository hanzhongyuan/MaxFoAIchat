import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { HarnessDesk } from '../src/host/harness-local.ts'
import type { HarnessView, HarnessSource } from '../src/shared/harness-parts.ts'

const name = 'recommendationScore'
const candidate = {
  name, file: '我的评分.ts',
  source: 'export function recommendationScore(a:number,b:number) { return a+b ? a/(a+b) : null }',
}

function restart(home: string, restore = false) {
  const script = `
    import { HarnessDesk } from './src/host/harness-local.ts'
    const desk = new HarnessDesk(process.argv[1])
    await desk.start()
    const { recommendationScore } = await import('./src/harness/skills/index.ts')
    const name = 'recommendationScore'
    const current = await desk.view()
    const next = process.argv[2] === 'restore' ? await desk.command('harness.restore',{ name }) : current
    console.log(JSON.stringify({ score: recommendationScore(1,1,0), record: current.history[0],
      row: next.rows.find(r=>r.name===name), operations: next.history.map(r=>r.action) }))`
  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script, home, restore ? 'restore' : ''], {
    cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8', windowsHide: true, timeout: 60_000,
    env: { ...process.env, MAXFO_HARNESS_DIR: '' },
  })
  assert.ifError(proc.error)
  assert.equal(proc.status, 0, proc.stderr)
  return JSON.parse(proc.stdout)
}

test('界面试运行、失败记录、下次启动、还原及再次启动使用同一套真实数据集', async () => {
  using temp = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), 'parts-ui-'))
  const desk = new HarnessDesk(temp.path)
  const source = async (kind: string) => await desk.command('harness.source', { name, kind }) as HarnessSource
  assert.match((await source('dataset')).source, /未评分/)
  assert.match((await source('template')).source, /export default/)
  assert.match((await source('active')).source, /builtinRecommendationScore/)
  const test = await desk.command('harness.test', candidate) as HarnessView
  assert.equal(test.history[0].ok, true)
  assert.equal(test.rows.find(row => row.name === name)?.pending, undefined)
  const chosen = await desk.command('harness.install', candidate) as HarnessView
  assert.equal(chosen.history[0].ok, true)
  assert.equal(chosen.rows.find(row => row.name === name)?.active, undefined)
  assert.deepEqual(await source('pending'), { file: candidate.file, source: candidate.source })
  const rejected = await desk.command('harness.install', { ...candidate, source: 'export const recommendationScore = ()=>null' }) as HarnessView
  assert.equal(rejected.history[0].ok, false)
  assert.equal(rejected.history[0].passed.length, 1)
  assert.equal((await source('pending')).source, candidate.source)
  const active = restart(temp.path, true)
  assert.equal(active.score, 0.5)
  assert.equal(active.row.active.file, candidate.file)
  assert.equal(active.row.pending, null)
  assert.equal(active.record.ok, true)
  assert.equal(active.record.action, 'startup')
  const builtin = restart(temp.path)
  assert.equal(builtin.score, 1 / 3)
  assert.equal(builtin.row.active, undefined)
  assert.equal(builtin.row.pending, undefined)
  assert.deepEqual(builtin.operations, ['restore', 'startup', 'install', 'install', 'test'])
})

test('启动前替换文件被改写时仍能进入内置设置，保留复测失败记录', async () => {
  using temp = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), 'parts-version-'))
  const desk = new HarnessDesk(temp.path)
  const staged = await desk.command('harness.install', candidate) as HarnessView
  const revision = staged.history[0].revision!
  const path = join(temp.path, 'harness', 'files', revision, name + '.ts')
  assert.equal(readFileSync(path, 'utf8'), candidate.source)
  writeFileSync(path, 'export const recommendationScore = () => 55')
  const view = restart(temp.path)
  assert.equal(view.score, 1 / 3)
  assert.equal(view.record.ok, false)
  assert.equal(view.record.file, candidate.file)
  assert.equal(view.row.blocked, true)
  assert.equal(view.row.pending.revision, revision)
  const fixed = await desk.command('harness.install', candidate) as HarnessView
  assert.equal(fixed.history[0].ok, true)
  assert.equal(readFileSync(path, 'utf8'), candidate.source)
  assert.equal(restart(temp.path).score, 0.5)
})
