import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { appendFileSync, existsSync, linkSync, mkdtempDisposableSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { EvalPacket } from '../scripts/evals/engine.ts'
import { createQueue } from '../scripts/evals/queue.ts'
import { options, runSuite } from '../scripts/evals/run.ts'
import type { EvalCase } from '../scripts/evals/types.ts'

function workspace(t: TestContext) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'eval-queue-'))
  t.after(() => tmp.remove())
  return tmp.path
}

const packet: EvalPacket = {
  suite: 'tables', id: '../../outside', turn: 1, messages: [{ role: 'user', content: '问题' }], tools: [],
}

test('CLI accepts only known suites and an optional positive integral limit', () => {
  for (const suite of ['bfcl', 'retail', 'dbbench', 'planning', 'ifeval', 'tables', 'toolqa', 'coding',
    'dbhard', 'callmix', 'workflows', 'strictflow', 'fntransfer', 'retailtransfer', 'dbtransfer',
    'tabletransfer', 'plantransfer', 'codetransfer']) {
    assert.deepEqual(options([suite]), { suite })
    assert.deepEqual(options([suite, '--limit', '9']), { suite, limit: 9 })
  }
  for (const args of [[], ['../tables'], ['coding/..'], ['bfcl', '--url', 'example'], ['bfcl', '--limit'],
    ['bfcl', '--limit', '2', 'more'], ...['0', '-1', '2.1', '9e2', '9007199254740992'].map(n => ['tables', '--limit', n])]) {
    assert.throws(() => options(args))
  }
})

test('A temporary file lock interrupts the stable read. Persistent and unrelated errors do not loop', async t => {
  const queue = createQueue('tables', workspace(t))
  const original = fs.openSync
  const files = Array.from({ length: 3 }, (_, i) => join(queue.directory, 'answers', '000' + (i + 1) + '-01.json'))
  const tries = [0, 0, 0]
  const stub = t.mock.method(fs, 'openSync', (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    const i = files.indexOf(String(path))
    if (i !== -1 && typeof flags === 'number') {
      const n = ++tries[i]
      if (i !== 0 || n === 2 || n === 3) {
        throw Object.assign(new Error('simulated save'), { path, code: i === 2 ? 'EIO' : n === 2 ? 'EBUSY' : 'EPERM' })
      }
    }
    return original(path, flags, mode)
  })
  syncBuiltinESMExports()
  try {
    const requests = files.map((path, i) => {
      const pending = queue.ask(i + 1, packet, AbortSignal.timeout(10_000))
      writeFileSync(path, JSON.stringify({ answer: 'ready' }))
      return pending
    })
    await Promise.all([
      requests[0].then(reply => assert.deepEqual(reply, { answer: 'ready' })),
      assert.rejects(requests[1], { code: 'EPERM' }),
      assert.rejects(requests[2], { code: 'EIO' }),
    ])
    assert.deepEqual(tries, [5, 9, 1])
    assert.deepEqual(readdirSync(join(queue.directory, 'results')), [])
  } finally {
    stub.mock.restore()
    syncBuiltinESMExports()
  }
})

test('Queue publishes only transport fields and waits for a complete UTF-8 reply', async t => {
  const root = workspace(t)
  const queue = createQueue('tables', root)
  assert.notEqual(queue.directory, createQueue('tables', root).directory)
  const input = { ...packet, score: 'private', solution: 'expected' }
  const response = queue.ask(1, input, AbortSignal.timeout(10_000))
  const request = join(queue.directory, 'requests', '0001-01.json')
  const answer = join(queue.directory, 'answers', '0001-01.json')
  assert.deepEqual(JSON.parse(readFileSync(request, 'utf8')), packet)
  assert.deepEqual(readdirSync(join(queue.directory, 'requests')), ['0001-01.json'])
  writeFileSync(answer, '\uFEFF{"answer":"')
  await delay(650)
  appendFileSync(answer, '  答复  "}')
  assert.deepEqual(await response, { answer: '  答复  ' })
  queue.save(1, { score: 0 })
  assert.throws(() => queue.save(1, { score: 1 }))
  assert.equal(JSON.parse(readFileSync(join(queue.directory, 'results', '0001.json'), 'utf8')).score, 0)
})

test('Queue rejects stale, linked, empty or ambiguous submissions and cancels a missing one', async t => {
  const root = workspace(t)
  assert.throws(() => createQueue('../tables', root))
  const queue = createQueue('tables', root)
  const signal = AbortSignal.timeout(10_000)
  const target = (n: number) => join(queue.directory, 'answers', '000' + n + '-01.json')
  await assert.rejects(queue.ask(-1, packet, signal), /题号/)
  await assert.rejects(queue.ask(1, { ...packet, turn: NaN }, signal), /轮次/)
  writeFileSync(target(1), '{"answer":"prior"}')
  await assert.rejects(queue.ask(1, packet, signal), /已存在/)
  const linked = assert.rejects(queue.ask(2, packet, signal), /普通文件/)
  linkSync(target(1), target(2))
  const invalid = [{ answer: ' ' }, { answer: 'x', calls: [] }, { calls: [] }, { calls: [{ name: 'x', args: [] }] }]
    .map((data, index) => {
      const rejected = assert.rejects(queue.ask(index + 3, packet, signal), /answer/)
      writeFileSync(target(index + 3), JSON.stringify(data))
      return rejected
    })
  const missing = assert.rejects(queue.ask(7, packet, AbortSignal.timeout(100)), { name: 'AbortError' })
  await Promise.all([linked, missing, ...invalid])
})

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 15_000
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for the simulated batch')
    await delay(25)
  }
}

