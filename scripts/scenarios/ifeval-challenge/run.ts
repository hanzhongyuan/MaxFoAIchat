import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { runEvaluation } from '../../evals/engine.ts'
import { createQueue } from '../../evals/queue.ts'
import { cacheFile, verifiedSamples, type Sample } from '../../evals/ifeval/data.ts'
import { strictScore } from '../../evals/ifeval/score.ts'
import { writeNew } from '../../review/bridge.ts'
import { load, source } from './data.ts'

const root = resolve(import.meta.dirname, '../../..')
const output = join(root, 'artifacts/ifeval-challenge')
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''))
const name = (i: number) => String(i + 1).padStart(4, '0')

function registration(samples: Sample[]) {
  const prior = join(root, 'artifacts/evals')
  const history = readdirSync(prior).filter(d => d.startsWith('ifeval-')).map(d => {
    const file = join(prior, d, 'summary.json')
    const keys = read(file).cases.map(({ id }: { id: string }) => Number(id.slice(7)))
    return { run: d, digest: hash(file), keys }
  })
  const excluded = new Set([...verifiedSamples(readFileSync(cacheFile, 'utf8')).map(s => s.key),
    ...history.flatMap(h => h.keys)])
  const cases = samples.map((sample, index) => {
    assert(!excluded.has(sample.key))
    assert(sample.instruction_id_list.length >= 2)
    strictScore(sample, '') // Validate all rule IDs before any request can be issued.
    return { number: index + 1, key: sample.key, pair: Math.floor(index / 2) + 1,
      conditions: sample.instruction_id_list.length }
  })
  const tracked = ['scripts/evals/queue.ts', 'scripts/evals/engine.ts', 'scripts/evals/ifeval/score.ts',
    'scripts/scenarios/ifeval-challenge/data.ts', 'scripts/scenarios/ifeval-challenge/run.ts']
  return { source, history, cases, firstRepliesOnly: true, points: cases.reduce((n, c) => n + c.conditions, 0),
    hashes: Object.fromEntries(tracked.map(f => [f, hash(join(root, f))])) }
}

type CaseResult = Awaited<ReturnType<typeof runEvaluation>>
type Check = { id: string, passed: boolean, actual?: number }
function measure(sample: Sample, result: CaseResult, i: number) {
  const { turns, trace, answer, score } = result
  const incomplete = turns !== 1 || trace.length > 0 || !answer.trim() || !score.details
  const checks = (incomplete ? strictScore(sample, '') : score).details!.checks as Check[]
  const hits = checks.filter(c => c.passed).length
  const failures = checks.filter(c => !c.passed).map(c => c.id)
  assert.equal(checks.length, sample.instruction_id_list.length)
  return { number: i + 1, key: sample.key, turns, incomplete, passed: hits === checks.length,
    hits, conditions: checks.length, failures }
}
type Row = ReturnType<typeof measure>
function summary(rows: Row[]) {
  return { total: rows.length, passed: rows.filter(r => r.passed).length,
    hits: rows.reduce((s, r) => s + r.hits, 0), conditions: rows.reduce((s, r) => s + r.conditions, 0),
    turns: rows.reduce((s, r) => s + r.turns, 0), incomplete: rows.filter(r => r.incomplete).length }
}
function report(rows: Row[]) {
  const s = summary(rows)
  return [
    '# IFEval 英文复合指令追加题首测', '',
    `整题通过 ${s.passed}/${s.total}，单项条件通过 ${s.hits}/${s.conditions}，未完成 ${s.incomplete} 题。共 ${s.turns} 次软件模型请求。`,
    '', '原始编号及分组在派题前登记。每组由独立答题者接收两份 AgentLoop 请求，每题只接收一次答文。未完成题及其全部条件计零分。',
    '', '| 序号 | 原始编号 | 通过条件 | 整题 | 未通过规则 |', '| ---: | ---: | ---: | --- | --- |',
    ...rows.map(r => `| ${r.number} | ${r.key} | ${r.hits}/${r.conditions} | ${r.incomplete ? '未完成' : r.passed ? '通过' : '未通过'} | ${r.failures.join('、') || '无'} |`),
    '', '按现有严格评分器逐项计分，词频、词数等按原题规则判定。人工选题，未评价内容质量、事实或文体，不外推至完整题库。', '',
    `[Google Research 题库](${source.url}) · [数据卡与 Apache 2.0 许可](${source.card})`, ''
  ].join('\n')
}

