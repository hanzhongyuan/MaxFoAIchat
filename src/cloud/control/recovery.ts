import { createHash } from 'node:crypto'
import type { Session } from '../auth/index.ts'
import { hasPendingPartner } from '../chat/partners.ts'
import { currentMember, load } from '../chat/rooms.ts'
import { closedTaskGroups } from '../chat/scope.ts'
import { assertRemovalSettled, projectClosed } from './effects.ts'
import {
  blocked, bucket, changed, digest, domains, frozen, id, key, owner, reject, revision, seq, sum, writer,
  type Context, type Domain, type RecoveryHead,
} from './state.ts'

interface Piece { index: number, hash: string, chunk: string }
interface Stage {
  deletionSeq: number
  parts: Record<number, { hash: string, bytes: number }>
}
export interface Manifest extends RecoveryHead {
  previous: string | null
  contract: string
  hashes: string[]
  deletionSeq: number
  bytes: number
}
interface Removed { seq: number, reference: string, position: number, kind?: 'temporary-v1' }
const pieceLimit = 256 * 1024
const inlineLimit = 1024 * 1024
const maxParts = 512

// The cloud sees opaque ciphertext only. It checks bytes and continuity,
// never infers that the consuming client understood or decrypted the manifest.
function piece(index: number, chunk: unknown): Piece {
  if (typeof chunk !== 'string' || !chunk.length || chunk.length > 4 * Math.ceil(pieceLimit / 3)) reject()
  const data = Buffer.from(chunk, 'base64')
  if (data.length > pieceLimit || data.toString('base64') !== chunk) reject()
  return { index, chunk, hash: createHash('sha256').update(data).digest('hex') }
}

function staging(ctx: Context, batchId: string) {
  const ref = key(ctx.domain.fence, batchId)
  const row = ctx.store.get<Stage>(bucket(ctx, 'staging'), ref)
  if (row && row.deletionSeq !== ctx.domain.deletionSeq) reject('REVISION_STALE')
  return { ref, row: row ?? { deletionSeq: ctx.domain.deletionSeq, parts: {} } as Stage }
}

function put(ctx: Context, batchId: string, index: number, value: unknown) {
  const p = piece(index, value)
  const pk = key(ctx.domain.fence, batchId, index)
  const { ref, row } = staging(ctx, batchId)
  if (row.parts[index]) {
    if (row.parts[index].hash !== p.hash) reject('BATCH_CONFLICT')
  } else {
    if (ctx.store.get(bucket(ctx, 'batches'), batchId)) reject('BATCH_CONFLICT')
    ctx.store.set(bucket(ctx, 'parts'), pk, p)
    row.parts[index] = { hash: p.hash, bytes: Buffer.byteLength(p.chunk, 'base64') }
    ctx.store.set(bucket(ctx, 'staging'), ref, row)
  }
  return p
}
function getPart(ctx: Context, fence: number, batchId: string, index: number, expected: string) {
  const p = ctx.store.get<Piece>(bucket(ctx, 'parts'), key(fence, batchId, index))
  if (!p || p.index !== index || p.hash !== expected || piece(index, p.chunk).hash !== expected) {
    reject('INCOMPLETE_BATCH')
  }
  return p
}
function getManifest(ctx: Context, position: number) {
  const value = ctx.store.get<Manifest>(bucket(ctx, 'history'), String(position))
  if (!value || value.position !== position) reject('HISTORY_GAP')
  const { hash, ...meta } = value
  if (sum([ctx.key, meta]) !== hash) reject('HISTORY_GAP')
  if (value.deletionSeq !== ctx.domain.deletionSeq) reject('SNAPSHOT_REQUIRED')
  return value
}

