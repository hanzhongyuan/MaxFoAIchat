import assert from 'node:assert/strict'
import { PromptManager } from '../../roles/index.ts'
import { withProjectStore } from './helpers/project.ts'

const prompt = { id: 'writer', purpose: 'chat', kind: 'scene' as const, text: '请按{{style}}书写' }
const input = () => ({ id: 'writer', purpose: 'chat', workId: 'report', variables: { style: '正式' } })

export const cases = {
  '变量只替换一次，缺少参数或用途不符时拒绝渲染': () => withProjectStore(db => {
    const manager = new PromptManager(db, { accountId: 'alice' })
    const version = manager.draft({ ...prompt })
    manager.activate(version.id, version.revision)
    assert.equal(manager.render(input()).text, '请按正式书写')
    assert.equal(manager.render({ ...input(), variables: { style: '{{next}}' } }).text, '请按{{next}}书写')
    assert.throws(() => manager.render({ ...input(), variables: {} }))
    assert.throws(() => manager.render({ ...input(), purpose: 'review' }))
  }),
  '已开始的工作沿用原版本，新工作采用新版本': () => withProjectStore(db => {
    const manager = new PromptManager(db, { accountId: 'alice' })
    const first = manager.draft({ ...prompt })
    manager.activate(first.id, first.revision)
    assert.equal(manager.render(input()).revision, first.revision)
    const second = manager.draft({ ...prompt, text: '请只写摘要' })
    manager.activate(second.id, second.revision)
    assert.notEqual(first.revision, second.revision)
    assert.equal(manager.render(input()).revision, first.revision)
    assert.equal(manager.render({ ...input(), workId: 'new-report' }).revision, second.revision)
    assert.equal(manager.switchToCurrent(input()).revision, second.revision)
  }),
}
