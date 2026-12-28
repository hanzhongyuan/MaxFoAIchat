import { randomBytes, randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { relayDigest } from '../src/cloud/chat/relay-contract.ts'
import type { ChatAgent, Collaboration, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

export const excerpt = '核对这行数字。Revenue 482.'
export const answer = '482 与摘录一致。'

export async function fixture(t: TestContext, requesterPays = false) {
  const db = new SqliteStore()
  let offset = 0
  const now = () => Date.now() + offset
  const cloud = createCloud(db, { auth: { now } })
  const clients: SyncClient[] = []
  const sends: Record<string, unknown>[] = []
  let dropNext = false
  t.after(() => {
    for (const client of clients) client.expire()
    db.close()
  })
  async function register(deviceId: string) {
    const client = new SyncClient({
      deviceId, now, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
      call: async (action, input, token) => {
        if (action === 'chat.send') {
          sends.push(structuredClone(input))
          if (dropNext) {
            dropNext = false
            throw new Error('CLOUD_RESULT_UNKNOWN')
          }
        }
        return cloud.call(action, input, token)
      },
    })
    clients.push(client)
    await client.register(deviceId, randomUUID())
    return client
  }
  const requester = await register('requester')
  const reviewer = await register('reviewer')
  const payer = requesterPays ? requester : await register('payer')
  for (const client of requesterPays ? [reviewer] : [reviewer, payer]) {
    const request = await requester.call<{id: string}>('chat.request', { username: client.session.username })
    await client.call('chat.respond', { requestId: request.id, accept: true })
  }
  const agent = await reviewer.call<ChatAgent>('chat.createAgent', { name: '小林', role: '校对', shared: true })
  const project = await requester.call<ConversationView>('chat.create', { kind: 'project', title: '年报' })
  const task = await requester.call<ConversationView>('chat.create', { kind: 'task', parentId: project.id, title: '英文' })
  const conversationId = task.id
  const terms = { taskId: 'proofread', materialVersion: 'report-v3', modelId: 'proof', payerId: payer.session.accountId }
  const { id } = await requester.call<Collaboration>('chat.requestCollaboration', {
    ...terms, conversationId, revision: task.revision, agentId: agent.id, expiresAt: now() + 600_000,
  })
  await requester.call('chat.authorize', { id, approvals: { invite: true, memoryHistory: true, materials: true } })
  await reviewer.call('chat.authorize', { id, approvals: { cooperate: true } })
  await payer.call('chat.authorize', { id, approvals: { payment: true } })
  const grant = await requester.call<Collaboration>('chat.activate', { id })
  const room = (await requester.refresh()).conversations.find(row => row.id === conversationId)!
  const delegation = { grantId: id, ...terms }
  const data = { assignment: grant.agentId, delegation, relay: { version: 1, digest: relayDigest(delegation, excerpt) } }
  return { requester, reviewer, payer, room, grant, data, sends, project, db,
    advance: (ms: number) => { offset += ms }, drop: () => { dropNext = true } }
}
