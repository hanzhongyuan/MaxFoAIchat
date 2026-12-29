import assert from 'node:assert/strict'
import { createTextStats } from '../../tools/index.ts'
import { executionContext } from './helpers/tools.ts'

export const cases = {
  '空文本返回零行零字节': async () => {
    const tool = createTextStats()
    assert.equal(tool.name, 'text_stats')
    assert.equal(tool.effect, 'read')
    const result = await tool.execute({ text: '' }, executionContext())
    assert.deepEqual(result.output, { characters: 0, lines: 0, bytes: 0 })
  },
  '汉字和表情按码点计数，回车换行算一个换行': async () => {
    const result = await createTextStats().execute({ text: '甲\r\n😀B' }, executionContext())
    assert.deepEqual(result.output, { characters: 5, lines: 2, bytes: 10 })
  },
}
