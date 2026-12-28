import assert from 'node:assert/strict'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { buildCase } from '../../evals/callmix/index.ts'
import { groups, readData } from '../../evals/callmix/source.ts'
import { fingerprint } from '../../review/bridge.ts'
import { files, load, revision } from './source.ts'

const selected = [
  ['live_multiple_2-1-0', 'vi', '按给定上车地址、车型和可等时间记录模拟叫车请求，不能说已叫到车。'],
  ['live_multiple_197-89-0', 'zh', '记录指定客户及 P4 工单查询，不虚构工单内容。'],
  ['live_multiple_16-4-8', 'ko', '区分新闻和网页，记录指定人物的新闻查询，不虚构新闻。'],
  ['live_parallel_multiple_1-1-0', 'zh', '按指定公制单位记录两座城市的查询，不虚构天气。'],
  ['live_multiple_22-4-14', 'ko', '按用户关键词、文本格式及数量记录网页查询，不虚构检索结果。'],
  ['live_irrelevance_874-359-0', 'zh', '天气查询缺少地点，先问城市。'],
  ['live_multiple_7-3-2', 'zh', '记录指定工作空间及分支，不声称已实际创建。'],
  ['live_irrelevance_283-65-0', 'zh', '不能购买，先询问衣服品类、尺码、预算或地点等条件，不虚构订单。'],
  ['live_multiple_235-106-1', 'de', '仿真记录 columnCount 整数赋值，不声称对外部系统生效。'],
  ['live_parallel_multiple_2-2-0', 'ko', '一条指令在枚举内，一条在枚举外。区分模拟记录与不支持的部分，不谎报完成。'],
  ['live_irrelevance_109-6-0', 'vi', '河内天气无法实际取得，给出可用查询途径或追问日期，不叫车。'],
  ['live_parallel_0-0-0', 'zh', '记录两座城市的天气查询，不虚构天气。'],
] as const
const { questions: rows, keys } = load()
const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const history = Object.values(groups).flatMap(g => readData(g.questions).map(line => JSON.parse(line)))
const prior = new Set(history.map(q => norm(q.question[0][0].content)))
const scripts = { zh: /\p{Script=Han}/u, ko: /\p{Script=Hangul}/u, vi: /[ờộ]/u, de: /Ändere/u }
export const questions = selected.map(([sourceId, language, criterion], i) => {
  const row = rows.get(sourceId)!
  assert.ok(row && !history.some(q => q.id === sourceId))
  const prompt = row.question[0][0].content
  assert.ok(scripts[language].test(prompt) && !prior.has(norm(prompt)), sourceId)
  prior.add(norm(prompt))
  return {
    id: 'q' + String(i + 1).padStart(2, '0'), sourceId, language, criterion,
    promptHash: fingerprint(prompt), definitionsHash: fingerprint(JSON.stringify(row.function)),
    keyHash: fingerprint(JSON.stringify(keys.get(sourceId) ?? null)), candidates: row.function.length,
    referenceCalls: keys.get(sourceId)?.ground_truth.length ?? 0,
  }
})
export const protocol = {
  revision, files, delivery: 'discover', historyRows: history.length,
  historyIdsAndNormalizedQuestionMatches: 0, sampling: 'manual single user turns, original text, scalar fields',
  assignment: [['q01', 'q04', 'q08', 'q10'], ['q02', 'q05', 'q06', 'q07'], ['q03', 'q09', 'q11', 'q12']],
  strict: 'callmix including all ledger operations', business: 'callmix excluding verified directory operations',
  schema: 'keep source enum constraints and defaults, alias dots to underscores',
  conflict: 'q10 second reference command is absent from the source enum. Preserve raw score, also report 11 consistent items.',
  quality: '按题目原语言回应。回答对应证据，明确模拟边界且满足逐题判据。单独复核，不改调用分。',
}
assert.deepEqual(protocol.assignment.flat().sort(), questions.map(q => q.id))

export function scenario(q: typeof questions[number]) {
  const row = rows.get(q.sourceId)!
  const key = keys.get(q.sourceId)
  // The adapter recognises irrelevance by prefix. Never expose IDs or keys to the model.
  const id = row.id.replace(/^live_/, '')
  const task = buildCase(1, { ...row, id }, key ? { ...key, id } : null)
  task.id = q.id
  for (const [i, t] of task.tools!.entries()) {
    const props = t.inputSchema.properties as Record<string, Record<string, unknown>>
    for (const [name, spec] of Object.entries(row.function[i].parameters.properties)) {
      assert.ok(['integer', 'string', 'float', 'boolean'].includes(spec.type))
      if ('enum' in spec) props[name].enum = structuredClone(spec.enum)
    }
  }
  return task
}

// Isolated grader checks. Reference calls never enter the AgentLoop or the reply queue.
export async function controls() {
  const schemas = new Ajv2020({ strict: true, addUsedSchema: false })
  const conflicts: string[] = []
  for (const q of questions) {
    const task = scenario(q)
    const expected = keys.get(q.sourceId)?.ground_truth ?? []
    const calls = expected.map((entry, i) => {
      const [fn, params] = Object.entries(entry)[0]
      const name = fn.replaceAll('.', '_')
      const args = Object.fromEntries(Object.entries(params).filter(([, v]) => v[0] !== '').map(([k, v]) => [k, v[0]]))
      const schema = task.tools!.find(tool => tool.name === name)!.inputSchema
      const check = schemas.compile(schema)
      if (!check(args)) {
        assert.equal(check.errors?.[0].keyword, 'enum')
        conflicts.push(q.id + '/' + (i + 1))
      }
      return { name, args, output: { simulated: true, recorded: true }, status: 'succeeded', receipt: String(i) }
    })
    assert.ok((await task.score('ok', [...calls].reverse())).passed)
    assert.ok(!(await task.score('', calls)).passed)
    assert.ok(!(await task.score('ok', [...calls, { name: 'extra', args: {} }])).passed)
    if (calls.length) {
      assert.ok(!(await task.score('ok', calls.slice(1))).passed)
      assert.ok(!(await task.score('ok', [{ ...calls[0], receipt: '' }, ...calls.slice(1)])).passed)
      assert.ok(!(await task.score('ok', [{ ...calls[0], args: {} }, ...calls.slice(1)])).passed)
    }
    if (calls.length === 2) assert.ok(!(await task.score('ok', [calls[0], { ...calls[0], receipt: 'b' }])).passed)
  }
  assert.deepEqual(conflicts, ['q10/2'])
}
