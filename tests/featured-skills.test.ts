import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sanitizeText } from '../src/harness/copies/index.ts'
import { Learning } from '../src/host/learning.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'
import { featuredSkills } from '../src/shared/featured-skills.ts'

const fields = { name: 64, description: 256, instructions: 4000, sample: 2000, expected: 2000 }

test('精选技能的标识和名称唯一，模板及样例可原样通过宿主文本检查', () => {
  assert.ok(featuredSkills.length >= 10 && featuredSkills.length <= 12)
  assert.equal(new Set(featuredSkills.map(item => item.id)).size, featuredSkills.length)
  assert.equal(new Set(featuredSkills.map(item => item.name)).size, featuredSkills.length)
  for (const item of featuredSkills) {
    assert.match(item.id, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
    assert.deepEqual(Object.keys(item).sort(), ['id', 'keywords', ...Object.keys(fields)].sort())
    assert.ok(item.keywords.length > 0)
    assert.equal(new Set(item.keywords).size, item.keywords.length)
    for (const field of Object.keys(fields) as (keyof typeof fields)[]) {
      assert.ok(item[field].length <= fields[field], item.id + ' ' + field)
    }
    for (const value of [item.name, item.description, item.instructions, item.sample, item.expected, ...item.keywords]) {
      assert.ok(value && value.trim() === value, item.id)
      const checked = sanitizeText(value, { source: 'text' })
      assert.equal(checked.status, 'complete', item.id)
      assert.equal(checked.text, value, item.id)
    }
    assert.notEqual(item.sample, item.expected)
    assert.equal(item.instructions.includes(item.expected), false, item.id)
  }
})

test('精选技能逐个保存为可试跑草稿，保存时不授予工具、不调用模型、不直接启用', async t => {
  const db = new SqliteStore()
  const actor = { agentId: 'featured-writer', scopeId: 'fixture' }
  const settings: Settings = {
    workspace: '.', notifications: false, retryCount: 0, skillDepth: 8, retentionDays: 7,
    model: { provider: 'local', model: 'fixture', endpoint: 'http://127.0.0.1:11434/v1', effort: 'default', roles: ['planning'] },
  }
  let calls = 0
  const learning = new Learning(db, {
    accountId: actor.scopeId, settings: () => settings,
    agents: () => [{ id: actor.agentId, name: '示例助手', role: '资料整理',
      ownerId: actor.scopeId, ownerName: '示例用户', shared: false }],
    canUse: (agent, scope) => agent === actor.agentId && scope === actor.scopeId,
    fetch: async () => { calls++; throw new Error('保存模板时不应调用模型') },
  })
  t.after(async () => { await learning.close(); db.close() })
  for (const { name, description, instructions, sample, expected } of featuredSkills) {
    const draft = { name, description, instructions, sample, expected }
    const saved = await learning.command('skill.save', { ...actor, ...draft, requestId: randomUUID() })
    assert.ok(!Array.isArray(saved))
    assert.equal(saved.status, '待试跑', name)
    assert.equal(saved.source, 'custom')
    assert.equal(saved.canTrial, true, name)
    assert.equal(saved.canEdit, true)
    assert.equal(saved.activeRevision, undefined)
    assert.deepEqual(saved.checks, [])
    assert.deepEqual(saved.tools, [])
    const read = await learning.command('skill.get', { id: saved.id, revision: saved.revision })
    assert.ok(!Array.isArray(read))
    for (const field of Object.keys(draft) as (keyof typeof draft)[]) {
      assert.equal(read[field], draft[field], name + ' ' + field)
    }
  }
  assert.equal(calls, 0)
  assert.equal(learning.list().length, featuredSkills.length)
})
