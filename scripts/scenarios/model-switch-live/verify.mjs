import assert from 'node:assert/strict'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fingerprint } from '../../review/bridge.ts'
import { decode, hash, json, numbered, responders, wire } from './service.mjs'

const root = resolve('artifacts/model-switch-live')
const numbers = Array.from({ length: 10 }, (_, i) => i + 1)
const expectedChoices = [
  ['warehouse', 'low'], ['warehouse', 'low'], ['compact', 'high'], ['compact'], ['compact'],
  ['editor', 'high'], ['editor', 'high'], ['warehouse', 'low'], ['warehouse', 'low'], ['warehouse', 'low'],
]
const endings = ['stop', 404, 400, 'length', null, 'length', 'stop', 'length', 'stop', 'stop']
const seq = [
  ['project.plan', 0], ['project.accept', 1], ['task.model', 2], ['project.retry', 2],
  ['task.model', 3], ['project.retry', 3], ['task.model', 5], ['project.retry', 5],
  ['project.accept', 7], ['project.retry', 9], ['project.accept', 10],
]

function verify(directory) {
  const dir = realpathSync.native(directory)
  assert.equal(dirname(dir), root)
  const trial = json(join(dir, 'trial.json'))
  assert.ok(['smoke', 'live', 'replay'].includes(trial.mode))
  assert.ok(basename(dir).startsWith(trial.mode + '-'))
  const record = json(join(dir, 'browser.json'))
  const { states, candidates, steps, actions } = record
  assert.equal(record.finished, true)
  assert.equal(record.workspaceEmpty, true)
  assert.deepEqual(record.errors, [])
  const expected = trial.mode === 'smoke'
    ? ['纸鸢-10周一10件。', '纸鸢-10周一10件。纸鸢-10周二5件。纸鸢-10周三10件。纸鸢-10合计25件。', '纸鸢-10四日合计33件。']
    : ['青梅-73周一18件。', '青梅-73周一18件。青梅-73周二13件。青梅-73周三26件。青梅-73合计57件。', '青梅-73四日合计65件。']
  assert.deepEqual(candidates, expected)
  const paths = (part, ids) => assert.deepEqual(readdirSync(join(dir, part)).sort(), ids.map(numbered))
  paths('requests', numbers)
  paths('captured', numbers)
  paths('answers', Object.keys(responders).map(Number))
  const calls = {}, receipts = {}, answers = {}, ids = new Set()
  for (const n of numbers) {
    const file = part => join(dir, part, numbered(n))
    const call = calls[n] = json(file('requests'))
    const capture = receipts[n] = json(file('captured'))
    const [model, effort] = expectedChoices[n - 1]
    assert.equal(call.model, model)
    assert.equal(call.reasoning_effort, effort)
    assert.equal(Object.hasOwn(call, 'reasoning_effort'), effort !== undefined)
    assert.ok(call.stream && call.messages[0].role === 'system')
    assert.equal(capture.requestDigest, hash(file('requests')))
    assert.equal(capture.responseDigest, fingerprint(wire(capture.response)))
    assert.equal(capture.response.status ?? capture.response.finish, endings[n - 1])
    assert.ok(capture.transmission && !ids.has(capture.transmission))
    ids.add(capture.transmission)
    assert.ok(capture.issued >= (receipts[n - 1]?.sent ?? trial.time) && capture.sent >= capture.issued)
    assert.equal(capture.author, responders[n])
    assert.equal(capture.source, responders[n] ? trial.mode : 'fault')
    if (responders[n]) {
      assert.equal(capture.answerDigest, hash(file('answers')))
      answers[n] = decode(readFileSync(file('answers')))
    }
  }
  assert.equal(receipts[2].response.error, 'model_not_found')
  assert.equal(receipts[3].response.error, 'unsupported reasoning_effort')
  assert.equal(answers[1], candidates[0])
  assert.equal(answers[6], candidates[1])
  assert.equal(answers[10], candidates[2])
  assert.equal(receipts[1].response.content, answers[1])
  assert.equal(receipts[10].response.content, answers[10])
  const draft = receipts[6].response.content
  assert.equal(draft, answers[6].split('。').slice(0, 2).join('。') + '。')
  assert.ok(draft.length < answers[6].length)
  const overlap = receipts[7].response.echo
  assert.equal(overlap, draft.split('。')[1] + '。')
  assert.equal(receipts[7].response.content, overlap + answers[7])
  assert.equal(draft + answers[7], candidates[1])
  assert.equal(candidates[1].split(overlap).length, 2)
  assert.equal(receipts[9].response.content, receipts[8].response.content)
  for (const n of [1, 2, 3, 4, 6, 8, 10]) {
    const i = n === 1 ? 0 : n < 8 ? 1 : 2
    const original = trial.tasks[i] + '\n\n项目目标\n' + trial.goal
    assert.deepEqual(calls[n].messages, [
      calls[1].messages[0], { role: 'user', content: original + (i ? '\n\n已验收材料 1 · v1\n' + candidates[i - 1] : '') },
    ])
  }
  for (const n of [5, 7, 9]) {
    assert.deepEqual(calls[n].messages.slice(0, -2), calls[n - 1].messages)
    assert.deepEqual(calls[n].messages.at(-2), { role: 'assistant', content: receipts[n - 1].response.content })
    assert.equal(calls[n].messages.at(-1).role, 'user')
    assert.match(calls[n].messages.at(-1).content, /从以上断点继续/)
  }
  assert.doesNotMatch(JSON.stringify(record), /临时标记橙橘|断流标记松针|重复标记海棠/)
  const step = name => {
    const matches = steps.filter(s => s.name === name)
    assert.equal(matches.length, 1)
    return matches[0]
  }
  for (const item of steps) {
    if (item.imageDigest) assert.equal(item.imageDigest, hash(join(dir, item.name + '.png')))
    assert.equal(item.state.count, item.count)
  }
  assert.deepEqual(actions.map(a => [a.action, a.count]), seq)
  const refs = actions[0].input.steps.map(s => s.id)
  assert.equal(new Set(refs).size, 3)
  for (const s of states) {
    assert.deepEqual(s.tasks.map(t => t.id), refs)
    assert.deepEqual(s.tasks.map(t => t.title), trial.tasks)
    assert.deepEqual(s.defaults, states[0].defaults)
    assert.equal(s.defaults.model, 'general')
    assert.equal(s.defaults.effort, 'medium')
    assert.deepEqual(s.defaults.overrides.chat, { model: 'warehouse', effort: 'low' })
    for (const [index, t] of s.tasks.entries()) {
      assert.deepEqual(t.dependsOn, index ? [refs[index - 1]] : [])
      if (index !== 1) assert.equal(t.modelOverride, undefined)
      if (['accepted', 'submitted'].includes(t.status)) {
        assert.equal(t.version, 'v1')
        assert.equal(t.text, candidates[index])
      } else assert.equal(t.text, undefined)
    }
  }
  const reasons = {}, pauses = new Set()
  for (const [name, n] of [['missing', 2], ['unsupported', 3], ['disconnected', 5], ['repeated', 9]]) {
    const failure = step(name)
    const i = n === 9 ? 2 : 1
    const task = failure.state.tasks[i]
    assert.equal(failure.count, n)
    assert.equal(task.status, 'failed')
    assert.ok(task.pauseId && !pauses.has(task.pauseId))
    pauses.add(task.pauseId)
    assert.ok(task.reason && failure.screen.includes(task.reason))
    reasons[name] = task.reason
    assert.match(failure.screen, /重试/)
    const retry = actions.find(a => a.count === n && a.action === 'project.retry')
    assert.equal(retry.input.taskId, refs[i])
    assert.equal(retry.input.pauseId, task.pauseId)
    assert.ok(retry.at >= failure.at && receipts[n + 1].issued >= retry.at)
    if (n !== 9) {
      const selection = actions.find(a => a.count === n && a.action === 'task.model')
      const [model, effort = 'default'] = expectedChoices[n]
      assert.deepEqual(selection.input, { taskId: refs[1], conversationId: actions[0].input.conversationId,
        model, effort, confirmed: true })
      const saved = step('saved-' + n)
      assert.ok(step('consent-' + n).at <= selection.at && selection.at <= saved.at && saved.at <= retry.at)
      assert.equal(saved.count, n)
      assert.equal(saved.state.tasks[1].status, 'failed')
      assert.deepEqual(saved.state.tasks[1].modelOverride, { model, effort })
      assert.equal(failure.state.tasks[2].status, 'waiting')
    }
  }
  assert.deepEqual(actions.filter(a => a.action === 'project.accept').map(a => a.input.taskId), refs)
  assert.deepEqual(step('reopened').state.tasks.map(t => t.status), ['accepted', 'accepted', 'accepted'])
  assert.deepEqual(step('reopened').state.tasks[1].modelOverride, { model: 'editor', effort: 'high' })
  assert.ok(step('reopened').screen.includes(candidates[1]))
  assert.equal(step('defaults').count, 10)
  return { trial, ids, calls, receipts, refs, candidates, reasons, assets: trial.assets }
}

