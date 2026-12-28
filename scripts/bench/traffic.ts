import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ChatMessage, ChatPage } from '../../src/cloud/chat/index.ts'
import type { Actor, Client, Group } from './client.ts'
import { now, parallel, verify } from './metrics.ts'

/** Every payload is synthetic. The fixture key lives only for this test process. */
const key = randomBytes(32)
export function seal(size: number): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  return Buffer.concat([iv, cipher.update(Buffer.alloc(size, 65)), cipher.final(), cipher.getAuthTag()])
}
export const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

const bodyChunk = 320_000
export async function body(c: Client, u: Actor, size: number, preload = false) {
  const conversationId = u.privateRoom.id
  for (let offset = 0; offset < size; offset += bodyChunk) {
    const n = Math.min(size - offset, bodyChunk)
    const ciphertext = seal(n).toString('base64url')
    const record = await c.call<ChatMessage>('chat.archiveHistory', {
      conversationId, revision: u.privateRoom.revision,
      clientId: preload ? 'history-' + offset : randomUUID(), ciphertext,
    }, u.a)
    if (!preload) {
      const page = await c.call<ChatPage>('chat.messages', { conversationId, after: record.seq - 1, limit: 1 }, u.b)
      verify(page.messages[0]?.id === record.id && page.messages[0].ciphertext === ciphertext, 'BODY_GAP')
      c.metrics.add('bodyBytes', n)
      c.metrics.add('bodyChunks')
    }
  }
}

export async function reconnect(c: Client, users: Actor[], history: number) {
  const m = c.metrics
  const started = now()
  for (const { b } of users) c.disconnect(b)
  // Reconnect every second device at once. Only catch-up RPCs use the request pool.
  await parallel(users.length, users.length, async i => {
    const { b, privateRoom } = users[i]
    await c.connect(b)
    await c.call('chat.state', {}, b)
    m.sample('firstScreen', now() - started)
    let after = 0
    const count = Math.ceil(history / bodyChunk)
    let bytes = 0
    while (after < count) {
      const page = await c.call<ChatPage>('chat.messages', {
        conversationId: privateRoom.id, after, limit: Math.min(200, count - after),
      }, b)
      verify(page.next > after, 'HISTORY_GAP')
      for (const msg of page.messages) {
        verify(msg.seq === ++after && msg.clientId === 'history-' + bytes, 'HISTORY_ORDER')
        bytes += Buffer.from(msg.ciphertext, 'base64url').byteLength - 28
      }
      verify(page.next === after, 'HISTORY_CURSOR')
    }
    verify(bytes === history, 'HISTORY_SIZE')
    m.add('historyBytes', bytes)
    m.add('reconnects')
    m.sample('recovery', now() - started)
  })
  m.sample('backlogCleared', now() - started)
}

export async function wave(c: Client, group: Group, round: number, width: number, messageBytes: number) {
  const { room, actors } = group
  const conversationId = room.id
  const m = c.metrics
  const sent = await parallel(actors.length, width, async i => {
    const user = actors[i]
    const clientId = 'message-' + round + '-' + i
    const payload = { conversationId, clientId, revision: room.revision, ciphertext: seal(messageBytes).toString('base64url') }
    const start = now()
    const record = await c.call<ChatMessage>('chat.send', payload, user.a)
    if (i === 0 && round === 0) {
      const replay = await c.call<ChatMessage>('chat.send', payload, user.a)
      verify(replay.id === record.id && replay.seq === record.seq, 'DUPLICATE_MESSAGE')
      m.add('retries')
    }
    const receipt = await c.call<ChatMessage | null>('chat.receipt', { conversationId, clientId }, user.a)
    verify(receipt?.id === record.id && receipt.seq === record.seq, 'LOST_RECEIPT')
    m.sample('receipt', now() - start)
    m.add('messages')
    return { record, start }
  })
  const bySeq = new Map(sent.map(item => [item.record.seq, item]))
  verify(bySeq.size === sent.length, 'DUPLICATE_SEQUENCE')
  const start = Math.min(...bySeq.keys()) - 1
  const end = Math.max(...bySeq.keys())
  const peers = actors.flatMap(u => [u.a, u.b])
  await parallel(peers.length, width, async i => {
    if (i === 1 && round === 0) await sleep(25) // intentionally slow receiver
    let after = start
    let received = 0
    while (after < end) {
      const page = await c.call<ChatPage>('chat.messages', { conversationId, after, limit: Math.min(200, end - after) }, peers[i])
      verify(page.next > after, 'MESSAGE_GAP')
      for (const msg of page.messages) {
        verify(msg.seq === ++after, 'MESSAGE_ORDER')
        const expected = bySeq.get(msg.seq)
        if (!expected) continue // an attachment can be published in parallel
        verify(expected.record.id === msg.id && expected.record.ciphertext === msg.ciphertext, 'MESSAGE_CONTENT')
        m.sample('delivery', now() - expected.start)
        received++
      }
      verify(after === page.next, 'MESSAGE_CURSOR')
    }
    verify(received === sent.length, 'MESSAGE_COUNT')
    const ack = await c.call<{ received: number }>('chat.received', { conversationId, seq: end }, peers[i])
    verify(ack.received >= end, 'MISSING_ACK')
    m.add('delivered', received)
  })
}

export async function attachment(c: Client, group: Group, size: number) {
  const { room, actors } = group
  const id = randomUUID()
  const owner = actors[0].a
  const chunkSize = size / 4
  const chunks = Array.from({ length: 4 }, () => seal(chunkSize))
  const hashes = chunks.map(digest)
  const scope = { conversationId: room.id, revision: room.revision }
  await c.call('files.begin', { ...scope, id, kind: 'attachment', size, chunkSize, hashes }, owner)
  for (const [index, chunk] of chunks.entries()) {
    if (index === 3) {
      const state = await c.call<{ missing: number[] }>('files.status', { id }, owner)
      verify(state.missing.length === 1 && state.missing[0] === index, 'MISSING_FILE_GAP')
    }
    const ack = await c.call<{ hash: string }>('files.put', { id, index, data: chunk.toString('base64') }, owner)
    verify(ack.hash === hashes[index], 'ATTACHMENT_HASH')
  }
  await c.call('files.complete', { id }, owner)
  const msg = await c.call<ChatMessage>('chat.send', {
    ...scope, clientId: randomUUID(), attachmentIds: [id], ciphertext: seal(64).toString('base64url'),
  }, owner)
  for (const peer of [actors[1].a, actors[1].b]) {
    for (let index = 0; index < chunks.length; index++) {
      const { data } = await c.call<{ data: string }>('files.get', { id, index, messageId: msg.id }, peer)
      verify(digest(Buffer.from(data, 'base64')) === hashes[index], 'ATTACHMENT_CORRUPT')
      c.metrics.add('downloadedAttachmentBytes', chunkSize)
    }
  }
  c.metrics.add('attachments')
  c.metrics.add('attachmentBytes', size)
}
