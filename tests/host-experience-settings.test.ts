import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCloud } from '../src/cloud/index.ts'
import { ExperienceManager } from '../src/harness/skills/index.ts'
import { installation, saveSettings, settings, validateSettings } from '../src/host/config.ts'
import { Learning } from '../src/host/learning.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Input, TaskView } from '../src/shared/api.ts'

test('账号设置保留旧版 K，拒绝非数值、负数和无穷值，切换账号与重启后各自生效', async t => {
  // The expanded Windows Store temp path can exceed SQLite's WAL path limit.
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100 ? import.meta.dirname : tmpdir()
  const dir = mkdtempDisposableSync(join(root, 'xp-'))
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const db = new SqliteStore()
  const cloud = createCloud(db)
  let session = new Session(config, cloud)
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const run = async (action: string, input: Input = {}) => (await session.call(action, input)).data
  const alice = { username: '旧账号', password: randomUUID() }
  const bob = { username: '新账号', password: randomUUID() }
  const first = await run('register', alice)
  assert.equal(first.settings?.recommendationOffset, 2)
  const id = first.session!.accountId
  await run('logout')

  // The desktop previously stored general settings without K. The experience
  // service could already have an account-local override of its own.
  const old = SqliteStore.forAccount(join(config.home, 'accounts'), id)
  try {
    const { recommendationOffset: _, ...legacy } = first.settings!
    old.set('app.settings', 'current', { ...legacy, retryCount: 7 })
    new ExperienceManager(old).setRecommendationOffset(0.5)
  } finally { old.close() }
  const resumed = (await run('login', alice)).settings!
  assert.equal(resumed.recommendationOffset, 0.5)
  assert.equal(resumed.retryCount, 7)
  const { recommendationOffset: _, ...previousClient } = resumed
  const saved = (await run('settings.save', { settings: { ...previousClient, retryCount: 4 } })).settings!
  assert.equal(saved.recommendationOffset, 0.5)
  assert.equal(saved.retryCount, 4)
  for (const value of ['2', '', true, false, null, undefined, {}, [], -0.1, NaN, Infinity, -Infinity]) {
    await assert.rejects(run('settings.save', { settings: { ...saved, retryCount: 8, recommendationOffset: value } }),
      /经验推荐参数/)
  }
  assert.deepEqual((await run('state')).settings, saved)
  const change = async (recommendationOffset: number) => {
    const current = (await run('state')).settings!
    return (await run('settings.save', { settings: { ...current, recommendationOffset } })).settings!
  }
  assert.equal((await change(0)).recommendationOffset, 0)
  await run('logout')
  assert.equal((await run('register', bob)).settings?.recommendationOffset, 2)
  assert.equal((await change(4.25)).recommendationOffset, 4.25)
  await session.close()
  session = new Session(config, cloud)
  assert.equal((await run('login', alice)).settings?.recommendationOffset, 0)
  assert.equal((await change(2)).recommendationOffset, 2)
  await run('logout')
  assert.equal((await run('login', bob)).settings?.recommendationOffset, 4.25)
  await run('logout')
  assert.equal((await run('login', alice)).settings?.recommendationOffset, 2)
})

test('保存 K 立即改变在用宿主的经验排序，原始证据和独立案例保持不变', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'xp-'))
  const config = installation(dir.path, 'embedded')
  const db = new SqliteStore()
  const agent: Agent = { id: 'writer', name: '小陈', role: '写作', ownerId: 'me', ownerName: '我', shared: false }
  const actor = { agentId: agent.id, scopeId: 'project' }
  const current = () => settings(db, config, agent.ownerId)
  const learning = new Learning(db, { accountId: agent.ownerId, agents: () => [agent], settings: current })
  t.after(async () => { await learning.close(); db.close(); dir.remove() })
  function observe(id: string, column: string, feedback: 'accepted' | 'corrected' = 'accepted') {
    const task: TaskView = {
      id, title: id + '月报', text: '## 进展\n样本' + id + '\n## ' + column + '\n待核对',
      assigneeId: agent.id, dependsOn: [], version: 'v1', status: 'accepted',
    }
    return learning.observe({ conversationId: actor.scopeId, goal: '编制月报', status: 'active', tasks: [task], events: [] },
      task, feedback)
  }
  await observe('甲', '预算')
  await observe('乙', '风险')
  await observe('乙', '风险', 'corrected')
  await observe('丙', '风险')
  const manager = new ExperienceManager(db)
  const refs = manager.findLessons(actor, '月报')
  const reports = refs.map(ref => manager.readCases(actor, ref))
  const rank = (recommendationOffset: number) => {
    saveSettings(db, validateSettings({ ...current(), recommendationOffset }))
    return learning.suggest(actor.agentId, actor.scopeId, '月报')
  }
  const low = rank(0)
  assert.equal(low.length, 2)
  assert.match(low[0], /预算.*1 成，0 败/)
  assert.match(low[1], /风险.*2 成，1 败/)
  assert.deepEqual(rank(5), low.toReversed())
  assert.deepEqual(manager.findLessons(actor, '月报').map(hit => hit.score), [2 / 9, 1 / 6])
  assert.deepEqual(refs.map(ref => manager.readCases(actor, ref)), reports)
  assert.deepEqual(learning.list(), [])
  const previous = current()
  assert.throws(() => saveSettings(db, { ...previous, retryCount: 9, recommendationOffset: -1 }))
  assert.deepEqual(current(), previous)
})
