import { HarnessPartError, harnessParts, harnessRevision, type TestReport } from '../harness/parts/index.ts'
import { datasetPath } from './harness-datasets.ts'

// The host launches this program before loading its first component. Developer
// checks and activation run the very same cases, with no account or live models.
const report = process.argv.includes('--report')
const list = process.argv.includes('--list')
const all = process.argv.includes('--all')
const target = process.argv.indexOf('--part')
const required = target < 0 ? undefined : process.argv[target + 1]
const passed: TestReport['passed'] = {}
let stage = '准备部件'
let nameUnderTest: string | undefined
let failed: string | undefined
let completed: string[] = []
delete process.env.MAXFO_VECTORS_FILE
if (list) delete process.env.MAXFO_HARNESS_DIR

try {
  const { parts } = await import('./harness-parts.ts')
  const entries = harnessParts().sort((a, b) => a.name.localeCompare(b.name))
  const configured = entries.some(p => p.file)
  if (entries.length !== Object.keys(parts).length) throw new HarnessPartError('Harness 部件清单与实际加载项不符。')
  for (const { name, file, kind } of entries) {
    if (!Object.hasOwn(parts, name)) throw new HarnessPartError('Harness 清单缺少 ' + name)
    const path = await datasetPath(name)
    if (list) {
      console.log(name + '  ' + kind + '  ' + path)
      continue
    }
    if (!all && (configured || required) && !file && name !== required) continue
    nameUnderTest = name
    failed = undefined
    completed = []
    stage = name + ' 的测试数据集'
    const { cases } = await import(path)
    const tests = Object.entries(cases)
    if (tests.length < 2) throw new Error('缺少测试用例')
    for (const [title, run] of tests) {
      stage = name + '「' + title + '」'
      failed = title
      if (typeof run !== 'function') throw new Error('无效的测试用例')
      await run()
      completed.push(title)
    }
    passed[name] = { count: tests.length, titles: completed, file, revision: harnessRevision(name) }
    if (!report) console.log('通过  ' + (file ?? name) + '  ' + tests.length + ' 项')
  }
  if (report) console.log('HARNESS_REPORT ' + JSON.stringify({ passed }))
  else if (!list) console.log('通过 ' + Object.keys(passed).length + ' 个部件，共 ' +
    Object.values(passed).reduce((sum, p) => sum + p.count, 0) + ' 项测试。')
} catch (error) {
  const message = error instanceof HarnessPartError ? error.message : 'Harness 测试未通过，' + stage
  if (report) console.log('HARNESS_REPORT ' + JSON.stringify({ error: message, passed, name: nameUnderTest, failed, completed }))
  else {
    console.error(message)
    if (!(error instanceof HarnessPartError)) console.error(error)
  }
  process.exitCode = 1
}