async function run() {
  const samples = load()
  const plan = registration(samples)
  mkdirSync(output, { recursive: true })
  writeNew(join(output, 'plan.json'), { registeredAt: new Date().toISOString(), ...plan })
  const q = createQueue('ifeval', output)
  writeNew(join(output, 'run.json'), { directory: basename(q.directory), planHash: hash(join(output, 'plan.json')) })
  console.log(q.directory)
  const rows = await Promise.all(samples.map(async (sample, i) => {
    const id = 'ifeval-' + sample.key
    let requestedAt = '', receivedAt = ''
    const result = await runEvaluation('ifeval', {
      id, prompt: sample.prompt, score: answer => strictScore(sample, answer),
    }, async (packet, signal) => {
      if (requestedAt || packet.turn !== 1 || packet.tools.length > 0) throw new Error('仅接收首次纯文本答复')
      requestedAt = new Date().toISOString()
      const reply = await q.ask(i + 1, packet, signal)
      receivedAt = new Date().toISOString()
      if (!('answer' in reply)) throw new Error('仅接受文本')
      return reply
    })
    const title = name(i) + '-01.json'
    const requestHash = requestedAt ? hash(join(q.directory, 'requests', title)) : ''
    const answerHash = receivedAt ? hash(join(q.directory, 'answers', title)) : ''
    q.save(i + 1, { attempt: 1, requestedAt, receivedAt, requestHash, answerHash, ...result })
    return measure(sample, result, i)
  }))
  q.summarize({ ...summary(rows), rows }, report(rows))
  writeNew(join(output, 'README.md'), report(rows) +
    '\n[首测明细](artifacts/evals/' + basename(q.directory) + '/summary.json) · [派题前登记](plan.json)\n')
  console.log(summary(rows))
}

// Recheck the saved first responses locally, without generating any new model request.
function verify() {
  const samples = load()
  const { registeredAt, ...plan } = read(join(output, 'plan.json'))
  assert.deepEqual(plan, registration(samples))
  const run = read(join(output, 'run.json'))
  assert.match(run.directory, /^ifeval-[a-zA-Z0-9_-]{6}$/u)
  assert.equal(run.planHash, hash(join(output, 'plan.json')))
  const dir = join(output, 'artifacts/evals', run.directory)
  const rows = samples.map((sample, i) => {
    const result = read(join(dir, 'results', name(i) + '.json'))
    assert.equal(result.attempt, 1)
    assert.equal(result.id, 'ifeval-' + sample.key)
    const title = name(i) + '-01.json'
    const request = join(dir, 'requests', title)
    const answer = join(dir, 'answers', title)
    assert.equal(hash(request), result.requestHash)
    assert(registeredAt <= result.requestedAt)
    const requestData = read(request)
    assert.equal(requestData.id, result.id)
    assert.equal(requestData.turn, 1)
    assert.deepEqual(requestData.tools, [])
    assert.equal(requestData.messages.at(-1).content, sample.prompt)
    if (result.receivedAt) {
      assert(result.requestedAt <= result.receivedAt)
      assert.equal(hash(answer), result.answerHash)
      assert.deepEqual(read(answer), { answer: result.answer })
      assert.deepEqual(result.score, strictScore(sample, result.answer))
    } else assert.equal(result.score.passed, false)
    return measure(sample, result, i)
  })
  assert.deepEqual(read(join(dir, 'summary.json')), { ...summary(rows), rows })
  assert.equal(readFileSync(join(dir, 'summary.md'), 'utf8'), report(rows))
  console.log('复核完成', summary(rows))
}
if (import.meta.main) {
  if (process.argv[2] === 'run') await run()
  else if (process.argv[2] === 'verify') verify()
  else throw new Error('请指定 run 或 verify')
}
