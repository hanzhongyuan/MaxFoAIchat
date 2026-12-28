import assert from 'node:assert/strict'
import test from 'node:test'
import { verifySourcePath, verifyTimeline } from '../scripts/scenarios/joint-review/verify.ts'

test('复审阶段和材料选择共用路径范围，包含页面宿主和测试', () => {
  for (const name of ['ui/host.ts', 'tests/ui-polling.test.ts', 'docs/verification/p25-live.md',
    'scripts/scenarios/annual/ledger.csv', 'src/app/automation/index.ts']) {
    assert.doesNotThrow(() => verifySourcePath(name))
  }
  for (const name of ['ui/../README.md', 'artifacts/response.md', 'ui/host.exe', 'ui/.hidden.ts',
    'ui//host.ts', 'ui/a..b.ts', 'docs/a.md\n', 'ui/host.ts?file', 'C:/ui/host.ts', 'tests/read.sql']) {
    assert.throws(() => verifySourcePath(name))
  }
})

// No local archives or live project needed. Indexes in checks below are zero-based.
function example() {
  const steps = [
    { id: 'memory', title: '【本轮岗位 memory】核对记忆', version: 'v1' },
    { id: 'harness', title: '【本轮岗位 harness】核对工具', version: 'v2' },
  ]
  const reminder = '请说明当前进度或需要的帮助。'
  const events = [
    { text: '本群已配备独立 AI 管理员。', at: 1 }, { text: '项目计划', at: 2 },
    { text: '已接手' + steps[0].title, at: 1_000 }, { text: '已接手' + steps[1].title, at: 50_000 },
  ]
  const messages = [{ seq: 1, senderName: 'AI 管理员', role: '管理员', text: '工作计划' }]
  for (const [i, { title, version }] of steps.entries()) {
    const at = i === 0 ? 181_000 : 231_000
    const prefix = '「' + title + '」'
    const seq = messages.length + 1
    events.push({ text: reminder, at }, { text: title + ' 已提交候选，等待验收。', at: at + 1 },
      { text: title + ' 已验收。', at: at + 2 }, { text: title + ' 已正式交付。', at: at + 3 })
    messages.push({ ...messages[0], seq, text: prefix + reminder },
      { seq: seq + 1, senderName: '成员' + i, role: '复核', text: prefix + version + ' 候选稿已生成，请在任务中预览验收。' },
      { ...messages[0], seq: seq + 2, text: prefix + version + ' 已验收，尚未写入正式目录。' },
      { ...messages[0], seq: seq + 3, text: prefix + version + ' 已正式交付。' })
  }
  const renumber = () => messages.forEach((message, i) => { message.seq = i + 1 })
  return { steps, events, messages, renumber, verify: () => verifyTimeline(steps, events, messages) }
}

test('催办恰满三分钟生效，保留原事件序号、群序号及两次不同的等待时间', () => {
  const { tasks, followUps } = example().verify()
  assert.deepEqual(followUps, [
    { id: 'memory', event: 5, seq: 2, at: 181_000, elapsedMs: 180_000 },
    { id: 'harness', event: 9, seq: 6, at: 231_000, elapsedMs: 181_000 },
  ])
  assert.deepEqual(tasks.map(t => [t.started, t.submitted, t.accepted, t.delivered]), [[3, 6, 7, 8], [4, 10, 11, 12]])
})

test('未触发催办时仍要求每个任务四条事件、三条消息', () => {
  const { events, messages, renumber, verify } = example()
  events.splice(8, 1)
  events.splice(4, 1)
  for (const event of events.slice(4)) event.at -= 100_000
  messages.splice(5, 1)
  messages.splice(1, 1)
  renumber()
  assert.deepEqual(verify().followUps, [])
  messages.pop()
  assert.throws(verify, /版本或回执不符/)
})

test('一次复核有两项到期时，按计划顺序在同一时间催办，拒绝漏项、拆改时间或错岗', () => {
  const { events, messages, renumber, verify } = example()
  events[3].at = events[2].at
  assert.throws(verify, /同次复核的催办数量或时间不符/)
  const second = events.splice(8, 1)[0]
  events.splice(5, 0, second)
  messages.splice(2, 0, messages.splice(5, 1)[0])
  renumber()
  second.at = events[4].at + 1
  assert.throws(verify, /同次复核的催办数量或时间不符/)
  second.at = events[4].at
  assert.deepEqual(verify().followUps.map(f => f.id), ['memory', 'harness'])
  messages.splice(1, 0, messages.splice(2, 1)[0])
  renumber()
  assert.throws(verify, /催办目标或文案不符/)
})

const invalid: [string, (data: ReturnType<typeof example>) => void][] = [
  ['早一毫秒', ({ events }) => { events[4].at-- }],
  ['时间倒序', ({ events }) => { events[4].at += 2 }],
  ['冒用显示名', ({ messages }) => { messages[1].role = '普通成员' }],
  ['冒用管理员角色', ({ messages }) => { messages[1].senderName = '成员0' }],
  ['已接手但尚未到催办时间的另一岗位', ({ messages }) => { messages[1].text = messages[5].text }],
  ['已经交付的岗位', ({ messages }) => { messages[5].text = messages[1].text }],
  ['篡改完整标题', ({ messages }) => { messages[1].text = messages[1].text.replace('核对记忆', '整理记忆') }],
  ['事件与群消息一起改文案', ({ events, messages }) => { events[4].text += '！'; messages[1].text += '！' }],
  ['事件遗漏', ({ events }) => { events.splice(4, 1) }],
  ['群消息遗漏', ({ messages, renumber }) => { messages.splice(1, 1); renumber() }],
  ['复制整对催办', ({ events, messages, renumber }) => {
    events.splice(4, 0, { ...events[4] })
    messages.splice(1, 0, { ...messages[1] })
    renumber()
  }],
  ['调换消息并重排序号', ({ messages, renumber }) => {
    const submitted = messages.splice(2, 1)[0]
    messages.splice(1, 0, submitted)
    renumber()
  }],
  ['未记录的额外项目事件', ({ events }) => { events.push({ text: '其他操作', at: 300_000 }) }],
  ['多出的管理员消息', ({ messages }) => { messages.push({ ...messages[1], seq: 10 }) }],
  ['重复群序号', ({ messages }) => { messages[1].seq = 1 }],
  ['伪造候选版本', ({ messages }) => { messages[6].text = messages[6].text.replace('v2', 'v1') }],
]
for (const [name, change] of invalid) {
  test('联合复核拒绝' + name, () => {
    const data = example()
    change(data)
    assert.throws(data.verify, assert.AssertionError)
  })
}
