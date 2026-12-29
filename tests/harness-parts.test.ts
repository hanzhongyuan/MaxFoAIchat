import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { harnessParts } from '../src/harness/parts/index.ts'
import * as catalog from '../src/host/harness-catalog.ts'

const root = resolve(import.meta.dirname, '..')
function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'MaxFo 单文件-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function run(dir: string, args: string[], ok = true) {
  const result = spawnSync(process.execPath, args, {
    cwd: root, windowsHide: true, timeout: 60_000, encoding: 'utf8',
    env: { ...process.env, MAXFO_HARNESS_DIR: dir },
  })
  assert.ifError(result.error)
  assert.equal(result.status === 0, ok, result.stderr || result.stdout)
  return result.stdout + result.stderr
}

const start = `import { parts } from './src/host/harness-parts.ts'
  import { SqliteStore } from './src/kernel/store/index.ts'
  const { readyTasks } = await import('./src/app/automation/scheduling.ts')
  const tasks = ['普通','【加急】报告','还未就绪'].map((title, n) => ({id:String(n),status:'assigned',title}))
  const queue = readyTasks({tasks},tasks.map((r,n)=>({...r,status:'CONFIRMED',admitted:n<2})), 'scan')
  const db = new SqliteStore()
  const loop = new parts.AgentLoop(db, { authorize:()=>true, model:()=>({kind:'answer',text:'完成'}) })
  const answer = await loop.run({id:'example',actorId:'editor',prompt:'工作'})
  console.log([queue.map(t=>t.id).join(''), parts.recommendationScore(1,1,0),
    loop.guard.custom ?? 'default',answer.text].join('|'))
  db.close()`
const execute = ['--input-type=module', '-e', start]

test('内置清单、实际入口与每个部件的测试数据集一一对应', () => {
  assert.deepEqual(harnessParts().map(row => row.name).sort(), Object.keys(catalog).sort())
  const result = run('', ['src/host/test-harness.ts', '--report'])
  const { passed } = JSON.parse(result.split('HARNESS_REPORT ')[1])
  assert.deepEqual(Object.keys(passed).sort(), Object.keys(catalog).sort())
  for (const { name } of harnessParts()) assert.ok(passed[name].count >= 2, name)
})

test('源文件生成器覆盖全部契约，生成的组合实际通过试运行且不覆盖用户代码', t => {
  const dir = directory(t)
  run(dir, ['scripts/harness-init.ts', dir])
  const file = join(dir, 'LoopGuard.ts')
  const custom = 'export default Base => class extends Base { custom = "new guard" }'
  writeFileSync(file, custom)
  run(dir, ['scripts/harness-init.ts', dir, 'LoopGuard'])
  assert.equal(readFileSync(file, 'utf8'), custom)
  assert.match(run(dir, execute), /01\|0\.3333333333333333\|new guard\|完成/)
})

test('独立文件与继承工厂同时改变真实项目调度和经验评分，移除后恢复默认', t => {
  const dir = directory(t)
  for (const file of ['orderReadyTasks.mjs', 'recommendationScore.ts', 'MemoryManager.ts']) {
    writeFileSync(join(dir, file), readFileSync(join(root, 'examples/harness', file)))
  }
  assert.match(run(dir, execute), /10\|0\.5\|default\|完成/)
  unlinkSync(join(dir, 'orderReadyTasks.mjs'))
  assert.match(run(dir, execute), /01\|0\.5\|default\|完成/)
})

test('接口正确但行为错误时阻止整批启用，修正源码后重新测试', t => {
  const dir = directory(t)
  const file = join(dir, 'orderReadyTasks.mjs')
  writeFileSync(file, 'export function orderReadyTasks() { return [] }')
  writeFileSync(join(dir, 'LoopGuard.mts'), 'export default Base => class extends Base { custom = "trial" }')
  const failure = run(dir, execute, false)
  assert.match(failure, /orderReadyTasks.*同期限/)
  assert.doesNotMatch(failure, /trial\|完成/)
  writeFileSync(file, 'export default original => original')
  assert.match(run(dir, execute), /trial\|完成/)
  writeFileSync(file, 'export default () => () => null')
  assert.match(run(dir, execute, false), /orderReadyTasks.*空队列/)
})

test('未知、重名、错误导出和缺少静态方法的文件均不能启用', t => {
  const dir = directory(t)
  const filename = join(dir, 'AgentLoop.ts')
  const check = ['src/host/test-harness.ts']
  writeFileSync(filename, 'export const unknown = 1')
  assert.match(run(dir, check, false), /AgentLoop\.ts/)
  writeFileSync(filename, 'export default Base => class extends Base { static snapshot = null }')
  assert.match(run(dir, check, false), /AgentLoop.*snapshot/)
  writeFileSync(join(dir, 'AgentLoop.mjs'), 'export default Base => Base')
  assert.match(run(dir, check, false), /重复/)
  unlinkSync(filename)
  writeFileSync(join(dir, 'AgentLop.ts'), 'export default Base => Base')
  assert.match(run(dir, check, false), /未识别.*AgentLop/)
})
