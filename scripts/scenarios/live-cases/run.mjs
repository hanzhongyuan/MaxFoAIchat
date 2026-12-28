import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { cases, rubric } from './cases.mjs'
import { runBrowser } from './browser.mjs'
import { startDesk } from '../live-desk/serve.ts'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
const root = resolve('artifacts/live-cases')
const checks = ['run.mjs', 'cases.mjs', 'browser.mjs', '../model-reply.mjs', '../../../ui/components/model-message.ts']
const sourceFiles = [...checks, '../live-desk/serve.ts', '../live-desk/bridge.ts']
function sources() {
  const files = sourceFiles.map(name => ['scripts/scenarios/live-cases/' + name, join(import.meta.dirname, name)])
  for (const name of ['index.html', ...readdirSync('dist/assets').sort().map(asset => 'assets/' + asset)]) {
    files.push(['dist/' + name, resolve('dist', name)])
  }
  return Object.fromEntries(files.map(([rel, path]) => [rel, digest(readFileSync(path))]))
}
function freeze() {
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, 'suite-'))
  const path = join(dir, 'plan.json')
  save(path, { createdAt: new Date().toISOString(), node: process.version, cases, rubric, sources: sources() })
  const planDigest = digest(readFileSync(path))
  save(join(dir, 'seal.json'), { planDigest })
  console.log({ dir, planDigest })
}
function load(suite, id, starting) {
  assert.match(suite, /^suite-[a-zA-Z0-9]{6}$/u)
  assert.ok(Object.hasOwn(cases, id))
  const dir = join(root, suite)
  const path = join(dir, 'plan.json')
  const plan = read(path)
  const { planDigest } = read(join(dir, 'seal.json'))
  assert.equal(digest(readFileSync(path)), planDigest)
  assert.deepEqual(plan.cases, cases)
  assert.deepEqual(plan.rubric, rubric)
  const current = sources()
  if (starting) assert.deepEqual(plan.sources, current)
  else for (const key of checks) {
    assert.equal(plan.sources['scripts/scenarios/live-cases/' + key], current['scripts/scenarios/live-cases/' + key])
  }
  return { id, dir, planDigest, plan, tasks: plan.cases[id] }
}
function receipts(out, tasks, turns, i, transmissions, chronology) {
  const task = tasks[i], turn = turns[i]
  const proposals = [], measurements = [], perRequest = []
  const history = tasks.slice(0, i).flatMap((t, k) => [['user', t.text], ['assistant', turns[k].reply]])
  history.push(['user', task.text])
  const first = (turns[i - 1]?.lastRequest ?? 0) + 1
  assert.ok(turn.lastRequest >= first, '没有本轮的传输')
  for (let n = first; n <= turn.lastRequest; n++) {
    const name = String(n).padStart(2, '0') + '.json'
    const request = readFileSync(join(out, 'requests', name))
    const answer = readFileSync(join(out, 'answers', name))
    const receipt = read(join(out, 'captured', name))
    assert.equal(digest(request), receipt.requestDigest)
    assert.equal(digest(answer), receipt.answerDigest)
    assert.ok(receipt.transmission && !transmissions.has(receipt.transmission))
    transmissions.add(receipt.transmission)
    assert.ok(Date.parse(receipt.issuedAt) >= chronology.last && Date.parse(receipt.receivedAt) >= Date.parse(receipt.issuedAt))
    chronology.last = Date.parse(receipt.receivedAt)
    const { messages, tools, model } = JSON.parse(request)
    assert.equal(model, '本次会话代答')
    const documents = messages.filter(m => m.role === 'user' && m.content.startsWith('【原始证据 attachment-'))
    assert.equal(documents.length, task.file ? 1 : 0, '本轮附件数量不符')
    if (task.file) {
      const text = documents[0].content
      assert.ok(text.includes('attachment-' + turn.attachmentId + '@') && text.includes('《' + task.file + '》') &&
        text.endsWith('\n' + task.csv), '本轮附件不匹配')
    }
    for (const other of tasks) {
      if (other !== task && other.csv) assert.ok(!messages.some(m => m.content.includes(other.csv)), '混入其他版本正文')
    }
    assert.deepEqual(messages.filter(m => (m.role === 'assistant' && !m.tool_calls) ||
      (m.role === 'user' && !documents.includes(m))).map(m => [m.role, m.content]), history, '对话前文或当前请求有误')
    assert.deepEqual(messages.flatMap(m => m.tool_calls ?? []), proposals, '缺失或重复工具调用')
    const returned = messages.filter(m => m.role === 'tool')
    assert.deepEqual(returned.map(m => m.tool_call_id), proposals.map(c => c.id))
    assert.deepEqual(returned.slice(0, perRequest.length), perRequest)
    for (const result of returned.slice(perRequest.length)) {
      const call = proposals[perRequest.length].function
      const { status, output } = JSON.parse(result.content)
      assert.equal(status, 'succeeded', '工具调用未成功')
      if (call.name === 'text_stats') {
        assert.deepEqual(JSON.parse(call.arguments), { text: task.measure }, '统计的正文有改动')
        measurements.push(output)
      }
      perRequest.push(result)
    }
    const { message, finish_reason } = receipt.response.choices[0]
    if (n < turn.lastRequest) {
      assert.equal(finish_reason, 'tool_calls')
      assert.ok(task.measure, '本题要求零工具调用')
      const calls = message.tool_calls.map(c => ({ name: c.function.name, args: JSON.parse(c.function.arguments) }))
      assert.deepEqual(JSON.parse(answer), { calls })
      for (const c of calls) {
        assert.ok(['find_tool', 'text_stats'].includes(c.name) && tools.some(t => t.function.name === c.name),
          '未加载或超出范围的工具')
      }
      proposals.push(...message.tool_calls)
    } else {
      assert.equal(finish_reason, 'stop')
      assert.deepEqual(JSON.parse(answer), { answer: message.content })
      assert.equal(message.content.trim(), turn.reply.trim())
    }
  }
  assert.equal(new Set(proposals.map(c => c.id)).size, proposals.length)
  assert.deepEqual(measurements, task.measure ? [task.metrics] : [])
  return { tools: proposals.map(c => c.function.name), measurements }
}
function verify(run) {
  const { dir, id, plan, planDigest, tasks } = run
  const link = read(join(dir, id + '.json'))
  assert.equal(link.planDigest, planDigest)
  assert.equal(link.id, id)
  assert.deepEqual(read(join(dir, id + '.started.json')), { startedAt: link.startedAt, planDigest })
  assert.match(link.run, /^run-[a-zA-Z0-9]{6}$/u)
  assert.ok(Date.parse(link.startedAt) >= Date.parse(plan.createdAt))
  const out = resolve('artifacts/live-desk', link.run)
  assert.deepEqual(read(join(out, 'frozen.json')), link)
  const { turns, errors, records, shots, reloaded } = read(join(out, 'browser.json'))
  assert.ok(reloaded && !errors.length && turns.length === tasks.length)
  assert.equal(records.filter(r => r[1] === '智能体答复' && r[2] === '完成').length, turns.length)
  for (const name of [...tasks.map((_, i) => 'turn-' + (i + 1) + '.png'), 'activity.png', 'reloaded.png']) {
    assert.equal(digest(readFileSync(join(out, name))), shots[name])
  }
  assert.equal(new Set(turns.flatMap(t => [t.sourceId, t.replyId])).size, turns.length * 2)
  assert.equal(new Set(turns.filter(t => t.attachmentId).map(t => t.attachmentId)).size, tasks.filter(t => t.csv).length)
  const transmissions = new Set(), chronology = { last: Date.parse(link.startedAt) }
  const results = turns.map((turn, i) => {
    const { downloadDigest, ...observed } = turn
    const live = read(join(out, 'observed-' + (i + 1) + '.json'))
    assert.deepEqual(observed, live.turn)
    for (const [name, hash] of Object.entries(live.shots)) assert.equal(shots[name], hash)
    assert.equal(downloadDigest, tasks[i].file ? digest(tasks[i].csv) : undefined)
    const expected = tasks[i].expected, actual = turn.reply.trim()
    let business = actual === expected
    if (typeof expected === 'object') {
      try { business = isDeepStrictEqual(JSON.parse(actual), expected) } catch { business = false }
    }
    const result = { turn: i + 1, expected, actual, business }
    try {
      const evidence = receipts(out, tasks, turns, i, transmissions, chronology)
      return { ...result, ...evidence, receipts: true }
    } catch (err) {
      return { ...result, receipts: false, reason: err.message }
    }
  })
  const expectedNames = Array.from({ length: turns.at(-1).lastRequest }, (_, i) => String(i + 1).padStart(2, '0') + '.json')
  const complete = ['requests', 'answers', 'captured'].every(part =>
    isDeepStrictEqual(readdirSync(join(out, part)).sort(), [...expectedNames].sort()))
  return { ...link, results, complete, passed: complete && results.every(r => r.business && r.receipts) }
}
async function start(run) {
  const { id, dir, planDigest, tasks } = run
  const startedAt = new Date().toISOString()
  save(join(dir, id + '.started.json'), { startedAt, planDigest })
  const desk = await startDesk({ createAgent: false })
  try {
    const link = { id, run: basename(desk.outputDir), planDigest, startedAt }
    save(join(dir, id + '.json'), link)
    save(join(desk.outputDir, 'frozen.json'), link)
    console.log('本轮浏览器演练目录', desk.outputDir)
    await runBrowser(desk, tasks)
    const result = verify(run)
    save(join(desk.outputDir, 'score.json'), result)
    return result
  } catch (error) {
    save(join(desk.outputDir, 'failure.json'), { message: error.message, time: new Date().toISOString() })
    throw error
  } finally { await desk.close() }
}
const [action, suite, id] = process.argv.slice(2)
if (action === '--freeze') freeze()
else {
  assert.ok(action === '--start' || action === '--verify')
  const run = load(suite, id, action === '--start')
  const result = action === '--start' ? await start(run) : verify(run)
  if (action === '--verify') assert.deepEqual(result, read(resolve('artifacts/live-desk', result.run, 'score.json')))
  console.log(JSON.stringify(result, null, 2))
  if (!result.passed) process.exitCode = 1
}
