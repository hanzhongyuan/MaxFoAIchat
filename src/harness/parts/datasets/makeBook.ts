import assert from 'node:assert/strict'
import { makeBook } from '../../knowledge/reading.ts'

const source = { scopeId: 'library', sourceId: 'manual', sourceRev: '1', title: '导出手册', operationId: 'add' }

export const cases = {
  '片段按原文位置重组时不丢字符也不截断代理对': () => {
    const text = '表格📑共十行。\n第二列是单价。'
    const book = makeBook({ ...source, chapters: [{ id: 'sheet', title: '说明', text }] }, 3)
    assert.equal(book.chapters[0].text, text)
    assert.ok(book.fragments.length > 1)
    let end = 0
    for (const part of book.fragments) {
      assert.equal(part.chapterId, 'sheet')
      assert.equal(part.start, end)
      assert.ok(part.end > part.start)
      assert.ok(text.slice(part.start, part.end).isWellFormed())
      end = part.end
    }
    assert.equal(end, text.length)
  },
  '重复章节编号不能产生歧义引文': () => {
    const chapters = [{ id: 'a', title: '正文', text: '共十行。' }, { id: 'a', title: '附录', text: '共六行。' }]
    assert.throws(() => makeBook({ ...source, chapters }, 100))
  },
}
