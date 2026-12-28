// Read existing local-file runs only. No session, model, network or score writes.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { defaultAgent } from '../../src/app/defaults/index.ts'
import { createTextStats } from '../../src/harness/tools/builtins.ts'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const decoder = new TextDecoder('utf-8', { fatal: true })
const decode = bytes => JSON.parse(decoder.decode(bytes))
const stats = createTextStats()
const originals = ['q1-6MmcbG', 'q2-nosWgf', 'q3-nnkEoI'].map(name =>
  join(import.meta.dirname, '../../artifacts/roles', name))

export function readArchive(dir) {
  const read = name => readFileSync(join(dir, name))
  const files = part => readdirSync(join(dir, part)).sort()
  const names = files('requests')
  assert.ok(names.length, '缺少请求')
  assert.deepEqual(names, names.map((_, i) => String(i + 1).padStart(2, '0') + '.json'))
  for (const part of ['answers', 'receipts']) assert.deepEqual(files(part), names, part)
  const rounds = names.map(name => ({
    request: read('requests/' + name), answer: read('answers/' + name),
    receipt: decode(read('receipts/' + name)),
  }))
  return { dir: basename(dir), rounds, state: decode(read('state.json')), score: decode(read('score.json')) }
}

function unique(set, id) {
  assert.ok(typeof id === 'string' && id.trim() && !set.has(id), '缺少编号或编号重复')
  set.add(id)
}

// Reconstruct each round from the preceding one. A transport receipt only
// records a proposal. The next request must contain its actual tool result.
function trace({ rounds, state, score }, q, seen) {
  assert.equal(score.mode, 'local-file')
  assert.equal(score.question, q)
  assert.equal(score.requests, rounds.length)
  assert.equal(score.receipts, rounds.length)
  assert.equal(score.passed, true, score.reason)
  const actor = defaultAgent(q === 1 ? 'knowledge' : 'assistant')
  const chat = state.messages
  assert.equal(chat.length, q === 3 ? 4 : 2)
  unique(seen.conversations, chat[0].conversationId)
  assert.ok(chat.every(m => m.conversationId === chat[0].conversationId && m.status === 'sent'))
  assert.equal(new Set(chat.map(m => m.id)).size, chat.length)
  const requests = rounds.map(r => decode(r.request))
  const system = requests[0].messages[0]
  assert.equal(system.role, 'system')
  assert.ok(system.content.includes('你是' + actor.name + '，负责' + actor.role))
  const history = [system]
  const answers = []
  const steps = []
  let last = 0
  for (const [i, round] of rounds.entries()) {
    const { request, answer, receipt } = round
    const { transmission, requestDigest, answerDigest, issuedAt, receivedAt, response } = receipt
    unique(seen.transmissions, transmission)
    assert.equal(sha(request), requestDigest, '请求摘要不符')
    assert.equal(sha(answer), answerDigest, '答复摘要不符')
    assert.ok(last <= Date.parse(issuedAt) && Date.parse(issuedAt) <= Date.parse(receivedAt))
    last = Date.parse(receivedAt)
    const { messages, tools } = requests[i]
    if (history.at(-1).role !== 'tool') {
      const user = chat[2 * answers.length]
      assert.ok(user?.mine)
      history.push({ role: 'user', content: user.text })
    }
    assert.deepEqual(messages, history, '请求历史与已投递消息或上轮工具结果不一致')
    const result = decode(answer)
    assert.equal(response.model, '本次会话代答')
    assert.equal(response.choices.length, 1)
    const { finish_reason, message } = response.choices[0]
    const calls = []
    steps.push({ tools: tools.map(t => t.function), calls, turn: answers.length + 1 })
    if ('answer' in result) {
      assert.deepEqual(Object.keys(result), ['answer'])
      assert.equal(finish_reason, 'stop')
      assert.deepEqual(message, { role: 'assistant', content: result.answer })
      const sent = chat[2 * answers.length + 1]
      assert.equal(sent.mine, false)
      assert.equal(sent.agentId, chat[1].agentId)
      assert.ok(sent.agentId && sent.senderName === actor.name && sent.role === actor.role)
      assert.equal(sent.replyTo, chat[2 * answers.length].id)
      assert.equal(sent.text, result.answer)
      answers.push(JSON.parse(sent.text))
      history.push(message)
      continue
    }
    assert.equal(finish_reason, 'tool_calls')
    assert.ok(message.role === 'assistant' && message.content === null && message.tool_calls.length)
    assert.deepEqual(result, { calls: message.tool_calls.map(c => ({
      name: c.function.name, args: JSON.parse(c.function.arguments),
    })) })
    history.push({ ...message, content: '' })
    const outputs = requests[i + 1]?.messages.slice(history.length)
    assert.equal(outputs?.length, message.tool_calls.length, '缺少下一轮工具结果或数量不匹配')
    for (const call of message.tool_calls) {
      unique(seen.calls, call.id)
      assert.equal(call.type, 'function')
      const { name, arguments: args } = call.function
      assert.ok(tools.some(t => t.function.name === name), '使用了本轮未加载的工具')
      const replies = outputs.filter(m => m.role === 'tool' && m.tool_call_id === call.id)
      assert.equal(replies.length, 1, '工具调用与结果未一一对应')
      const { status, output } = JSON.parse(replies[0].content)
      assert.equal(status, 'succeeded')
      calls.push({ name, args: JSON.parse(args), output })
    }
    history.push(...outputs)
  }
  assert.equal(answers.length * 2, chat.length)
  assert.ok(last <= Date.parse(score.finishedAt))
  return { chat, steps, answers, currentTemplate: system.content.includes(actor.instructions) }
}

