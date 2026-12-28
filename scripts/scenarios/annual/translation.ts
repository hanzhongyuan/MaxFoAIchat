import assert from 'node:assert/strict'
import type { MemoryView } from '../../../src/shared/api.ts'
import { fingerprint } from '../../review/bridge.ts'
import type { AnnualModels } from './models.ts'
import { checkReport, translationRequest } from './report.ts'
import { file, soleTask, type Desk } from './session.ts'

export async function translate(owner: Desk, guest: Desk, models: AnnualModels, parentId: string,
  agentId: string, chinese: string, csv: string, sourceId: string) {
  const { data: room } = await owner.call('create', { kind: 'task', title: '英文翻译', parentId })
  const conversationId = room.activeId!
  const payerId = room.session!.accountId
  const manager = room.conversations.find(r => r.id === conversationId)?.managerId
  assert.ok(manager && manager !== room.conversations.find(r => r.id === parentId)?.managerId)

  // The old attachment and chat are private even though the revisions of
  // this same group's approved memory must be readable after joining.
  const before = await owner.call('send', { conversationId, text: '入群前的校样，仅供群主留档。',
    attachment: file('旧校样.txt', '不属于获准摘录的历史校样') })
  const old = before.data.messages.at(-1)!
  assert.ok(old.attachment)
  const scopeId = conversationId
  const first = await owner.result<MemoryView>('memory.save', { scopeId, text: '英文稿的金额沿用原表单位。' })
  const revised = await owner.result<MemoryView>('memory.save', { ...first, text: '英文稿的金额单位写作 CNY，保留两位小数。' })
  const second = await owner.result<MemoryView>('memory.save', { scopeId, text: '各季度和全年合计单独列示。' })
  assert.equal(revised.version, first.version + 1)

  const prompt = translationRequest(chinese)
  const { model: modelId, endpoint } = models.port('translator')
  const terms = { conversationId, agentId, taskId: 'annual-translation', materialVersion: fingerprint(prompt),
    payerId, modelId, duration: 'once', expiresAt: Date.now() + 600_000 }
  const { data: pending } = await owner.call('collaboration.request', terms)
  const grant = pending.collaborations.find(g => g.conversationId === conversationId)!
  assert.equal(grant.status, 'pending')
  const id = grant.id
  const invitation = (await guest.state()).collaborations.find(g => g.id === id)
  assert.deepEqual(invitation, grant)
  assert.equal(invitation!.ownerId, (await guest.state()).session!.accountId)
  for (const [key, value] of Object.entries(terms)) assert.equal(grant[key as keyof typeof grant], value)
  await owner.call('collaboration.authorize', { id, approvals: { invite: true, memoryHistory: true, materials: true } })
  await assert.rejects(owner.call('collaboration.activate', { id }), /授权尚未齐备/)
  await guest.call('collaboration.authorize', { id, approvals: { cooperate: true } })
  await assert.rejects(owner.call('collaboration.activate', { id }), /授权尚未齐备/)
  await assert.rejects(guest.call('collaboration.authorize', { id, approvals: { payment: true } }), /不允许/)
  await owner.call('collaboration.authorize', { id, approvals: { payment: true } })
  const { data: activated } = await owner.call('collaboration.activate', { id })
  const active = activated.collaborations.find(g => g.id === id)!
  assert.equal(active.status, 'active')
  assert.ok(Object.values(active.approvals).every(Boolean))

  const { data: joined } = await guest.call('open', { conversationId })
  const projects = joined.conversations.filter(r => ['task', 'project'].includes(r.kind))
  assert.deepEqual(projects.map(r => [r.id, r.asAgentId]), [[conversationId, agentId]])
  assert.ok(!joined.messages.some(m => m.id === old.id || m.text === old.text || m.attachment))
  assert.deepEqual(await guest.result('memory.history', { scopeId, id: revised.id }), [first, revised])
  assert.deepEqual(await guest.result('memory.history', { scopeId, id: second.id }), [second])
  await assert.rejects(guest.call('memory.save', { ...second, text: '未经批准的修改' }))
  await assert.rejects(guest.call('open', { conversationId: parentId }), /可见范围/)
  await assert.rejects(guest.call('attachment.download', { conversationId: parentId, id: sourceId }), /可见范围/)
  await assert.rejects(guest.call('attachment.download', { conversationId, id: old.attachment.id }), /附件已不可用/)
  await assert.rejects(owner.call('send', { conversationId, agentId, text: prompt, attachment: file('原件.csv', csv) }), /移除附件/)

  // The grant names the owner as payer. Its device must also approve this
  // specific model binding, independently of the one-time excerpt release.
  const settings = activated.settings!
  await owner.call('settings.save', { settings: {
    ...settings, model: { ...settings.model, endpoint, model: modelId },
  } })
  const { materialVersion } = terms
  const { data: enabled } = await owner.call('collaboration.relay', { id, allow: true, modelId, materialVersion })
  assert.ok(enabled.relayEnabled?.includes(id))
  assert.equal(enabled.settings?.model.endpoint, endpoint)
  models.authorize(prompt)
  const { data: sent } = await owner.call('send', { conversationId, agentId, text: prompt,
    relayDisclosure: { grantId: id, materialVersion, payerId, modelId, text: prompt } })
  const original = sent.messages.find(m => m.assigneeId === agentId)!
  assert.equal(fingerprint(original.text), active.materialVersion)
  const task = await owner.submitted(conversationId, guest)
  assert.equal(task.id, grant.taskId)
  assert.equal(task.assigneeId, agentId)
  const state = await owner.state()
  const replies = state.messages.filter(m => m.replyTo === original.id && m.agentId === agentId)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].senderId, grant.ownerId)
  assert.equal(replies[0].text, task.text)
  assert.ok(state.messages.some(m => m.agentId === manager && m.text.includes('已收到外部协作候选')))
  const model = models.receipt('translator', task.text)
  const checks = checkReport(task.text, 'en', csv)
  const selection = { conversationId, taskId: task.id, version: task.version }
  await assert.rejects(guest.call('project.accept', selection), /权限/)
  const { data: accepted } = await owner.call('project.accept', selection)
  assert.equal(soleTask(accepted, conversationId).status, 'accepted')
  const status = accepted.collaborations.find(g => g.id === id)?.status
  assert.equal(status, 'finished')
  await owner.call('settings.save', { settings })
  const after = await guest.state()
  assert.equal(after.collaborations.find(g => g.id === id)?.status, 'finished')
  assert.ok(!after.conversations.some(r => r.id === conversationId))
  assert.ok(!after.memories.some(m => m.scopeId === conversationId))
  await assert.rejects(guest.call('open', { conversationId }), /可见范围/)
  await assert.rejects(guest.call('memory.history', { id: revised.id, scopeId }))
  await assert.rejects(owner.call('collaboration.activate', { id }), /已过期或被替换/)
  return {
    english: task.text,
    evidence: { model, checks, ...selection, grantId: id, approvals: active.approvals, duration: active.duration,
      status, materialVersion: active.materialVersion, assignmentId: original.id, replyId: replies[0].id,
      memoryVersions: [[first.version, revised.version], [second.version]], manager,
      oldChatHidden: true, oldFileDenied: true, sourceProjectDenied: true, accessRemoved: true },
  }
}
