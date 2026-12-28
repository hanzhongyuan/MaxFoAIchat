import assert from 'node:assert/strict'
import { test } from 'node:test'
import { expected, grade } from './case.ts'

// These mutations test the scorer only. They are never submitted to a model or a product session.
for (const lang of ['zh', 'en'] as const) {
  test(lang + ' rejects stale headings, old counts, inverted lead and stale citations', () => {
    const old = expected('estimate')[lang]
    const next = expected('signed')[lang]
    const correct = next.join('\n')
    grade('signed', lang, correct)
    for (const [i, line] of next.entries()) {
      assert.throws(() => grade('signed', lang, correct.replace(line, old[i])))
    }
    for (const pair of [['125', '159'], ['59', '86'], ['66', '73'], ['7', '13'],
      ['S-HW18', 'P-HW18'], ['S-SQ18', 'P-SQ18'], ['S-HW18', 'S-SQ18']]) {
      const wrong = correct.replace(pair[0], pair[1])
      assert.notEqual(correct, wrong)
      assert.throws(() => grade('signed', lang, wrong))
    }
    assert.throws(() => grade('signed', lang, correct + '\nRACK-718'))
    assert.throws(() => grade('signed', lang, correct.replace(next[2], '')))
    const inverted = lang === 'zh' ? '松桥比河湾多 7 箱。' : 'Pine Bridge exceeded River Bend by 7 boxes.'
    assert.throws(() => grade('signed', lang, correct.replace(next[2], inverted)))
  })
}
