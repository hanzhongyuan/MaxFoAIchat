import assert from 'node:assert/strict'
import { formatKnowledgeItem, type KnowledgeItem } from '../../knowledge/index.ts'

const ref = { scopeId: 'specs', sourceId: 'guide', sourceRev: 'R8' }
function item(): KnowledgeItem {
  return {
    ...ref, entryId: 'line-limit', revision: 1, title: '导出手册', chapterTitles: ['限制'],
    text: '每批最多 500 行。', conditions: [], level: 1, confidence: 'high', reason: '原文已核对',
    evidence: [{ ...ref, chapterId: 'limits', start: 0, end: 11, digest: 'quote' }],
    conflicts: [], related: [], gaps: [], historical: false,
  }
}

export const cases = {
  '原文附带可定位的版本和出处': () => {
    const row = item()
    const rendered = formatKnowledgeItem(row)
    for (const value of [row.title, row.sourceRev, row.text, row.evidence[0].chapterId]) assert.ok(rendered.includes(value))
  },
  '推断保留适用条件和缺失证据': () => {
    const rendered = formatKnowledgeItem({
      ...item(), text: '需要分为两批。', conditions: ['仅限桌面端'], level: 3, confidence: 'low',
      reason: '尚未验证', gaps: ['缺少附录 B'],
    })
    for (const value of ['需要分为两批。', '仅限桌面端', '缺少附录 B']) assert.ok(rendered.includes(value))
  },
}
