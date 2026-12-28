import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

test('演示项目的文本统计只计算派工原文，原文里也可以含有“项目目标”', async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100 ? import.meta.dirname : tmpdir()
  const dir = mkdtempDisposableSync(join(root, 'demo-'))
  const db = new SqliteStore()
  const host = new Session(installation(realpathSync.native(dir.path), 'embedded'), createCloud(db))
  t.after(async () => { await host.close(); db.close(); dir.remove() })
  const run = async (action: string, input: Input = {}) =>
    (await host.call(action, { requestId: randomUUID(), ...input })).data
  await run('register', { username: 'stats-demo', password: randomUUID() })
  const agentId = (await run('agent.create', { name: '小陈', role: '核对' })).agents[0].id
  const conversationId = (await run('create', { title: '本地核对', kind: 'project', agentIds: [agentId] })).activeId!
  async function candidate(text: string) {
    await run('send', { conversationId, agentId, text })
    const deadline = performance.now() + 12_000
    do {
      const project = (await run('state')).projects.find(p => p.conversationId === conversationId)
      const task = project?.tasks.find(t => t.title === text)
      if (task?.status === 'submitted') return task.text
      if (task?.status === 'failed' || task?.status === 'accepted') assert.fail(task.reason ?? task.status)
      await delay(20)
    } while (performance.now() < deadline)
    assert.fail('缺少候选稿 ' + text)
  }
  assert.equal(await candidate('统计字数：甲乙丙'), '【本机统计】共 3 个字符，1 行，UTF-8 占 9 字节。')
  assert.equal(await candidate('统计字符：甲\n\n项目目标\nB'), '【本机统计】共 9 个字符，4 行，UTF-8 占 19 字节。')
})
