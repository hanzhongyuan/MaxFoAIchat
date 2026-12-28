import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync, linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { InProcessModel, localAnswers, type Question } from '../scripts/review/bridge.ts'
import { runRound, type Dispatch } from '../scripts/review/round.ts'
import { verifyRequestBindings } from '../scripts/review/verify.ts'
import { defaultAgent } from '../src/app/defaults/index.ts'
import { Session } from '../src/host/session.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const review = { role: 'architecture', title: '复核检查点', evidence: '仅供审查岗核对的原始记录 A-17',
  sources: [{ path: 'src/example.ts', start: 17, end: 17 }] }
// Put the consumer first so that walking the plan in order cannot satisfy the test.
const plan: Dispatch[] = [
  { role: 'synthesis', title: '汇总已验收的审查意见', dependsOn: [review.role] }, review,
]
const answers: Record<string, string> = {
  architecture: '# 审查意见\n\nA-17 的检查点需要补充重启测试。',
  synthesis: '# 合稿\n\n优先验证异常重启。',
}
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function fixture(t: TestContext) {
  const cache = resolve('.cache')
  mkdirSync(cache, { recursive: true })
  const dir = mkdtempDisposableSync(join(cache, 'review-test-'))
  t.after(() => dir.remove())
  const network = t.mock.method(globalThis, 'fetch', async () => assert.fail('本轮不应发起网络请求'))
  t.after(() => assert.equal(network.mock.callCount(), 0))
  return { out: realpathSync.native(dir.path), signal: AbortSignal.timeout(30_000) }
}

// Observe actual host results before runRound reads them. Keep account creation, project
// scheduling, model transport, acceptance and workspace writes on the real Session.
function observe(t: TestContext, after: (action: string, input: Input, data: AppState) => void) {
  const call = Session.prototype.call
  t.mock.method(Session.prototype, 'call', async function (this: Session, action: string, input: Input) {
    const response = await call.call(this, action, input)
    after(action, input, response.data)
    return response
  })
}

function noReceipt(out: string) {
  assert.equal(existsSync(join(out, 'receipts.json')), false)
  assert.deepEqual(readdirSync(join(out, 'reports')), [])
}

function sendRequest(port: InProcessModel, id: string, text = '复核') {
  return port.fetch(port.endpoint + '/chat/completions', {
    method: 'POST', headers: { 'X-Client-Request-Id': id },
    body: JSON.stringify({ model: port.name, messages: [{ role: 'user', content: '【本轮岗位 architecture】' + text }] }),
  })
}

function question(ref: string): Question {
  return { role: 'architecture', ref, reply: 'architecture-' + ref.slice(0, 16) + '.md',
    input: { model: 'local', messages: [{ role: 'user', content: '【本轮岗位 architecture】复核' }] } }
}