const directory = process.argv[2]
const result = verify(directory)
const { trial, reasons, candidates } = result
const report = { directory: basename(directory), mode: trial.mode, original: trial.original,
  requests: result.ids.size, candidates, reasons, distinctExplanations: new Set(Object.values(reasons)).size }
if (trial.mode === 'replay') {
  assert.match(trial.original, /^live-[a-zA-Z0-9]+$/)
  const original = verify(join(root, trial.original))
  assert.equal(original.trial.mode, 'live')
  assert.deepEqual(result.calls, original.calls)
  assert.deepEqual(result.candidates, original.candidates)
  assert.ok(result.refs.every(id => !original.refs.includes(id)))
  assert.ok([...result.ids].every(id => !original.ids.has(id)))
  for (const i of numbers) {
    assert.equal(result.receipts[i].responseDigest, original.receipts[i].responseDigest)
    assert.equal(result.receipts[i].answerDigest, original.receipts[i].answerDigest)
  }
  report.sameAssets = JSON.stringify(trial.assets) === JSON.stringify(original.trial.assets)
  report.changedSources = Object.keys(trial.sources).filter(p => trial.sources[p] !== original.trial.sources[p])
  report.identicalRequestsAndResponses = numbers.length
}
console.log(JSON.stringify(report, null, 2))
