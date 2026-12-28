import assert from 'node:assert/strict'
import test from 'node:test'
import { existingPrivateChat } from '../view.ts'

const me = { accountId: 'me', username: '小林' }
const peer = { accountId: 'peer', username: '小周' }
const agents = [
  { id: 'own', ownerId: 'me', shared: true, name: '同名' },
  { id: 'second', ownerId: 'me', shared: false, name: '同名' },
  { id: 'shared', ownerId: 'peer', shared: true, name: '同名', canChat: true },
  { id: 'another', ownerId: 'peer', shared: true, name: '同名', canChat: true },
]
const links = [
  { id: 'outer', status: 'accepted', fromAgentId: 'shared', toAgentId: 'own' },
  { id: 'inner', status: 'accepted', fromAgentId: 'own', toAgentId: 'second' },
]
function room(id, kind, ownerId, members, agentIds = []) {
  return { id, kind, ownerId, members, memberIds: members.map(m => m.accountId), agentIds, viewKey: id + '-admission' }
}
const direct = room('direct', 'direct', 'peer', [peer, me])
const own = room('own-chat', 'ai', 'me', [me], ['own'])
const shared = room('shared-chat', 'ai', 'me', [me, { ...peer, asAgentId: 'shared' }], ['shared'])
const agent = room('pair', 'agent', 'peer', [peer, me], ['shared', 'own'])
const internal = room('internal', 'agent', 'me', [me], ['second', 'own'])
const state = {
  session: { ...me, locked: false }, online: true, agents, friends: [peer], links,
  conversations: [direct, own, shared, agent, internal],
}
const requests = [
  [direct, { kind: 'direct', memberIds: ['peer'], requestId: 'direct-request' }],
  [own, { kind: 'ai', agentIds: ['own'] }],
  [shared, { kind: 'ai', agentIds: ['shared'] }],
  [agent, { kind: 'agent', agentIds: ['own', 'shared'] }],
  [internal, { kind: 'agent', agentIds: ['second', 'own'], memberIds: [] }],
]

test('按当前账号和唯一成员集打开旧私聊，AI 互聊不依赖个人对话权限或申请方向', () => {
  for (const [chat, input] of requests) {
    assert.equal(existingPrivateChat(state, input), chat)
    assert.equal(existingPrivateChat({ ...state, online: false }, input), chat.memberIds.length === 1 ? chat : undefined)
    assert.equal(existingPrivateChat({ ...state, identityNotices: [{ accountId: 'unrelated' }] }, input), chat)
  }
  const cards = agents.map(a => ({ ...a, canChat: false }))
  assert.equal(existingPrivateChat({ ...state, agents: cards }, requests[3][1]), agent)
  assert.equal(existingPrivateChat(state, { kind: 'agent', agentIds: ['shared', 'own'] }), agent)
  // The owner can see a friend's conversation through the bot's seat. It is not the owner's own private chat.
  const delegated = room('other', 'ai', 'peer', [peer, { ...me, asAgentId: 'own' }], ['own'])
  assert.equal(existingPrivateChat({ ...state, conversations: [{ ...delegated, asAgentId: 'own' }] }, requests[1][1]), undefined)
})

test('缺少当前好友、明确私聊授权或有效互聊关系时，交给宿主重新校验', () => {
  for (const [, input] of [requests[0], requests[2], requests[3]]) {
    for (const change of [{ friends: [] }, { friends: [peer, peer] }, { identityNotices: [peer] }]) {
      assert.equal(existingPrivateChat({ ...state, ...change }, input), undefined)
    }
  }
  for (const change of [{ canChat: undefined }, { canChat: false }, { shared: false }, { manager: true }, { ownerId: 'stranger' }]) {
    const cards = agents.map(a => a.id === 'shared' ? { ...a, ...change } : a)
    assert.equal(existingPrivateChat({ ...state, agents: cards }, requests[2][1]), undefined)
  }
  for (const change of [{ links: [] }, { links: [{ ...links[0], status: 'pending' }] },
    { links: [{ ...links[0], status: 'revoked' }] }, { links: [{ ...links[0], toAgentId: 'second' }] },
    { links: [links[0], links[0]] }, { agents: [agents[0]] }, { agents: [...agents, agents[0]] },
    { agents: agents.map(a => a.id === 'own' ? { ...a, ownerId: 'peer' } : a) }]) {
    assert.equal(existingPrivateChat({ ...state, ...change }, requests[3][1]), undefined)
  }
})

test('锁定、重复会话、成员身份错位、过期资格和不明确的创建请求均不走本地捷径', () => {
  for (const [chat, input] of requests) {
    for (const change of [{ session: undefined }, { session: { ...me, locked: true } }, { session: peer },
      { initializing: true }, { conversations: [chat, { ...chat, id: 'duplicate' }] },
      { conversations: [{ ...chat, kind: 'group' }, chat] }]) {
      assert.equal(existingPrivateChat({ ...state, ...change }, input), undefined)
    }
    for (const change of [{ viewerMembershipStale: true }, { asAgentId: 'own' }, { ownerId: 'unknown' },
      { parentId: 'project' }, { managerId: 'manager' }, { members: [{ ...me, asAgentId: 'own' }] },
      { memberIds: [] }, { memberIds: ['me', 'me'] }, { memberIds: [...chat.memberIds, 'other'] },
      { agentIds: [...chat.agentIds, 'other'] }, { members: [...chat.members, peer] }]) {
      assert.equal(existingPrivateChat({ ...state, conversations: [{ ...chat, ...change }] }, input), undefined)
    }
    assert.equal(existingPrivateChat(state, { ...input, creatorAgentId: 'own' }), undefined)
  }
  for (const members of [[me, peer], [me, { ...peer, asAgentId: 'another' }]]) {
    assert.equal(existingPrivateChat({ ...state, conversations: [{ ...shared, members }] }, requests[2][1]), undefined)
  }
  for (const input of [{}, { kind: 'direct', memberIds: ['me'] }, { kind: 'direct', memberIds: ['peer', 'peer'] },
    { kind: 'direct', memberIds: ['peer'], agentIds: ['own'] }, { kind: 'direct', memberIds: 'peer' },
    { kind: 'ai', agentIds: ['another'] }, { kind: 'ai', agentIds: ['own'], memberIds: ['peer'] },
    { kind: 'agent', agentIds: ['own', 'own'] }, { kind: 'group', memberIds: ['peer'] }]) {
    assert.equal(existingPrivateChat(state, input), undefined)
  }
})
