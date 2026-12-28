import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Intelligence } from '../src/host/intelligence.ts'
import { TaskModels } from '../src/host/task-model.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('同项目只切换指定任务的场景提示词，重启后各任务沿用所选版本，已完成章节不重写', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-prompts-'))
  t.after(() => dir.remove())
  const accountId = 'owner'
  const scopeId = 'reports'
  const actorId = 'writer'
  const calls: { messages: { role: string, content: string }[] }[] = []
  const chapter = { actorId, scopeId, taskId: 'monthly', requestId: randomUUID(), prompt: '写第一章' }

  async function withHost(run: (brain: Intelligence, tasks: TaskModels) => Promise<void>) {
    const store = SqliteStore.forAccount(dir.path, accountId)
    const brain = new Intelligence(store, {
      accountId, deviceId: 'desktop', canRun: () => true, memory: async () => [],
      agents: () => [{ id: actorId, ownerId: accountId, ownerName: '本人', name: '小程', role: '撰稿', shared: false }],
      settings: () => ({
        workspace: dir.path, notifications: false, retryCount: 0, retentionDays: 0, skillDepth: 1,
        model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'fixture', effort: 'default', roles: ['chat'] },
      }),
      modelPort: { fetch: async (_, init) => {
        calls.push(JSON.parse(String(init?.body)))
        return Response.json({ choices: [{ finish_reason: 'stop', message: {
          role: 'assistant', content: '候选章节' + calls.length,
        } }] })
      } },
    })
    try {
      await brain.start()
      await run(brain, new TaskModels(store, accountId))
    } finally {
      await brain.close()
      store.close()
    }
  }

  async function check(brain: Intelligence, taskId: string, scene: string, requestId = randomUUID()) {
    const index = calls.length
    await brain.answer({ ...chapter, taskId, requestId })
    assert.equal(calls.length, index + 1)
    const system = calls[index].messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
    assert.deepEqual(system.match(/小程按[^。]+写作。/gu), ['小程按' + scene + '写作。'], taskId)
  }

  await withHost(async (brain, tasks) => {
    await brain.manage('prompt.save', { id: 'scene', version: 1, text: '{{name}}按时间写作。' })
    await check(brain, 'monthly', '时间', chapter.requestId)
    await check(brain, 'weekly', '时间')
    await brain.manage('prompt.save', { id: 'scene', version: 2, text: '{{name}}按部门写作。' })
    await check(brain, 'quarterly', '部门')
    await check(brain, 'monthly', '时间')

    const workId = tasks.key(scopeId, 'monthly')
    const switched = brain.prompts.manager.switchToCurrent({ id: 'scene', purpose: 'chat', workId, variables: { name: '小程' } })
    assert.equal(switched.revision, 3)
    await check(brain, 'monthly', '部门')
    await check(brain, 'weekly', '时间')
    // Advance the default again so losing the explicit selection on restart is observable.
    await brain.manage('prompt.save', { id: 'scene', version: 3, text: '{{name}}按风险写作。' })
  })

  await withHost(async brain => {
    const before = calls.length
    assert.equal(await brain.answer(chapter), '候选章节1')
    assert.equal(calls.length, before)
    await check(brain, 'monthly', '部门')
    await check(brain, 'weekly', '时间')
    await check(brain, 'quarterly', '部门')
    await check(brain, 'annual', '风险')
  })
})