test('A simulated batch keeps the first score, limits concurrency and counts missing work as zero', async t => {
  const root = workspace(t)
  const closed: number[] = []
  const fixtures = Array.from({ length: 13 }, (_, index): EvalCase => ({
    id: 'demo-' + index, prompt: 'Read the test value',
    tools: index ? [] : [{
      name: 'lookup', description: 'Read one value',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: () => ({ value: 'example' }),
    }],
    score: (answer, trace) => ({ passed: answer === 'example' && trace.length === (index ? 0 : 1), reason: 'fixture|grade' }),
    close: () => { closed.push(index) },
  }))
  const controller = new AbortController()
  const batch = runSuite({ suite: 'tables', limit: 12 }, async () => fixtures, root, controller.signal)
  try {
    const base = join(root, 'artifacts', 'evals')
    const directory = join(base, readdirSync(base)[0])
    const requests = join(directory, 'requests'), results = join(directory, 'results')
    const reply = (name: string, value: unknown) => writeFileSync(join(directory, 'answers', name), JSON.stringify(value))
    await waitFor(() => readdirSync(requests).length >= 10)
    assert.equal(readdirSync(requests).length, 10)
    for (const name of readdirSync(requests)) {
      const request = JSON.parse(readFileSync(join(requests, name), 'utf8'))
      assert.doesNotMatch(JSON.stringify(request), /fixture\|grade/)
      if (name === '0001-01.json') reply(name, { calls: [{ name: 'lookup', args: {} }] })
      else reply(name, { answer: name === '0002-01.json' ? 'wrong' : 'example' })
    }
    await waitFor(() => ['0001-02.json', '0011-01.json', '0012-01.json'].every(name => existsSync(join(requests, name))))
    assert.match(readFileSync(join(requests, '0001-02.json'), 'utf8'), /example/)
    reply('0001-02.json', { answer: 'example' })
    reply('0011-01.json', { answer: 'example' })
    await waitFor(() => readdirSync(results).length === 11)
    reply('0002-01.json', { answer: 'example' })
    controller.abort()
    const summary = await batch
    assert.equal(summary.total, 12)
    assert.equal(summary.passed, 10)
    assert.equal(summary.incomplete, 1)
    assert.equal(summary.score, 10 / 12)
    assert.equal(summary.calls, 1)
    assert.equal(summary.succeededCalls, 1)
    assert.equal(summary.cases[0].turns, 2)
    assert.equal(summary.cases[1].score, 0)
    assert.match(summary.cases[11].reason, /停止/)
    assert.equal(readdirSync(results).length, 12)
    assert.equal(JSON.parse(readFileSync(join(results, '0002.json'), 'utf8')).answer, 'wrong')
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'summary.json'), 'utf8')), summary)
    assert.match(readFileSync(join(directory, 'summary.md'), 'utf8'), /首轮盲答[\s\S]+10\/12[\s\S]+任务已停止/)
    assert.deepEqual(closed.sort((a, b) => a - b), fixtures.map((_, index) => index))
  } finally {
    controller.abort()
    await batch
  }
})

test('Synchronous fixtures cannot pass with blocked tools or missing final answers', async t => {
  const root = workspace(t)
  let graded = 0
  const fixtures = ['blocked', 'blank'].map((id): EvalCase => ({
    id, prompt: 'Read the test value',
    tools: [{
      name: 'lookup', description: 'Read one row',
      inputSchema: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'] },
      execute: () => 'unreachable',
    }],
    score() { graded++; return { passed: true, reason: 'unreachable' } },
  }))
  const batch = runSuite({ suite: 'tables' }, () => fixtures, root, AbortSignal.timeout(10_000))
  const base = join(root, 'artifacts', 'evals')
  const directory = join(base, readdirSync(base)[0])
  await waitFor(() => readdirSync(join(directory, 'requests')).length === 2)
  writeFileSync(join(directory, 'answers', '0001-01.json'), '{"calls":[{"name":"lookup","args":{"index":"invalid"}}]}')
  writeFileSync(join(directory, 'answers', '0002-01.json'), '{"answer":" "}')
  const summary = await batch
  assert.equal(graded, 0)
  assert.equal(summary.passed, 0)
  assert.equal(summary.incomplete, 2)
  assert.equal(summary.calls, 1)
  assert.equal(summary.succeededCalls, 0)
  assert.match(summary.cases[1].reason, /answer/)
})
