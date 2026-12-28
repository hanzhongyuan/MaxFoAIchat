import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { runEvaluation, type EvalPacket, type EvalReply } from '../scripts/evals/engine.ts'
import { download } from '../scripts/evals/toolqa/download.ts'
import { buildCase, cases } from '../scripts/evals/toolqa/index.ts'
import { corpus, questions, verify, type Paper } from '../scripts/evals/toolqa/source.ts'

const question = {
  qid: 'fixture', question: 'Which method achieves the highest Quality score on Toys dataset for Sorting task?',
  answer: 'Winner',
}
const fields = { Task: 'Sorting', Material: 'Toys', Metric: 'Quality' }
const papers: Paper[] = [
  { doc_id: 'a1234567', n_ary_relations: [
    { ...fields, Method: 'Other', score: '9.9%' },
    { ...fields, Material: 'Outside_scope', Method: 'Unrelated', score: '88%' },
  ] },
  { doc_id: 'b1234567', n_ary_relations: [{ ...fields, Method: 'Winner', score: '10%' }] },
]

// Exercise the serialized interface with a deterministic test responder. It sees no grader state.
async function respond(packet: EvalPacket): Promise<EvalReply> {
  if (packet.turn === 1) {
    const prompt = packet.messages.find(m => m.role === 'user')!.content
    const [, metric, dataset, task] = /highest (.+) score on (.+) dataset for (.+) task/.exec(prompt)!
    return { calls: [{ name: 'find_papers', args: { metric, dataset, task } }] }
  }
  const outputs = packet.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content).output)
  if (packet.turn === 2) {
    return { calls: outputs[0].papers.map(({ paper }: { paper: string }) => ({ name: 'read_results', args: { paper } })) }
  }
  const scores: { method: string, score: string }[] = outputs.slice(1).flatMap(r => r.results)
  return { answer: scores.sort((a, b) => parseFloat(b.score) - parseFloat(a.score))[0].method }
}

test('ToolQA withholds the key and requires successful, complete evidence from this run', async () => {
  const scenario = buildCase(question, papers)
  const result = await runEvaluation('toolqa', scenario, async packet => {
    assert.doesNotMatch(JSON.stringify(packet), /Unrelated|Outside_scope/)
    if (packet.turn < 3) assert.doesNotMatch(JSON.stringify(packet), /Winner|Other/)
    return respond(packet)
  })
  assert.equal(result.turns, 3)
  assert.equal(result.score.passed, true)
  const { answer, trace } = result
  const [search, first, second] = trace
  for (const invalid of [
    [], [first, second], [first, search, second], [search, first, first],
    [search, first, { ...second, output: {} }], [search, first, { ...second, status: 'failed' }],
  ]) assert.equal((await scenario.score(answer, invalid)).passed, false)
  assert.equal((await scenario.score('Other', trace)).passed, false)
  assert.equal((await scenario.score(answer + ' or Other', trace)).passed, false)
  assert.equal((await buildCase(question, papers).score(answer, trace)).passed, false)
})

test('ToolQA only exposes matching read-only rows and refuses unsupported or inconsistent questions', async () => {
  const [search, read] = buildCase(question, papers).tools!
  const args = { paper: 'a1234567' }
  assert.deepEqual(await read.execute(args), { error: 'Use find_papers first' })
  const query = { metric: 'Quality', dataset: 'Toys', task: 'Sorting' }
  assert.deepEqual(await search.execute({ ...query, extra: true }), { papers: [] })
  await search.execute(query)
  assert.deepEqual(await read.execute({ paper: '../other' }), { error: 'Unknown paper ID' })
  const value = await read.execute(args) as { results: unknown[] }
  value.results.length = 0
  assert.deepEqual(await read.execute(args), { ...args, results: [{ method: 'Other', score: '9.9%' }] })
  assert.throws(() => buildCase({ ...question, answer: 'Other' }, papers), /evidence mismatch/)
  assert.throws(() => buildCase({ ...question, question: 'unsupported' }, papers), /Unsupported/)
  for (const file of [questions, corpus]) assert.throws(() => verify(file, new Uint8Array(file.bytes)))
})

test('ToolQA downloader checks range boundaries, size and file digest before caching', async () => {
  const bytes = Buffer.alloc(1_048_579, 42)
  bytes[1_048_576] = 7
  const file = { ...corpus, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  const ranges: string[] = []
  const data = await download(file, file.api, async (_url, options) => {
    const range = new Headers(options?.headers).get('Range')!
    ranges.push(range)
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(range)!
    return new Response(bytes.subarray(Number(first), Number(last) + 1), {
      status: 206, headers: { 'Content-Range': `bytes ${first}-${last}/${bytes.length}` },
    })
  })
  assert.deepEqual(ranges, ['bytes=0-1048575', 'bytes=1048576-1048578'])
  assert.deepEqual(data, bytes)
  await assert.rejects(download(file, file.api, async () => new Response('short')), /传输中断/)
  await assert.rejects(download(file, file.api, async () => new Response(Buffer.alloc(file.bytes))), /校验失败/)
  await assert.rejects(download(file, file.api, async () => new Response('bad range', { status: 206 })), /HTTP 206/)
})

test('ToolQA verifies the five pinned cases through AgentLoop with cached source data', {
  skip: !existsSync(questions.cache) || !existsSync(corpus.cache),
}, async () => {
  const selected = cases()
  assert.deepEqual(selected.map(item => item.id), ['0002', '0003', '0006', '0032', '0085'].map(id => 'hard-scirex-' + id))
  const reads = []
  for (const item of selected) {
    const result = await runEvaluation('toolqa', item, respond)
    assert.equal(result.score.passed, true, item.id)
    reads.push(result.trace.filter(call => call.name === 'read_results').length)
  }
  assert.deepEqual(reads, [4, 2, 3, 5, 3])
})