function publish(ctx: Context, staged: boolean, replacement?: Readonly<Stage>) {
  const { input, domain: d, store } = ctx
  writer(ctx, true)
  if (d.recoveryPending) reject('RECOVERY_REQUIRED')
  const batchId = id(input.batchId)
  const payload = staged ? input.hashes : input.chunks
  if (!Array.isArray(payload) || !payload.length || payload.length > maxParts) reject()
  if (!staged && payload.length > 8) reject('TOO_LARGE')
  const hashes = payload.map((part, i) => staged ? digest(part) : put(ctx, batchId, i, part).hash)
  const contract = id(input.contract)
  const previous = input.previous === null ? null : digest(input.previous)
  const commitSeq = seq(input.commitSeq)
  const controlRevision = seq(input.controlRevision)
  const kind = input.kind
  if (kind !== 'snapshot' && kind !== 'delta') reject()
  const identity = { batchId, fence: d.fence, commitSeq, kind, contract, previous, hashes, controlRevision }
  const receipt = store.get<{ digest: string, position: number }>(bucket(ctx, 'batches'), batchId)
  if (receipt) {
    if (receipt.digest !== sum(identity)) reject('BATCH_CONFLICT')
    return getManifest(ctx, receipt.position)
  }
  if (controlRevision !== d.revision) reject('REVISION_STALE')
  if (previous !== (d.head?.hash ?? null) || commitSeq !== (d.head?.fence === d.fence ? d.head.commitSeq : 0) + 1) {
    reject('HISTORY_GAP')
  }
  const position = (d.head?.position ?? 0) + 1
  if (d.deletionSeq) {
    if (input.deletionSeq !== d.deletionSeq) reject('REVISION_STALE')
    const barrier = store.get<Removed>(bucket(ctx, 'removals'), String(d.deletionSeq))
    if (!barrier || (barrier.position >= position - 1 && kind !== 'snapshot')) reject('SNAPSHOT_REQUIRED')
  }
  // Each ciphertext piece and its receipt were persisted atomically by
  // stage. Do not pull a 128 MiB payload back into the control transaction.
  // The reader independently verifies each part before opening the snapshot.
  const row = replacement ?? staging(ctx, batchId).row
  if (Object.keys(row.parts).length !== hashes.length) reject('INCOMPLETE_BATCH')
  let bytes = 0
  for (const [index, expected] of hashes.entries()) {
    const part = row.parts[index]
    if (!part || part.hash !== expected) reject('INCOMPLETE_BATCH')
    bytes += part.bytes
  }
  if (!staged && bytes > inlineLimit) reject('TOO_LARGE')
  const meta = { ...identity, position, committedAt: ctx.now, deletionSeq: d.deletionSeq, bytes }
  const hash = sum([ctx.key, meta])
  const manifest: Manifest = { ...meta, kind, hash }
  // All prior chunks are immutable. Only this short commit publishes them.
  store.set(bucket(ctx, 'batches'), batchId, { digest: sum(identity), position })
  store.set(bucket(ctx, 'history'), String(position), manifest)
  d.head = { position, hash, fence: d.fence, commitSeq, batchId, kind, controlRevision, committedAt: ctx.now }
  changed(ctx)
  return manifest
}

function sync(ctx: Context) {
  const { input, domain: d } = ctx
  const limit = seq(input.limit ?? 10, 100)
  if (!limit) reject()
  const after = seq(input.after ?? 0)
  const end = d.head?.position ?? 0
  if (after > end) reject('HISTORY_GAP')
  const barrier = d.deletionSeq ? ctx.store.get<Removed>(bucket(ctx, 'removals'), String(d.deletionSeq)) : undefined
  if (d.deletionSeq && (!barrier || barrier.position >= end)) reject('SNAPSHOT_REQUIRED')
  const baseline = Math.max(after, barrier?.position ?? 0)
  const items: (Manifest & { chunks?: string[] })[] = []
  let bytes = 0
  let next = baseline
  while (next < end && items.length < limit) {
    const entry = getManifest(ctx, next + 1)
    if (entry.bytes + bytes > inlineLimit && items.length) break
    if (entry.bytes > inlineLimit) items.push(entry)
    else {
      const chunks = entry.hashes.map((h, i) => getPart(ctx, entry.fence, entry.batchId, i, h).chunk)
      items.push({ ...entry, chunks })
    }
    bytes += entry.bytes
    next++
  }
  return { items, next, baseline, hasMore: next < end, head: d.head, deletionSeq: d.deletionSeq }
}

function recordRemoval(ctx: Context, reference: string, kind?: 'temporary-v1') {
  const { domain: d, store } = ctx
  const item: Removed = { seq: seq(d.deletionSeq + 1), reference, position: d.head?.position ?? 0,
    ...(kind && { kind }) }
  store.set(bucket(ctx, 'removedReferences'), reference, item)
  store.set(bucket(ctx, 'removals'), String(item.seq), item)
  d.deletionSeq = item.seq
  d.revision = seq(d.revision + 1)
  return item
}

function removalTarget(ctx: Context) {
  const { input, domain: d, store } = ctx
  if (d.kind !== 'project' || d.parentId) reject('FORBIDDEN')
  const root = load(store, d.id, ctx.now)
  const owner = root?.members.find(m => m.membershipId === ctx.self.membershipId)
  if (root?.kind !== 'project' || !owner || owner.accountId !== d.ownerId || owner.asAgentId ||
      owner.collaborationId) reject('FORBIDDEN')
  const target = id(input.conversationId)
  const room = target === d.id ? root : load(store, target, ctx.now)
  if (!room || room.ownerId !== d.ownerId || (room !== root && (room.kind !== 'task' ||
      room.parentId !== root.id)) || !room.members.every(m => currentMember(store, room, m))) reject('FORBIDDEN')
  const seat = room.members.find(m => m.accountId === d.ownerId)
  if (!seat || seat.asAgentId || seat.collaborationId) reject('FORBIDDEN')
  if (input.membershipId !== seat.membershipId || input.roomRevision !== room.revision) reject('REVISION_STALE')
  if (room !== root) {
    const child = store.get<Domain>(domains, key('project', target))
    if (store.get(closedTaskGroups, target) || child && (child.id !== target || child.ownerId !== d.ownerId ||
        child.parentId !== d.id || child.kind !== 'project' || frozen(child))) reject('BLOCKED')
  }
}

