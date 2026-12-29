import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { SkillLibrary } from '../../skills/library.ts'

const owner = { agentId: 'writer', scopeId: 'reports' }
const document = { name: '编号核对', summary: '检查重复编号', instructions: '列出重复项' }

export const cases = {
  '新旧草稿分别保留且不会自动选用': () => {
    const store = new SqliteStore()
    try {
      const library = new SkillLibrary(store)
      const first = library.draft(owner, document)
      const next = library.draft(owner, { ...document, summary: '检查重复编号与空值' }, first)
      assert.equal(next.skillId, first.skillId)
      assert.ok(next.revision > first.revision)
      const rows = library.history(owner, first.skillId)
      assert.equal(rows.find(row => row.revision === first.revision)?.summary, document.summary)
      assert.equal(rows.find(row => row.revision === next.revision)?.summary, '检查重复编号与空值')
      assert.equal(library.current(owner, first.skillId), undefined)
      assert.throws(() => library.load(owner, next))
    } finally { store.close() }
  },
  '其他智能体不能浏览或修订未共享的技能': () => {
    const store = new SqliteStore()
    try {
      const library = new SkillLibrary(store)
      const ref = library.draft(owner, document)
      const peer = { ...owner, agentId: 'reviewer' }
      assert.deepEqual(library.history(peer, ref.skillId), [])
      assert.throws(() => library.draft(peer, document, ref))
      assert.equal(library.history(owner, ref.skillId).length, 1)
    } finally { store.close() }
  },
}
