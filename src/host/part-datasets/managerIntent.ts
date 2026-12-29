import assert from 'node:assert/strict'
import { managerIntent } from '../../app/automation/manager-intent.ts'

function classify(text: string) {
  const intent = managerIntent(text)
  assert.equal(typeof intent.body, 'string')
  for (const key of ['addressed', 'declined', 'follow', 'supplement', 'canOpen', 'greeting'] as const) {
    assert.equal(typeof intent[key], 'boolean', key)
  }
  return intent
}

export const cases = {
  '明确点名管理员并提出问题'() {
    const intent = classify('@管理员 请问谁负责月报？')
    assert.ok(intent.addressed && intent.follow && !intent.declined)
    assert.ok(intent.body.includes('月报'))
  },
  '明确要求不用回复的备忘'() {
    const intent = classify('仅作记录，不用回复。')
    assert.ok(intent.declined && !intent.follow && !intent.canOpen)
  },
  '空白消息不触发问答'() {
    const intent = classify('  \n ')
    assert.ok(!intent.body.trim() && !intent.canOpen && !intent.follow)
  },
}
