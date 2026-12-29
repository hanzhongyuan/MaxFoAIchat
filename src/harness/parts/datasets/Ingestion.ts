import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { Ingestion } from '../../knowledge/ingestion.ts'
import { Books } from '../../knowledge/repository.ts'

const source = () => ({
  scopeId: 'manuals', sourceId: 'guide', sourceRev: 'A', operationId: 'add', title: '说明', text: '共十页。',
})

export const cases = {
  '重复登记相同操作只产生一份阅读计划': () => {
    const db = new SqliteStore()
    try {
      const repo = new Books(db, { authorize: () => true })
      const ingestion = new Ingestion(repo)
      assert.equal(ingestion.register(source()), true)
      assert.equal(ingestion.register(source()), false)
      assert.equal(repo.visible(source().scopeId, undefined, true).length, 1)
      assert.equal(repo.read(source()).chapters[0].text, source().text)
    } finally { db.close() }
  },
  '按阶段续读完成核对后不重复请求': async () => {
    const db = new SqliteStore()
    try {
      const repo = new Books(db, { authorize: () => true, maxStagesPerBatch: 1 })
      const ingestion = new Ingestion(repo)
      const input = source()
      ingestion.register(input)
      await ingestion.resume(input)
      assert.equal(repo.read(input).attempts, 1)
      const resumed = new Ingestion(repo)
      await resumed.resume(input)
      await resumed.resume(input)
      const complete = repo.read(input)
      assert.ok(complete.cross)
      assert.ok(complete.fragments[0].checked?.some(item => item.text === input.text))
      await resumed.resume(input)
      assert.equal(repo.read(input).attempts, complete.attempts)
    } finally { db.close() }
  },
}
