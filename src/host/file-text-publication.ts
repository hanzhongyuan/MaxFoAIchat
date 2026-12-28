import { randomUUID } from 'node:crypto'
import type { SyncClient } from '../app/sync/index.ts'
import { Workspace, WorkspaceError, digest, type Candidate, type Delivery,
  type OriginalRestoration } from '../app/workspace/index.ts'
import type { Decision } from '../cloud/control/effects.ts'
import { fileTextPurpose } from '../cloud/control/file-copy.ts'
import type { TextSubmission } from '../cloud/control/file-text.ts'
import type { FileTextResult } from '../shared/file-text.ts'
import { UserError } from './http.ts'

export interface FileContext {
  client: SyncClient
  projectId: string
  ownerId: string
  deviceId: string
  bucket: string
  current: () => boolean
  writable: () => boolean
}
type Released = Decision & { maySend: boolean }
type RestorePreview = NonNullable<FileTextResult['restore']>
type Operation = ReturnType<typeof operation>
interface Attempt {
  id: string
  version: string
  path: string
  op: Operation
  phase: 'authorizing' | 'writing' | 'closed'
  result?: FileTextResult
}
const pending = { status: 'pending' } as const
const conflict = () => new UserError('本次批准、放行或回执不一致，请核对原操作。')
const table = (c: FileContext) => c.bucket + '.attempts'

function parameters(row: Candidate) {
  return digest(JSON.stringify([row.bindingId, row.parentIdentity, row.path, row.taskId, row.id,
    row.operation, row.baseline, row.acceptance, row.approval]))
}

function operation(c: FileContext, row: Candidate, source: TextSubmission, fence: number, expectedRevision: number) {
  return {
    projectId: c.projectId, grantId: source.grantId, action: 'write', purpose: fileTextPurpose,
    objectId: source.fileCode, actorId: source.actor.accountId, actorDeviceId: source.actor.deviceId,
    fence, expectedRevision, confirmed: true, recoverable: true, expiresAt: Date.now() + 60_000,
    endpointId: 'workspace', recipientId: c.deviceId, operationId: source.replyId, effectId: source.replyId,
    approvalId: randomUUID(), decisionId: randomUUID(), attemptId: randomUUID(),
    inputVersion: row.baseline!.version, contentHash: row.version, parametersHash: parameters(row),
  }
}

function matches(d: Released, op: Operation) {
  return d.decisionId === op.decisionId && d.approvalId === op.approvalId && d.operationId === op.operationId &&
    d.effectId === op.effectId && d.fence === op.fence && d.revision === op.expectedRevision &&
    d.sender?.deviceId === op.recipientId
}

export function publicationState(c: FileContext) {
  const entries = c.client.store.list<Attempt>(table(c))
  return {
    claimed: new Set(entries.map(row => row.op.operationId)),
    pending: entries.filter(row => !row.result).map(({ id, version, path }) => ({ id, version, path })),
  }
}

export function priorAttempt(c: FileContext, id: string, version: unknown) {
  const prior = c.client.store.get<Attempt>(table(c), id)
  if (prior && (prior.version !== version || prior.op.projectId !== c.projectId ||
      prior.op.recipientId !== c.deviceId)) throw conflict()
  return prior
}

/** One durable claim, before approval. Never mint another operation for
 * this candidate, even across a restart or two simultaneous windows. */