const removalFields = new Set(['projectId', 'conversationId', 'membershipId', 'roomRevision', 'requestId',
  'expectedRevision', 'expectedDeletionSeq', 'confirmed', 'reference', 'fence', 'previous', 'commitSeq',
  'batchId', 'kind', 'contract', 'controlRevision', 'deletionSeq', 'chunks', 'hashes', 'expiresAt', 'signature'])

// The signed holder binds one opaque reference to a replacement of the exact
// current snapshot. The host must still verify the decrypted body and every
// removal. No ordinary append or legacy tombstone can advance reconciliation.
export function removeTemporary(ctx: Context, session: Session) {
  owner(ctx)
  const { input, domain: d, store } = ctx
  if (Object.keys(input).some(k => !removalFields.has(k))) reject()
  removalTarget(ctx)
  writer(ctx)
  revision(ctx)
  if (blocked(ctx) || projectClosed(ctx)) reject('BLOCKED')
  if (input.confirmed !== true) reject('CONFIRMATION_REQUIRED')
  const staged = Object.hasOwn(input, 'hashes')
  if (staged === Object.hasOwn(input, 'chunks')) reject()
  if (staged || Object.hasOwn(input, 'expiresAt')) {
    const expiresAt = seq(input.expiresAt)
    if (expiresAt <= ctx.now || expiresAt > ctx.now + 300_000) reject('CONFIRMATION_EXPIRED')
  }
  if (!d.head || input.previous !== d.head.hash || input.expectedDeletionSeq !== d.deletionSeq ||
      input.deletionSeq !== d.deletionSeq + 1 || input.controlRevision !== d.revision + 1) reject('REVISION_STALE')
  const prior = getManifest(ctx, d.head.position)
  if (prior.hash !== d.head.hash || prior.kind !== 'snapshot' || prior.contract !== 'maxfo.project.snapshot.1' ||
      input.kind !== 'snapshot' || input.contract !== prior.contract) reject('SNAPSHOT_REQUIRED')
  const reference = id(input.reference)
  if (!/^temporary-v1:[0-9a-f]{64}$/.test(reference)) reject()
  if (store.get(bucket(ctx, 'removedReferences'), reference)) reject('REQUEST_CONFLICT')
  // A reservation can arrive after preview without changing the control
  // revision. Only this removal requires every pending action to be resolved.
  assertRemovalSettled(ctx, session)
  if (hasPendingPartner(store, d, ctx.now)) reject('BLOCKED')
  // Only this transaction may use a pre-barrier stage for its replacement.
  // Keep its original sequence so no other publish can reuse it after deletion.
  const batchId = id(input.batchId)
  if (store.get(bucket(ctx, 'batches'), batchId)) reject('BATCH_CONFLICT')
  const replacement = staged ? staging(ctx, batchId).row : undefined
  recordRemoval(ctx, reference, 'temporary-v1')
  d.reconciledDeletionSeq = d.deletionSeq
  return publish(ctx, staged, replacement)
}

export function recovery(ctx: Context, action: string) {
  const { domain: d, input, store } = ctx
  owner(ctx)
  switch (action) {
    case 'control.append': return publish(ctx, false)
    case 'control.commit': return publish(ctx, true)
    case 'control.stage': {
      writer(ctx, true)
      if (d.recoveryPending) reject('RECOVERY_REQUIRED')
      const { index, hash } = put(ctx, id(input.batchId), seq(input.index, maxParts - 1), input.chunk)
      return { index, hash }
    }
    case 'control.tombstone': {
      revision(ctx)
      const reference = id(input.reference)
      const prior = store.get<Removed>(bucket(ctx, 'removedReferences'), reference)
      if (prior) return prior
      if (input.confirmed !== true) reject('CONFIRMATION_REQUIRED')
      const item = recordRemoval(ctx, reference)
      changed(ctx)
      return item
    }
    case 'control.deletions': {
      const after = seq(input.after ?? 0)
      if (after > d.deletionSeq) reject('HISTORY_GAP')
      const items: Removed[] = []
      for (let i = after + 1; i <= d.deletionSeq && items.length < 100; i++) {
        items.push(store.get<Removed>(bucket(ctx, 'removals'), String(i)) ?? reject('HISTORY_GAP'))
      }
      return { items, next: after + items.length, deletionSeq: d.deletionSeq }
    }
    case 'control.sync':
    case 'control.chunk': {
      if (input.controlRevision !== d.revision || (input.deletionSeq ?? 0) !== d.deletionSeq) reject('REVISION_STALE')
      if (action === 'control.sync') return sync(ctx)
      const entry = getManifest(ctx, seq(input.position))
      const i = seq(input.index, entry.hashes.length - 1)
      return getPart(ctx, entry.fence, entry.batchId, i, entry.hashes[i])
    }
    default: reject('UNKNOWN_ACTION')
  }
}
