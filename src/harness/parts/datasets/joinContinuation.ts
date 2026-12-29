import assert from 'node:assert/strict'
import { joinContinuation } from '../../model/index.ts'

export const cases = {
  '原文与续文有重叠时只保留一份': () => {
    assert.equal(joinContinuation('第一章。经营收入', '经营收入增长。'), '第一章。经营收入增长。')
  },
  '完整重复的答复不会增长': () => {
    assert.equal(joinContinuation('摘要已完成', '摘要已完成'), '摘要已完成')
  },
  '无重叠时保留新段的缩进和换行': () => {
    assert.equal(joinContinuation('摘要', '\n  1. 金额'), '摘要\n  1. 金额')
  },
}