test('拒绝预先取消、空计划、重复或非法岗位，不注册临时账户或创建交付物', async t => {
  const { out, signal } = fixture(t)
  const call = t.mock.method(Session.prototype, 'call')
  const reply = t.mock.fn(async () => '不应派工')
  for (const jobs of [[], [review, { ...review, title: '另一个任务' }]]) {
    await assert.rejects(runRound(out, jobs, reply, signal), /岗位编号重复或为空/)
  }
  await assert.rejects(runRound(out, [review], reply, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(runRound(out, [{ ...review, role: '../bad' }], reply, signal), /无效的答复岗位/)
  await assert.rejects(runRound(out, [{ ...review, template: 'unknown' }], reply, signal), /没有对应的本机岗位/)
  assert.equal(call.mock.callCount(), 0)
  assert.equal(reply.mock.callCount(), 0)
  assert.deepEqual(readdirSync(out), [])
})

test('倒序派工先验收再汇总，文件应答、项目交付、导出报告和回执逐字节一致', async t => {
  const { out, signal } = fixture(t)
  const mailbox = localAnswers(out)
  const questions: Question[] = []
  const delivered = new Map<string, Buffer>()
  const history: string[] = []
  let workspace = ''
  let final: AppState | undefined
  observe(t, (action, input, data) => {
    if (action === 'register') {
      assert.equal(data.mode, 'embedded')
      assert.ok(data.session?.accountId)
      workspace = data.settings!.workspace
    }
    if (action === 'state') final = data
    if (action === 'project.accept' || action === 'project.deliver') {
      const role = String(input.taskId)
      const task = data.projects[0].tasks.find(item => item.id === role)!
      assert.equal(task.version, input.version)
      assert.equal(task.status, action === 'project.accept' ? 'accepted' : 'delivered')
      history.push(task.status + '/' + role)
      if (action === 'project.deliver') delivered.set(role, readFileSync(join(workspace, role + '.md')))
    }
  })
  const output = await runRound(out, plan, async (q, abort) => {
    questions.push(q)
    const response = mailbox(q, abort)
    writeFileSync(join(out, 'answers', q.reply), '  \n' + answers[q.role] + '\n', { flag: 'wx' })
    return response
  }, signal)
  assert.ok(workspace && !existsSync(workspace), '临时账户工作区应已清理')
  assert.deepEqual(questions.map(q => q.role), ['architecture', 'synthesis'])
  assert.deepEqual(history, ['accepted/architecture', 'delivered/architecture', 'accepted/synthesis', 'delivered/synthesis'])
  const [source, summary] = questions.map(q => q.input.messages.map(m => m.content).join('\n'))
  assert.ok(source.includes(review.evidence) && source.includes(sha256(review.evidence)))
  assert.ok(summary.includes(answers.architecture))
  assert.ok(!summary.includes(review.evidence))

  const dispatch = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8'))
  const receipts = JSON.parse(readFileSync(join(out, 'receipts.json'), 'utf8'))
  assert.ok(final && dispatch.group)
  assert.equal(final.projects[0].conversationId, dispatch.group)
  assert.ok(final.projects[0].tasks.every(task => task.status === 'delivered'))
  assert.equal(receipts.group, dispatch.group)
  assert.equal(dispatch.requestBinding, 'sha256-transmission-v1')
  assert.equal(verifyRequestBindings(out), 'recomputed')
  assert.equal(new Set(Object.values(receipts.transmissions)).size, questions.length)
  assert.deepEqual(receipts.events, final.projects[0].events)
  assert.deepEqual(receipts.messages, final.messages.map(({ seq, senderName, role, text }) => ({ seq, senderName, role, text })))
  assert.deepEqual(dispatch.steps[0].dependsOn, ['architecture'])
  assert.notEqual(dispatch.steps[0].assigneeId, dispatch.steps[1].assigneeId)
  assert.deepEqual(dispatch.materials, [{ role: 'synthesis' },
    { role: review.role, sources: review.sources, digest: sha256(review.evidence) }])
  assert.equal(receipts.externalRequests, 0)
  assert.deepEqual(receipts.output, output)
  assert.equal(output.length, 2)
  assert.equal(new Set(output.map(row => row.request)).size, 2)
  for (const [i, q] of questions.entries()) {
    const { role, ref } = q
    assert.deepEqual(Object.keys(q).sort(), ['input', 'ref', 'reply', 'role'])
    const id = receipts.transmissions[ref]
    assert.match(id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
    assert.equal(JSON.stringify(q).includes(id), false)
    assert.equal(sha256(JSON.stringify([id, role, q.input])), ref)
    assert.match(ref, /^[a-f0-9]{64}$/)
    assert.equal(q.reply, role + '-' + ref.slice(0, 16) + '.md')
    const request = join(out, 'requests', q.reply.replace(/\.md$/, '.json'))
    assert.deepEqual(JSON.parse(readFileSync(request, 'utf8')), q)
    assert.equal(receipts.provider, q.input.model)
    assert.ok(q.input.messages.some(m => m.role === 'system' && m.content.includes(defaultAgent(role)!.instructions)))
    assert.equal(q.input.messages.findLast(m => m.role === 'user')?.content.startsWith('【本轮岗位 ' + role + '】'), true)
    const report = readFileSync(join(out, 'reports', role + '.md'))
    assert.deepEqual(report, Buffer.from(answers[role]))
    assert.deepEqual(delivered.get(role), report)
    assert.deepEqual(output[i], { role, version: 'v1', hash: sha256(report), request: ref, output: 'reports/' + role + '.md' })
  }
  const [a, b] = questions
  receipts.transmissions[a.ref] = receipts.transmissions[b.ref]
  writeFileSync(join(out, 'receipts.json'), JSON.stringify(receipts))
  assert.throws(() => verifyRequestBindings(out), /传输记录/)
})

test('两个独立岗位可共用助手模板，执行人、证据和 JSON 答复分别关联', async t => {
  const { out, signal } = fixture(t)
  const jobs = ['case-a', 'case-b'].map(role => ({
    role, template: 'assistant', title: '核对 ' + role, evidence: '仅限 ' + role + ' 查看',
  }))
  const prompts = new Map<string, string>()
  const output = await runRound(out, jobs, async q => {
    prompts.set(q.role, JSON.stringify(q.input))
    return JSON.stringify({ role: q.role })
  }, signal)
  const { steps } = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8'))
  assert.notEqual(steps[0].assigneeId, steps[1].assigneeId)
  assert.deepEqual(output.map(row => row.role).sort(), jobs.map(job => job.role))
  for (const job of jobs) {
    const prompt = prompts.get(job.role)!
    for (const other of jobs) assert.equal(prompt.includes(other.evidence), job === other)
    const report = readFileSync(join(out, 'reports', job.role + '.md'), 'utf8')
    assert.deepEqual(JSON.parse(report), { role: job.role })
    assert.equal(output.find(row => row.role === job.role)?.hash, sha256(report))
  }
})

test('应答含受限字段时不接受候选、不启动下游、不生成成功回执', async t => {
  const { out, signal } = fixture(t)
  const roles: string[] = []
  await assert.rejects(runRound(out, plan, async q => {
    roles.push(q.role)
    return '说明\npassword=never-release'
  }, signal), (error: Error) => error.message.includes('architecture 未完成') && !error.message.includes('never-release'))
  assert.deepEqual(roles, ['architecture'])
  noReceipt(out)
})

test('派工中断传给在途应答，迟到正文不计为成功', async t => {
  const { out, signal } = fixture(t)
  const stop = new AbortController()
  const seen: AbortSignal[] = []
  await assert.rejects(runRound(out, plan, async (_, abort) => {
    seen.push(abort)
    stop.abort()
    return '迟到的答复'
  }, AbortSignal.any([stop.signal, signal])), { name: 'AbortError' })
  assert.equal(seen.length, 1)
  assert.ok(seen[0].aborted)
  noReceipt(out)
})

for (const phase of ['register', 'submitted', 'project.accept', 'project.deliver', 'delivered', 'close']) {
  test(phase + ' 返回时收到中断，不再调用后续步骤、签发回执或保留临时工作区', async t => {
    const { out, signal } = fixture(t)
    const stop = new AbortController()
    const afterStop: string[] = []
    let workspace = ''
    observe(t, (action, _, data) => {
      if (stop.signal.aborted) afterStop.push(action)
      if (action === 'register') workspace = data.settings!.workspace
      if (action === phase || action === 'state' && data.projects[0]?.tasks[0]?.status === phase) stop.abort()
    })
    if (phase === 'close') {
      const close = Session.prototype.close
      t.mock.method(Session.prototype, 'close', async function (this: Session) {
        await close.call(this)
        stop.abort()
      })
    }
    await assert.rejects(runRound(out, [review], async () => answers.architecture,
      AbortSignal.any([stop.signal, signal])), { name: 'AbortError' })
    assert.ok(stop.signal.aborted)
    assert.deepEqual(afterStop, [])
    assert.ok(workspace && !existsSync(workspace))
    assert.equal(existsSync(join(out, 'receipts.json')), false)
    // The last status read and teardown happen after the completed report was exported.
    if (phase !== 'delivered' && phase !== 'close') assert.deepEqual(readdirSync(join(out, 'reports')), [])
  })
}

for (const [fault, reason] of [
  ['岗位', /派工岗位与出题范围不符/], ['候选正文', /原始答复回执/], ['交付文件', /交付后读回的文件/],
] as const) {
  test(fault + '失配时终止核对，不为不一致的结果出具回执', async t => {
    const { out, signal } = fixture(t)
    const actions: string[] = []
    observe(t, (action, _, data) => {
      actions.push(action)
      const task = data.projects[0]?.tasks[0]
      if (action === 'state' && task?.status === 'submitted') {
        if (fault === '岗位') task.assigneeId = 'other-actor'
        if (fault === '候选正文') task.text += '已被替换'
      }
      if (action === 'project.deliver' && fault === '交付文件') {
        const path = join(data.settings!.workspace, 'architecture.md')
        assert.equal(readFileSync(path, 'utf8'), '审查记录\uFFFD')
        // A lossy UTF-8 read would still equal the original text after corruption.
        const corrupted = Buffer.concat([Buffer.from('审查记录'), Buffer.from([0xff])])
        assert.equal(corrupted.toString('utf8'), '审查记录\uFFFD')
        writeFileSync(path, corrupted)
      }
    })
    const answer = fault === '交付文件' ? '审查记录\uFFFD' : answers.architecture
    await assert.rejects(runRound(out, [review], async () => answer, signal), reason)
    assert.equal(actions.includes('project.accept'), fault === '交付文件')
    assert.equal(actions.includes('project.deliver'), fault === '交付文件')
    noReceipt(out)
  })
}

test('进程内模型只接收指定地址、岗位和模型的一次性请求，拒绝携带凭证或复用编号', async t => {
  const replies: Question[] = []
  const port = new InProcessModel(['architecture'], async q => { replies.push(q); return answers.architecture })
  t.after(() => port.close())
  const url = port.endpoint + '/chat/completions'
  const input = { model: port.name, messages: [{ role: 'user', content: '【本轮岗位 architecture】复核' }] }
  const headers = { 'X-Client-Request-Id': 'dispatch-1' }
  const init = { method: 'POST', headers, body: JSON.stringify(input) }
  const send = (change: RequestInit = {}) => port.fetch(url, { ...init, ...change })
  assert.equal((await port.fetch(url + '/other', init)).status, 400)
  for (const change of [
    { method: 'GET' }, { headers: {} }, { headers: { ...headers, Authorization: 'Bearer never-release' } },
    { body: JSON.stringify({ ...input, model: 'other' }) }, { body: init.body.replace('architecture', 'synthesis') },
  ]) assert.equal((await send(change)).status, 400)
  assert.equal(replies.length, 0)
  assert.equal((await send()).status, 200)
  assert.equal((await send()).status, 400)
  assert.equal(replies.length, 1)
  const ref = sha256(JSON.stringify(['dispatch-1', 'architecture', input]))
  assert.equal(replies[0].ref, ref)
  assert.deepEqual(port.receipts, [{ ref, role: 'architecture', digest: sha256(answers.architecture) }])
  assert.equal(port.transmissionId(ref), 'dispatch-1')
  assert.equal(port.pending.size, 0)
})

test('空、超长、不可复制或抛错的应答均清除在途记录，不写回执', async t => {
  const port = new InProcessModel(['architecture'], async q => {
    const content = q.input.messages[0].content
    if (content.endsWith('抛错')) throw new Error('应答失败')
    if (content.endsWith('超长')) return '文'.repeat(64_001)
    return content.endsWith('空白') ? '  \n ' : '不完整\u0000文本'
  })
  t.after(() => port.close())
  for (const [i, text] of ['空白', '超长', '二进制', '抛错'].entries()) {
    const reply = sendRequest(port, String(i), text)
    if (text === '抛错') await assert.rejects(reply, /应答失败/)
    else assert.equal((await reply).status, 400)
    assert.equal(port.pending.size, 0)
    assert.deepEqual(port.receipts, [])
  }
})

test('关闭模型时中断在途请求，迟到的正常正文不会补记回执，关闭后不再派工', async t => {
  const answer = Promise.withResolvers<string>()
  const signals: AbortSignal[] = []
  const port = new InProcessModel(['architecture'], async (_, abort) => {
    signals.push(abort)
    return answer.promise
  })
  t.after(() => port.close())
  const pending = sendRequest(port, 'first')
  assert.equal(port.pending.size, 1)
  const [ref] = port.pending.keys()
  assert.equal(port.transmissionId(ref), undefined)
  assert.equal((await sendRequest(port, 'first')).status, 400)
  port.close()
  assert.ok(signals[0].aborted)
  await assert.rejects(pending, { name: 'AbortError' })
  answer.resolve(answers.architecture)
  await answer.promise
  assert.equal((await sendRequest(port, 'second')).status, 400)
  assert.equal(signals.length, 1)
  assert.equal(port.pending.size, 0)
  assert.deepEqual(port.receipts, [])
  assert.equal(port.transmissionId(ref), undefined)
})

test('本地文件应答拒绝越界文件名、预存答复及非独立普通文件', async t => {
  const { out, signal } = fixture(t)
  const mailbox = localAnswers(out)
  const stale = question(sha256('previous'))
  const path = join(out, 'answers', stale.reply)
  writeFileSync(path, '上轮答复', { flag: 'wx' })
  await assert.rejects(mailbox({ ...stale, reply: '../' + stale.reply }, signal), /答复编号无效/)
  await assert.rejects(mailbox(stale, signal), /不复用旧答复/)
  assert.deepEqual(readdirSync(join(out, 'requests')), [])
  const current = question(sha256('current'))
  const output = join(out, 'answers', current.reply)
  const pending = mailbox(current, signal)
  try {
    linkSync(path, output)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('此环境禁止创建硬链接，改测以同名目录冒充答复文件。')
    mkdirSync(output)
  }
  await assert.rejects(pending, /答复文件无效/)
  assert.equal(readFileSync(path, 'utf8'), '上轮答复')
})

test('预先中断不留下新请求，稳定保存的无效 UTF-8 答复不能按替换字符接收', async t => {
  const { out, signal } = fixture(t)
  const mailbox = localAnswers(out)
  const q = question(sha256('invalid-encoding'))
  await assert.rejects(mailbox(q, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(readdirSync(join(out, 'requests')), [])
  const pending = mailbox(q, signal)
  writeFileSync(join(out, 'answers', q.reply), Buffer.from([0xe4, 0xb8]), { flag: 'wx' })
  await assert.rejects(pending, /UTF-8/)
})