export async function publishFile(c: FileContext, ws: Workspace, row: Candidate, source: TextSubmission,
  fence: number, revision: number, requestId: string): Promise<FileTextResult> {
  const { client, ownerId } = c
  const db = client.store
  const { id, version, path } = row
  if (!c.writable() || row.acceptance?.actorId !== ownerId || row.approval || row.operation !== 'replace') {
    throw new UserError('请先由工作区主人验收该版本，再单独批准替换。')
  }
  const attempt = db.transaction(() => {
    const { claimed, pending } = publicationState(c)
    if (claimed.has(source.replyId) || priorAttempt(c, id, version) || db.get(c.bucket + '.requests', requestId) || pending.length) {
      throw new UserError('已有批准或待核对记录，请核对原操作。')
    }
    const approved = ws.approve(id, ownerId)
    const op = operation(c, approved, source, fence, revision)
    const saved: Attempt = { id, version, path, op, phase: 'authorizing' }
    db.set(c.bucket + '.requests', requestId, id)
    db.set(table(c), id, saved)
    return saved
  })
  const { op } = attempt
  const ready = () => c.writable() && priorAttempt(c, id, version)?.phase === 'authorizing' &&
    parameters(ws.candidate(id)) === op.parametersHash
  try {
    await client.call('control.approve', op)
    if (!ready()) return pending
    const prepared = await client.call<Released>('control.prepare', op)
    if (!ready() || prepared.status !== 'PREPARED' || prepared.maySend !== false ||
        !matches(prepared, op) || prepared.sender?.accountId !== ownerId) return pending
    const released = await client.call<Released>('control.release', op)
    if (!c.current() || !matches(released, op) || released.sender?.accountId !== ownerId ||
        released.proposalHash !== prepared.proposalHash) return pending
    if (released.status === 'ABORTED') return finish(c, attempt, { status: 'aborted' })
    if (released.status !== 'RELEASED_TO_SEND' || released.maySend !== true || released.attemptId !== op.attemptId ||
        released.receipt || !db.transaction(() => {
          if (!ready()) return false
          attempt.phase = 'writing'
          db.set(table(c), id, attempt)
          return true
        })) return pending
    // No asynchronous gap between a one-shot release and the workspace's
    // own durable intent. A broad directory grant can never replace consent.
    const publisher = new Workspace(db, { projectId: c.projectId, ownerId, maxBytes: 100 * 1024,
      authorize: r => c.writable() && r.actorId === ownerId && r.action === 'commit' &&
        r.candidateId === id && r.path === path && r.operation === 'replace' && r.version === version,
      check: live => parameters(live) === op.parametersHash && live.approval?.actorId === ownerId ? [] : ['approval'],
    })
    let delivery: Delivery
    try {
      delivery = publisher.commit(id, ownerId, { requestId: op.attemptId, trackReplacement: true })
    } catch {
      // A synchronous refusal before the original was moved leaves no intent
      // or delivery. Close this one attempt; never infer a refusal on restart.
      db.transaction(() => {
        if (publisher.candidate(id).deliveryId || publisher.pending().some(item => item.candidateId === id)) return
        const live = priorAttempt(c, id, version)
        if (live?.phase === 'writing' && !live.result) db.set(table(c), id, { ...live, phase: 'closed' })
      })
      return pending
    }
    return await receipt(c, attempt, released, delivery)
  } catch {
    // Recovery is a separate owner action. It only ever inspects this attempt.
    return pending
  }
}

function finish(c: FileContext, row: Attempt, result: FileTextResult) {
  if (!c.current()) return pending
  const db = c.client.store
  return db.transaction(() => {
    const original = priorAttempt(c, row.id, row.version)
    if (original?.op.attemptId !== row.op.attemptId) throw conflict()
    if (original.result) return original.result
    db.set(table(c), row.id, { ...original, result })
    return result
  })
}

async function receipt(c: FileContext, row: Attempt, released: Released,
  delivery?: Delivery, restoration?: OriginalRestoration) {
  const { op } = row
  if (restoration) {
    if (delivery || row.phase !== 'writing' || restoration.requestId !== op.attemptId ||
        restoration.projectId !== c.projectId || restoration.actorId !== c.ownerId || restoration.candidateId !== row.id ||
        restoration.path !== row.path || restoration.version !== op.contentHash || restoration.baseVersion !== op.inputVersion ||
        !restoration.object || !restoration.operationId) throw conflict()
  } else if (delivery ? delivery.candidateId !== row.id || delivery.path !== row.path || delivery.projectId !== c.projectId ||
      delivery.version !== op.contentHash || delivery.priorVersion !== op.inputVersion || delivery.grantId ||
      delivery.operation !== 'replace' || delivery.approvedBy !== c.ownerId || delivery.acceptedBy !== c.ownerId ||
      delivery.receipt.operationId !== delivery.id : row.phase !== 'closed') throw conflict()
  const result = delivery ? 'completed' : 'rejected'
  const evidenceHash = digest(JSON.stringify(restoration ?
    ['restored', restoration.operationId, op.attemptId, restoration.baseVersion, restoration.object] :
    delivery ? [delivery.receipt, delivery.version] : ['closed', op.attemptId]))
  const decision = released.receipt ? released : await c.client.call<Released>('control.receipt', {
    ...op, result, evidenceHash, ...(!delivery && { keyClosed: true }),
  })
  const saved = decision.receipt
  if (!matches(decision, op) || decision.status !== 'RELEASED_TO_SEND' || decision.attemptId !== op.attemptId ||
      decision.maySend !== false || !saved || saved.result !== result || saved.endpointId !== op.endpointId ||
      saved.contentHash !== row.version || saved.recipientId !== c.deviceId || saved.by.accountId !== c.ownerId ||
      (restoration && saved.source !== 'sender') ||
      (saved.source === 'sender' && (saved.by.deviceId !== c.deviceId || saved.evidenceHash !== evidenceHash))) {
    throw conflict()
  }
  return finish(c, row, restoration ? { status: 'restored' } :
    delivery ? { status: 'delivered', deliveryId: delivery.id } : { status: 'aborted' })
}

