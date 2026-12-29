import assert from 'node:assert/strict'
import { RecordGuard } from '../../copies/index.ts'

export const cases = {
  '按单字节写入多字节文本后完整还原': () => {
    const text = '销售量 📈 +12%\n第二行'
    const guard = new RecordGuard({ maxBytes: Buffer.byteLength(text) })
    for (const byte of Buffer.from(text)) guard.write(Uint8Array.of(byte))
    assert.deepEqual(guard.finish(), { text, status: 'complete', gaps: [] })
  },
  '截断的 UTF-8 尾部标为编码缺失': () => {
    const guard = new RecordGuard()
    guard.write('正文')
    guard.write(Uint8Array.of(0xe5, 0x8d))
    const result = guard.finish()
    assert.equal(result.status, 'restricted')
    assert.equal(result.text, '')
    assert.ok(result.gaps.some(row => row.reason === 'encoding'))
  },
}
