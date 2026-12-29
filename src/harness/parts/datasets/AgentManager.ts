import assert from 'node:assert/strict'
import { AgentManager } from '../../roles/index.ts'
import { withProjectStore } from './helpers/project.ts'

export const cases = {
  '重复唤醒复用工作，旧工作保留原配置': () => withProjectStore(db => {
    const agents = new AgentManager(db, { accountId: 'alice', deviceId: 'desktop' })
    const writer = agents.create({ name: '小程', role: '写作', modelRef: 'model-a' })
    const route = { actorId: 'alice', spaceId: 'report', channel: 'work', purpose: 'draft' }
    agents.bind(route, writer.id)
    const request = { ...route, requestId: 'first', routeRevision: 1 }
    const first = agents.wake(request)
    assert.equal(first.work.agentId, writer.id)
    assert.equal(agents.wake(request).work.id, first.work.id)
    agents.edit(writer.id, 1, { modelRef: 'model-b' })
    assert.equal(agents.ticket(first.work.id).configuration.modelRef, 'model-a')
    assert.equal(agents.wake({ ...request, requestId: 'second' }).configuration.modelRef, 'model-b')
  }),
  '跨账号复制保留职责并清除私有配置': () => withProjectStore(db => {
    const source = new AgentManager(db, { accountId: 'alice', deviceId: 'desktop' })
    const target = new AgentManager(db, { accountId: 'bob', deviceId: 'desktop' })
    const writer = source.create({ name: '小程', role: '写作', modelRef: 'private', promptRef: 'internal' })
    assert.throws(() => target.get(writer.id))
    const copy = target.copy(writer)
    assert.equal(copy.ownerId, 'bob')
    assert.equal(copy.role, '写作')
    assert.equal(copy.status, 'disabled')
    assert.equal(copy.modelRef, undefined)
    assert.equal(copy.promptRef, undefined)
  }),
}