async function restoredReceipt(c: FileContext, row: Attempt, saved: Released, proof: OriginalRestoration) {
  try { return await receipt(c, row, saved, undefined, proof) }
  catch (error) {
    // Local restoration was committed before contacting the server. Do not
    // suggest another write when the reply goes missing.
    if (error instanceof Error && error.message.startsWith('CLOUD_')) return pending
    throw error
  }
}

/** Closing the local claim first prevents a delayed release response from
 * starting a write. A lost release can only be rejected if that gate is shut.
 * Once writing began, require an actual workspace witness, never a hash alone. */
export async function reconcileFile(c: FileContext, ws: Workspace, id: string, version: unknown,
  confirmation?: RestorePreview): Promise<FileTextResult> {
  const db = c.client.store
  const row = db.transaction(() => {
    const attempt = priorAttempt(c, id, version)
    if (!attempt || confirmation && attempt.phase !== 'writing') throw conflict()
    if (!attempt.result && attempt.phase === 'authorizing') {
      attempt.phase = 'closed'
      db.set(table(c), id, attempt)
    }
    return attempt
  })
  if (row.result) return row.result
  const { op } = row
  const ref = { projectId: c.projectId, decisionId: op.decisionId }
  const saved = await c.client.call<Released>(row.phase === 'closed' ? 'control.abort' : 'control.decision', ref)
  if (!c.current() || saved.decisionId !== op.decisionId || saved.maySend !== false) throw conflict()
  if (row.phase === 'closed' && saved.status === 'ABORTED') return finish(c, row, { status: 'aborted' })
  if (saved.status !== 'RELEASED_TO_SEND' || saved.attemptId !== op.attemptId ||
      saved.sender?.accountId !== c.ownerId || !matches(saved, op)) throw conflict()
  const candidate = ws.candidate(id)
  const intent = ws.pending().find(item => item.candidateId === id)
  if (row.phase === 'closed' && !candidate.deliveryId && !intent) return receipt(c, row, saved)
  const restored = ws.originalRestoration(op.attemptId, c.ownerId)
  if (restored) return restoredReceipt(c, row, saved, restored)
  if (row.phase !== 'writing' || parameters(candidate) !== op.parametersHash) throw conflict()
  if (candidate.deliveryId) return receipt(c, row, saved, ws.delivery(candidate.deliveryId))
  if (intent?.requestId !== op.attemptId) return pending
  const inspect = () => {
    if (saved.receipt || intent.phase !== 'installing') throw conflict()
    const preview = ws.previewOriginal(id, intent.id, c.ownerId, op.attemptId)
    if (preview.id !== row.id || preview.path !== row.path || preview.version !== row.version ||
        preview.baseVersion !== op.inputVersion || preview.attemptId !== op.attemptId) throw conflict()
    return preview
  }
  if (confirmation) {
    const preview = inspect()
    if (Object.entries(preview).some(([key, value]) => confirmation[key as keyof RestorePreview] !== value)) throw conflict()
    ws.restoreOriginal(id, intent.id, c.ownerId, op.attemptId)
    const proof = ws.originalRestoration(op.attemptId, c.ownerId)
    if (!proof || proof.operationId !== intent.id) throw conflict()
    return restoredReceipt(c, row, saved, proof)
  }
  try {
    return receipt(c, row, saved, ws.reconcile(id, c.ownerId))
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === 'pending' && intent.phase === 'installing') {
      return { status: 'pending', restore: { ...inspect(), token: randomUUID() } }
    }
    // Workspace has verified that its installing fence was never crossed.
    if (!(error instanceof WorkspaceError && error.code === 'interrupted')) throw error
    const closed = db.transaction(() => {
      const live = priorAttempt(c, id, version)
      if (live?.phase !== 'writing' || live.result || ws.candidate(id).deliveryId ||
          ws.pending().some(item => item.candidateId === id)) throw conflict()
      live.phase = 'closed'
      db.set(table(c), id, live)
      return live
    })
    return receipt(c, closed, saved)
  }
}
