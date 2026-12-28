import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { InProcessModel, localAnswers } from '../scripts/review/bridge.ts'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

function fixture(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'review-capture-'))
  t.after(() => dir.remove())
  const network = t.mock.method(globalThis, 'fetch', async () => assert.fail('禁止外部请求'))
  t.after(() => assert.equal(network.mock.callCount(), 0))
  const role = 'architecture'
  const port = new InProcessModel([role], localAnswers(dir.path))
  t.after(() => port.close())
  const id = randomUUID()
  const input = { model: port.name, messages: [{ role: 'user', content: '【本轮岗位 architecture】复核' }] }
  const ref = sha256(JSON.stringify([id, role, input]))
  const reply = role + '-' + ref.slice(0, 16) + '.md'
  const answers = join(dir.path, 'answers', reply)
  const captured = join(dir.path, 'captured', reply)
  const send = (signal = AbortSignal.timeout(10_000)) => port.fetch(port.endpoint + '/chat/completions', {
    method: 'POST', headers: { 'X-Client-Request-Id': id }, body: JSON.stringify(input), signal,
  })
  function unreceived() {
    assert.deepEqual(port.receipts, [])
    assert.equal(port.transmissionId(ref), undefined)
    assert.equal(port.pending.size, 0)
  }
  return { out: dir.path, port, id, role, ref, reply, answers, captured, send, unreceived }
}

test('模型接收时独立留存完整 UTF-8 字节，编辑原件或重发请求均不改变留存与正文回执', async t => {
  const { out, port, id, role, ref, reply, answers, captured, send } = fixture(t)
  const pending = send()
  assert.equal(port.pending.get(ref)?.reply, reply)
  assert.equal((await send()).status, 400)
  assert.equal(existsSync(captured), false)
  const raw = Buffer.from('\uFEFF  \r\n第一行  \r\n\t第二行 🧪\n第三行  \r\n\t', 'utf8')
  const content = '第一行  \r\n\t第二行 🧪\n第三行'
  writeFileSync(answers, raw, { flag: 'wx' })
  const response = await pending
  assert.equal(response.status, 200)
  assert.equal((await response.json()).choices[0].message.content, content)
  const check = () => {
    assert.deepEqual(port.receipts, [{ role, ref, digest: sha256(content) }])
    assert.equal(port.transmissionId(ref), id)
    assert.equal(port.pending.size, 0)
    assert.ok(existsSync(captured), '答复已接收，缺少 captured/' + reply)
    assert.deepEqual(readFileSync(captured), raw)
  }
  check()
  assert.deepEqual(readFileSync(answers), raw)
  writeFileSync(answers, '交付后修改的正文')
  assert.equal((await send()).status, 400)
  check()
  assert.deepEqual(readdirSync(join(out, 'captured')), [reply])
})

test('空白答复保持待收，取消后补交正文不留存也不签收', async t => {
  const { port, answers, captured, send, unreceived } = fixture(t)
  const stop = new AbortController()
  const pending = send(stop.signal)
  writeFileSync(answers, '   \r\n\t', { flag: 'wx' })
  await delay(800) // 经过两次 300 ms 的稳定读取
  assert.equal(port.pending.size, 1)
  assert.equal(existsSync(captured), false)
  stop.abort()
  writeFileSync(answers, '迟到的正文')
  await assert.rejects(pending, { name: 'AbortError' })
  unreceived()
  assert.equal(existsSync(captured), false)
})

test('派工前预填的答复不签收也不留存', async t => {
  const { out, answers, captured, send, unreceived } = fixture(t)
  writeFileSync(answers, '旧答复', { flag: 'wx' })
  await assert.rejects(send(), /不复用旧答复/)
  unreceived()
  assert.deepEqual(readdirSync(join(out, 'requests')), [])
  assert.equal(existsSync(captured), false)
})

test('接收前出现同名留存时不能覆盖旧记录或签发新回执', async t => {
  const { out, answers, captured, send, unreceived } = fixture(t)
  const pending = send()
  mkdirSync(join(out, 'captured'), { recursive: true })
  writeFileSync(captured, '已有记录', { flag: 'wx' })
  writeFileSync(answers, '新正文', { flag: 'wx' })
  const response = await pending.catch(() => undefined)
  assert.equal(readFileSync(captured, 'utf8'), '已有记录')
  unreceived()
  if (response) assert.equal(response.ok, false)
})

test('稳定读取后被模型拒收的正文不作为实收原件保存', async t => {
  const { answers, captured, send, unreceived } = fixture(t)
  const pending = send()
  writeFileSync(answers, '不完整\u0000文本', { flag: 'wx' })
  assert.equal((await pending).status, 400)
  unreceived()
  assert.equal(existsSync(captured), false)
})