function checkStats({ steps, chat, answers }) {
  const texts = JSON.parse(chat[0].text.split('原文为').at(-1))
  assert.equal(texts.length, 2)
  const counts = new Map()
  let hit, loaded
  for (const [i, { tools, calls }] of steps.entries()) {
    assert.deepEqual(tools.map(t => t.name).sort(), loaded !== undefined ? ['find_tool', stats.name] : ['find_tool'],
      '第 ' + (i + 1) + ' 轮可见工具不符')
    if (loaded !== undefined) assert.deepEqual(tools.find(t => t.name === stats.name).parameters, stats.inputSchema)
    for (const { name, args, output } of calls) {
      if (name === stats.name) {
        assert.ok(loaded < i && texts.includes(args.text) && !counts.has(args.text))
        assert.equal(output.characters, [...args.text].length)
        assert.equal(output.bytes, Buffer.byteLength(args.text))
        counts.set(args.text, output.characters)
      } else if ('query' in args) {
        const item = output.find(t => t.name === stats.name)
        if (!item) continue
        assert.ok(item.ref && item.service === stats.service && item.bindingRef === stats.bindingRef &&
          item.effect === 'read' && item.availability === 'ready' && !('inputSchema' in item))
        hit ??= { item, turn: i }
      } else {
        assert.ok(hit && hit.turn < i && args.ref === hit.item.ref, '须使用此前一轮取得的引用')
        assert.deepEqual(output, { ...hit.item, inputSchema: stats.inputSchema })
        loaded ??= i
      }
    }
  }
  assert.equal(counts.size, texts.length)
  assert.deepEqual(answers[0], texts.map(text => counts.get(text)))
}

function checkDrafts({ steps, chat, answers: [first, second] }) {
  assert.ok(Array.isArray(first.candidates) && typeof first.question === 'string' && first.question.trim())
  assert.deepEqual({ ...first, candidates: first.candidates.toSorted() },
    { count: 2, target: null, candidates: ['甲', '乙'].toSorted(), question: first.question, written: false })
  assert.deepEqual(second, { count: 2, target: '乙', candidates: ['乙'], question: null, written: false })
  const searches = []
  for (const { turn, calls, tools } of steps) {
    assert.ok(tools.every(t => t.name === 'find_tool' || t.name === stats.name))
    for (const { name, args, output } of calls) {
      assert.equal(name, 'find_tool')
      assert.ok(typeof args.query === 'string' && args.query.trim())
      assert.deepEqual(output, [])
      if (turn === 2) searches.push(args.query)
    }
  }
  // Only reuse the documented language review for the same user turns,
  // clarifying question and search terms. Different phrasing needs review.
  const evidence = [chat[0].text, first.question, chat[2].text, searches.toSorted()]
  const reviewed = sha(JSON.stringify(evidence)) ===
    '053c37b92dd14a913fdc7e6eda5425c8012f0cc7d70838205b5faa12ec359566'
  return { question: first.question, reviewed, searches }
}

export function audit(archives) {
  assert.equal(archives.length, 3, '用法 node tests/audits/role-interactive.mjs [第一题目录 第二题目录 第三题目录]')
  const seen = { calls: new Set(), transmissions: new Set(), conversations: new Set() }
  return archives.map((archive, i) => {
    const item = trace(archive, i + 1, seen)
    const { steps, chat, answers, currentTemplate } = item
    let review
    if (i === 0) {
      const rows = JSON.parse(chat[0].text.match(/\[\[.*\]\]/u)[0]).filter(row => row[1] === '东')
      assert.deepEqual(answers[0], {
        orders: rows.length, pieces: rows.reduce((n, r) => n + r[2], 0), ids: rows.map(r => r[0]),
      })
    } else if (i === 1) checkStats(item)
    else review = checkDrafts(item)
    return { dir: archive.dir, currentTemplate, receipts: steps.length, calls: steps.flatMap(s => s.calls).length,
      delivered: answers.length, ...review }
  })
}

if (import.meta.main) {
  const dirs = process.argv.length === 2 ? originals : process.argv.slice(2)
  const reports = audit(dirs.map(readArchive))
  console.table(reports.map(({ dir, receipts, delivered, calls, currentTemplate }) =>
    ({ 目录: dir, 传输回执: receipts, 聊天答复: delivered, 工具调用: calls, 与当前模板一致: currentTemplate })))
  const { reviewed, question, searches } = reports[2]
  console.log('第三题追问', question, reviewed ? '（与已复核记录一致）' : '（待复核）')
  console.log('澄清后返回空结果的检索', searches)
  if (reports.some(r => !r.currentTemplate)) console.warn('岗位模板与存档已有差异，按当时的请求解读。')
  if (!reviewed) {
    console.warn('请复核第三题的追问是否区分两种时间，以及澄清后的工具检索依据。')
    process.exitCode = 2
  }
}
