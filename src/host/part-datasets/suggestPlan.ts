import assert from 'node:assert/strict'
import { suggestPlan } from '../plan-draft.ts'
import type { Rooms } from '../rooms.ts'
import { modelFixture } from './helpers/model.ts'

async function plan(steps: { title: string, acceptance: string, assignee: number, requiredRole: string, dependsOn: number[] }[]) {
  const input = { conversationId: 'group', requestId: 'draft', revision: 1, goal: '编写月报',
    goalVersion: 1, catalogRevision: 'catalog', confirmed: true }
  const room = { kind: 'project', ownerId: 'owner', managerId: 'manager', memberIds: ['owner'],
    agentIds: ['manager', 'writer'], revision: 1 }
  const rooms = { activeId: 'group', room: () => room, state: { agents: [
    { id: 'manager', ownerId: 'owner', manager: true }, { id: 'writer', ownerId: 'owner', role: '编辑' },
  ] } } as unknown as Rooms
  const result = await suggestPlan(input, { ...modelFixture(JSON.stringify({ steps, notes: [] })),
    rooms, self: 'owner', live: () => true, catalogRevision: () => 'catalog',
    view: () => ({ ...input, status: 'active', tasks: [], events: [] }) })
  assert.ok(Array.isArray(result.notes) && result.notes.every(note => typeof note === 'string'))
  for (const step of result.steps) assert.ok(step.title.trim() && step.requiredRole.trim())
  return result.steps
}

export const cases = {
  async '按成员序号把单步草稿关联到群内编辑'() {
    const steps = await plan([{ title: '写摘要', acceptance: '包含本月目标', assignee: 1, requiredRole: '编辑', dependsOn: [] }])
    assert.equal(steps.length, 1)
    assert.equal(steps[0].assigneeId, 'writer')
    assert.deepEqual(steps[0].dependsOn, [])
  },
  async '前置步骤换算为数组下标，空缺岗位保留待分配'() {
    const steps = await plan([
      { title: '起草月报', acceptance: '列明来源', assignee: 1, requiredRole: '编辑', dependsOn: [] },
      { title: '复核金额', acceptance: '核对凭证', assignee: 0, requiredRole: '会计', dependsOn: [1] },
    ])
    assert.equal(steps.length, 2)
    assert.deepEqual(steps[1].dependsOn, [0])
    assert.equal(steps[1].assigneeId, undefined)
  },
}
