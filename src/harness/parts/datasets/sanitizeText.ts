import assert from 'node:assert/strict'
import { sanitizeText } from '../../copies/index.ts'

export const cases = {
  '文本与字节输入保留原有内容和换行': () => {
    const text = '目录 1\n销量 88 件\n总额 542.50 元'
    for (const input of [text, Buffer.from(text)]) {
      assert.deepEqual(sanitizeText(input), { text, status: 'complete', gaps: [] })
    }
  },
  '记录受字节上限截断时返回明确缺口': () => {
    const value = sanitizeText('二月', { maxBytes: 5 })
    assert.equal(value.status, 'restricted')
    assert.equal(value.text, '')
    assert.ok(value.gaps.some(row => row.reason === 'limit'))
  },
}
