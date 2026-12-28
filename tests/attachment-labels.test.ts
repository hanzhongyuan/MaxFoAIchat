import test from 'node:test'
import assert from 'node:assert/strict'
import * as view from '../ui/view.ts'
import type { Message } from '../src/shared/api.ts'

type Row = Pick<Message, 'id' | 'conversationId' | 'seq' | 'status' | 'attachment'>
function item(id: string, seq: number, name = '市集借用.csv', conversationId = 'books', status: Message['status'] = 'sent'): Row {
  return { id, seq, status, conversationId, attachment: { id: 'file-' + id, name, size: 134 } }
}
const labels = (rows: readonly Row[]) => {
  const compute = Reflect.get(view, 'attachmentLabels') as ((rows: readonly Row[]) => Map<string, string>) | undefined
  assert.equal(typeof compute, 'function', '同名附件缺少可见的消息编号')
  return compute!(rows)
}

test('同名同大小附件按会话中的消息编号辨认，分页补齐、重新加载不改变已有编号', () => {
  const a = item('old', 11), b = item('revised', 26), c = item('updated', 33)
  assert.deepEqual([...labels([b, c])], [['revised', '消息 #26'], ['updated', '消息 #33']])
  assert.deepEqual(labels([a, b, c]), new Map([['old', '消息 #11'], ['revised', '消息 #26'], ['updated', '消息 #33']]))
  assert.deepEqual(labels([c, b, a]), labels([a, b, c]))
  assert.deepEqual(labels([c]), new Map())
})

test('同一消息重复、同名跨群、未发送及正文不作为另一份附件', () => {
  const a = item('old', 11)
  const other = item('other', 11, '市集借用.csv', 'elsewhere')
  const pending = ['pending','checking','failed','generating','syncing'].map((status, i) =>
    item('p' + i, 22 + i, '市集借用.csv', 'books', status as Message['status']))
  const rows = [a, structuredClone(a), other, ...pending, item('noSeq', 0), item('different', 8, '归还.csv'),
    {id: 'plain', conversationId: 'books', seq: 20}]
  assert.deepEqual(labels(rows), new Map())
  assert.deepEqual(labels([...rows, item('now', 35)]), new Map([['old', '消息 #11'], ['now', '消息 #35']]))
})

test('扩展名大小写和 Unicode 等价拼写可匹配，原始文件名与下载编号不被改写', () => {
  const rows = [item('a', 2, 'résumé.csv'), item('b', 9, 're\u0301sume\u0301.CSV')]
  const before = structuredClone(rows)
  assert.deepEqual(labels(rows), new Map([['a', '消息 #2'], ['b', '消息 #9']]))
  assert.deepEqual(rows, before)
})
