import {
  active, blocked, bucket, context, id, digest, domains, key, leaseValid, owner, parentState, reject, revision, same,
  seq, subject, sum, writer, type Context, type Domain, type Subject,
} from './state.ts'
import { future, right, verifyGrant, type Right } from './permissions.ts'
import type { Session } from '../auth/index.ts'
import { chatMembership, currentMember, load } from '../chat/rooms.ts'
import { indexed } from '../chat/shared.ts'
import { closedProjects } from '../chat/scope.ts'
import { fileTextPurpose } from './file-copy.ts'
import { checkFileProposal } from './file-text.ts'

export interface Proposal {
  operationId: string
  effectId: string
  objectId: string
  action: Right
  purpose: string
  recipientId: string
  endpointId: string
  inputVersion: string
  contentHash: string
  parametersHash: string
  grantId?: string
  actor: Subject
}
interface Approval {
  approvalId: string
  by: Subject
  sender: Subject
  fence: number
  revision: number
  parentRevision: number
  expiresAt: number
  proposal: Proposal
  dependencyHash: string
  reserved?: string
  revoked?: true
  consumed?: true
}
export interface Decision {
  decisionId: string
  status: 'PREPARED' | 'ABORTED' | 'RELEASED_TO_SEND'
  approvalId?: string
  operationId?: string
  effectId?: string
  proposalHash?: string
  fence?: number
  revision?: number
  parentRevision?: number
  deadline?: number
  sender?: Subject
  releasedAt?: number
  attemptId?: string
  receipt?: {
    evidenceHash: string, result: 'completed' | 'rejected', by: Subject, at: number,
    source: 'sender' | 'owner', contentHash: string, endpointId: string, recipientId: string,
  }
}

function proposal(ctx: Context): Proposal {
  const p = ctx.input
  const action = right(p.action)
  if (action === 'read' || action === 'pause') reject()
  if (p.participants !== undefined || p.crossDomain !== undefined) reject('UNSUPPORTED_EXIT')
  return {
    operationId: id(p.operationId), effectId: id(p.effectId), objectId: id(p.objectId),
    action, purpose: id(p.purpose), recipientId: id(p.recipientId), endpointId: id(p.endpointId),
    inputVersion: id(p.inputVersion), contentHash: digest(p.contentHash), parametersHash: digest(p.parametersHash),
    grantId: p.grantId === undefined ? undefined : id(p.grantId),
    actor: subject(ctx, id(p.actorId ?? ctx.domain.ownerId), id(p.actorDeviceId)),
  }
}

function dependencies(ctx: Context, p: Proposal) {
  if (!active(ctx, p.actor)) reject('GRANT_REVOKED')
  if (p.purpose === fileTextPurpose) checkFileProposal(ctx, p)
  if (p.grantId) return verifyGrant(ctx, p.grantId, p.actor, p.action, p.objectId, p.purpose)
  if (p.actor.accountId !== ctx.domain.ownerId) reject('FORBIDDEN')
  return []
}

function getApproval(ctx: Context, approvalId: string) {
  return ctx.store.get<Approval>(bucket(ctx, 'approvals'), approvalId) ?? reject('APPROVAL_REQUIRED')
}
function saveApproval(ctx: Context, a: Approval) {
  ctx.store.set(bucket(ctx, 'approvals'), a.approvalId, a)
  ctx.notice.add(ctx.domain.ownerId)
}
// A closed parent also seals every child exit. Keep receipt and decision
// queries available to the original sender, including after a lease change.
export function projectClosed({ domain, store }: Context) {
  return domain.kind === 'project' && !!store.get(closedProjects, domain.parentId ?? domain.id)
}
function approve(ctx: Context) {
  const { domain, input, store } = ctx
  const approvalId = id(input.approvalId)
  if (input.confirmed !== true) reject('CONFIRMATION_REQUIRED')
  if (projectClosed(ctx) || blocked(ctx) || domain.transfer || domain.recoveryPending) reject('BLOCKED')
  if (!domain.holder || !leaseValid(ctx) || domain.fence !== seq(input.fence)) reject('LEASE_STALE')
  revision(ctx)
  const p = proposal(ctx)
  const a: Approval = {
    approvalId, by: ctx.self, sender: domain.holder, fence: domain.fence,
    revision: domain.revision, parentRevision: parentState(ctx)?.revision ?? 0,
    expiresAt: future(ctx, input.expiresAt), proposal: p, dependencyHash: sum(dependencies(ctx, p)),
  }
  const prev = store.get<Approval>(bucket(ctx, 'approvals'), approvalId)
  if (prev) {
    if (sum(prev) !== sum(a)) reject('APPROVAL_CONFLICT')
    return prev
  }
  saveApproval(ctx, a)
  return a
}

function decision(ctx: Context, name: string) {
  return ctx.store.get<Decision>(bucket(ctx, 'decisions'), name)
}

function releaseRevision(ctx: Context, d: Decision) {
  // The receipt can arrive later. Only immutable release facts identify its original attempt.
  return sum([ctx.domain.id, d.decisionId, d.operationId, d.effectId, d.attemptId, d.proposalHash,
    d.approvalId, d.sender, d.releasedAt, d.fence, d.revision, d.parentRevision])
}

function receiptOwner(ctx: Context) {
  const { domain, self, store, now } = ctx
  owner(ctx)
  if (domain.kind !== 'project') reject('FORBIDDEN')
  const seat = chatMembership(store, domain.id, self.accountId, now)
  if (!seat || seat.asAgentId || seat.membershipId !== self.membershipId) reject('FORBIDDEN')
  if (domain.parentId) {
    parentState(ctx)
    const parent = chatMembership(store, domain.parentId, self.accountId, now)
    if (!parent || parent.asAgentId) reject('FORBIDDEN')
  }
}

/** Only facts from the consumed approval and its immutable release. Never
 * reconcile a reservation on this read or re-authorize a previous sender. */
function receiptDetail(ctx: Context, d: Decision) {
  const { domain, store } = ctx
  if (d.status !== 'RELEASED_TO_SEND') reject('RECEIPT_CONFLICT')
  const a = getApproval(ctx, id(d.approvalId))
  const p = a.proposal
  if (!a.consumed || a.approvalId !== d.approvalId || !same(a.sender, d.sender) ||
      sum(p) !== d.proposalHash || p.operationId !== d.operationId || p.effectId !== d.effectId ||
      store.get(bucket(ctx, 'attempts'), id(d.attemptId)) !== d.decisionId ||
      store.get(bucket(ctx, 'effects'), p.effectId) !== d.decisionId) reject('HISTORY_GAP')
  return {
    conversationId: domain.id, decisionId: d.decisionId, operationId: p.operationId,
    attemptId: id(d.attemptId), effectId: p.effectId, recipientId: p.recipientId,
    endpointId: p.endpointId, inputVersion: p.inputVersion, contentHash: p.contentHash,
    releasedAt: seq(d.releasedAt), releaseRevision: releaseRevision(ctx, d),
  }
}

function pendingDecisions(ctx: Context, ids?: string[]) {
  owner(ctx)
  return (ids ?? ctx.store.list<string>(bucket(ctx, 'pending'))).sort()
    .map(name => decision(ctx, name) ?? reject('HISTORY_GAP'))
}
const needsReceipt = (d: Decision) => d.status === 'RELEASED_TO_SEND' && !d.receipt

/** One snapshot for the whole project, including authorized task groups.
 * Only the count is used during ordinary refreshes. */
export function projectReceipts(ctx: Context, action: string, session: Session) {
  receiptOwner(ctx)
  const { store, self, input, domain, now } = ctx
  // An exact lookup also works after a lost reply. The signed receipt path
  // still refuses any change to the original result or evidence.
  if (action === 'control.receiptDetails' && input.decisionId !== undefined) {
    return receiptDetail(ctx, decision(ctx, id(input.decisionId)) ?? reject('DECISION_NOT_FOUND'))
  }
  const root = domain.parentId ?? domain.id
  const parent = domain.parentId ? context(store, { projectId: root }, session, now) : ctx
  const groups = [{ group: parent, decisions: pendingDecisions(parent) }]
  // Only projects created with the task index are complete. A legacy parent
  // may have both indexed and pre-index children, so still use its owner's
  // full membership list. An empty child queue has nothing to disclose.
  const hasIndex = load(store, root, now)?.taskIndex === 1
  const candidates = hasIndex ? indexed(store, 'tasks', root) : indexed(store, 'rooms', self.accountId)
  for (const groupId of candidates.sort()) {
    const ids = hasIndex ? store.list<string>(bucket({ key: key('project', groupId) }, 'pending')) : undefined
    if (ids?.length === 0) continue
    const room = load(store, groupId, now)
    if (room?.kind !== 'task' || room.parentId !== root || room.ownerId !== self.accountId ||
        !room.members.some(m => m.accountId === self.accountId && !m.asAgentId) ||
        !room.members.every(m => currentMember(store, room, m))) continue
    const group = groupId === domain.id ? ctx : context(store, { projectId: groupId }, session, now)
    groups.push({ group, decisions: pendingDecisions(group, ids) })
  }
  if (action === 'control.pendingCount') {
    let receipts = 0, reservations = 0
    for (const { group, decisions } of groups) {
      for (const d of decisions) {
        if (needsReceipt(d)) receipts++
        else if (d.status === 'PREPARED' && !reservationExpired(group, d)) reservations++
      }
    }
    return { pending: receipts + reservations, receipts }
  }
  return groups.flatMap(({ group, decisions }) => decisions.filter(needsReceipt).map(d => {
    const { effectId: _, ...details } = receiptDetail(group, d)
    return details
  }))
}

/** Re-read inside the project close transaction. Reservations are not sends:
 * the closure invalidates them before a later release can succeed. */
export function releasedForClose(ctx: Context) {
  return pendingDecisions(ctx).filter(needsReceipt).map(d => ({
    decisionId: d.decisionId, revision: releaseRevision(ctx, d),
  }))
}

function save(ctx: Context, d: Decision) {
  ctx.store.set(bucket(ctx, 'decisions'), d.decisionId, d)
  const open = d.status === 'PREPARED' || (d.status === 'RELEASED_TO_SEND' && !d.receipt)
  if (open) ctx.store.set(bucket(ctx, 'pending'), d.decisionId, d.decisionId)
  else ctx.store.delete(bucket(ctx, 'pending'), d.decisionId)
  ctx.notice.add(ctx.domain.ownerId)
  return { ...d, maySend: false }
}

function abort(ctx: Context, d: Decision) {
  if (d.status !== 'PREPARED') return { ...d, maySend: false }
  const a = getApproval(ctx, d.approvalId!)
  if (a.reserved === d.decisionId) {
    delete a.reserved
    saveApproval(ctx, a)
  }
  if (ctx.store.get(bucket(ctx, 'effects'), d.effectId!) === d.decisionId) {
    ctx.store.delete(bucket(ctx, 'effects'), d.effectId!)
  }
  d.status = 'ABORTED'
  return save(ctx, d)
}

function valid(ctx: Context, a: Approval) {
  if (a.revoked || a.consumed || a.expiresAt <= ctx.now || !active(ctx, a.by) ||
    a.revision !== ctx.domain.revision || a.parentRevision !== (parentState(ctx)?.revision ?? 0) ||
    !same(ctx.domain.holder, a.sender) || !leaseValid(ctx) || ctx.domain.fence !== a.fence ||
    ctx.domain.transfer || ctx.domain.recoveryPending || projectClosed(ctx) || blocked(ctx)) return false
  try {
    return a.dependencyHash === sum(dependencies(ctx, a.proposal))
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('CONTROL_')) return false
    throw err
  }
}

function reservationExpired(ctx: Context, d: Decision) {
  return d.deadline! <= ctx.now || d.revision !== ctx.domain.revision ||
    d.parentRevision !== (parentState(ctx)?.revision ?? 0) || !valid(ctx, getApproval(ctx, d.approvalId!))
}

/** The receipt list hides inaccessible groups. Removal must instead stop
 * when a nonempty project queue cannot be verified, without disclosing it. */
export function assertRemovalSettled(ctx: Context, session: Session) {
  receiptOwner(ctx)
  const { store, domain, now } = ctx
  if (domain.parentId) reject('FORBIDDEN')
  const root = load(store, domain.id, now) ?? reject('BLOCKED')
  if (root.id !== domain.id || root.kind !== 'project') reject('HISTORY_GAP')
  const indexedTasks = root.taskIndex === 1
  const candidates = indexedTasks ? indexed(store, 'tasks', root.id) : indexed(store, 'rooms', domain.ownerId)
  for (const groupId of new Set([root.id, ...candidates])) {
    const ref = key('project', groupId)
    const queue = store.entries<string>(bucket({ key: ref }, 'pending'))
    if (!queue.length) continue
    let group = ctx
    if (groupId !== root.id) {
      const child = store.get<Domain>(domains, ref)
      const room = load(store, groupId, now)
      // Legacy membership indexes include unrelated projects and direct rooms.
      if (!indexedTasks && child && child.parentId !== root.id && room?.parentId !== root.id) continue
      if (!child || child.id !== groupId || child.kind !== 'project' || child.ownerId !== domain.ownerId ||
          child.parentId !== root.id) reject('HISTORY_GAP')
      if (room?.kind !== 'task' || room.id !== groupId || room.parentId !== root.id ||
          !room.members.every(m => currentMember(store, room, m))) {
        reject('BLOCKED')
      }
      group = context(store, { projectId: groupId }, session, now)
      receiptOwner(group)
    }
    for (const [name, value] of queue) {
      const d = decision(group, name)
      if (!d || name !== value || d.decisionId !== name) reject('HISTORY_GAP')
      // Never abort a reservation here. Only a provably expired one can be ignored.
      if (d.status !== 'PREPARED') reject('BLOCKED')
      if (!d.approvalId || d.attemptId !== undefined || d.releasedAt !== undefined || d.receipt ||
          [d.deadline, d.revision, d.parentRevision].some(n => n === undefined || !Number.isSafeInteger(n) || n < 0)) {
        reject('HISTORY_GAP')
      }
      if (!reservationExpired(group, d)) reject('BLOCKED')
    }
  }
}

/** A tentative reservation can be released only by this authority.
 * A final release is never undone, even if its response or receipt is lost. */
function reconcile(ctx: Context, d: Decision): Decision {
  return d.status === 'PREPARED' && reservationExpired(ctx, d) ? abort(ctx, d) : d
}

function prepare(ctx: Context, decisionId: string) {
  const { store, domain, input } = ctx
  writer(ctx)
  revision(ctx)
  if (blocked(ctx)) reject('BLOCKED')
  let a = getApproval(ctx, id(input.approvalId))
  const p = proposal(ctx)
  if (sum(a.proposal) !== sum(p)) reject('APPROVAL_CONFLICT')
  if (!valid(ctx, a)) reject('APPROVAL_STALE')
  // A disconnected sender may have left a reservation behind. Resolve it
  // against authoritative time and controls before allocating another one.
  const existing = store.get<string>(bucket(ctx, 'effects'), p.effectId)
  if (existing) {
    reconcile(ctx, decision(ctx, existing) ?? reject('HISTORY_GAP'))
    a = getApproval(ctx, a.approvalId)
  }
  if (a.reserved || store.get(bucket(ctx, 'effects'), p.effectId)) reject('EFFECT_CONFLICT')
  // The only supported path is a single authority and exactly one designated
  // exit, already approved for the actual request. No remote clocks or votes.
  if (input.recoverable !== true) reject('UNSUPPORTED_EXIT')
  const d: Decision = {
    decisionId, status: 'PREPARED', approvalId: a.approvalId,
    operationId: p.operationId, effectId: p.effectId, proposalHash: sum(p),
    fence: domain.fence, sender: ctx.self, revision: domain.revision,
    parentRevision: parentState(ctx)?.revision ?? 0,
    deadline: Math.min(ctx.now + 60_000, domain.expiresAt, a.expiresAt),
  }
  a.reserved = decisionId
  saveApproval(ctx, a)
  store.set(bucket(ctx, 'effects'), p.effectId, decisionId)
  return save(ctx, d)
}

function release(ctx: Context, d: Decision) {
  writer(ctx)
  const a = getApproval(ctx, id(ctx.input.approvalId))
  if (a.reserved !== d.decisionId || !same(ctx.self, d.sender) || ctx.input.recoverable !== true ||
    d.approvalId !== a.approvalId || sum(proposal(ctx)) !== d.proposalHash) reject('APPROVAL_CONFLICT')
  const attemptId = id(ctx.input.attemptId)
  if (ctx.store.get(bucket(ctx, 'attempts'), attemptId)) reject('ATTEMPT_CONFLICT')
  ctx.store.set(bucket(ctx, 'attempts'), attemptId, d.decisionId)
  a.consumed = true
  delete a.reserved
  saveApproval(ctx, a)
  d.status = 'RELEASED_TO_SEND'
  d.attemptId = attemptId
  d.releasedAt = ctx.now
  save(ctx, d)
  return { ...d, maySend: true }
}

export function effect(ctx: Context, action: string) {
  owner(ctx)
  const { input } = ctx
  if (action === 'control.approve') return approve(ctx)
  if (action === 'control.cancelApproval') {
    const a = getApproval(ctx, id(input.approvalId))
    if (a.consumed) reject('ALREADY_RELEASED')
    a.revoked = true
    saveApproval(ctx, a)
    if (a.reserved) abort(ctx, decision(ctx, a.reserved) ?? reject('HISTORY_GAP'))
    return { revoked: true }
  }
  if (action === 'control.pending') {
    return ctx.store.list<string>(bucket(ctx, 'pending'))
      .map(name => reconcile(ctx, decision(ctx, name) ?? reject('HISTORY_GAP')))
      .filter(d => d.status !== 'ABORTED').map(d => ({ ...d, maySend: false }))
  }
  const decisionId = id(input.decisionId)
  const old = decision(ctx, decisionId)
  // A verified abort with no prior record is a durable tombstone. A stale
  // prepare request must not be able to consume an approval after recovery.
  if (action === 'control.abort') return old ? abort(ctx, old) : save(ctx, { decisionId, status: 'ABORTED' })
  if (!old) {
    if (action === 'control.prepare') return prepare(ctx, decisionId)
    reject('DECISION_NOT_FOUND')
  }
  const d = reconcile(ctx, old)
  if (action === 'control.decision') return { ...d, maySend: false,
    ...(d.status === 'RELEASED_TO_SEND' && { releaseRevision: releaseRevision(ctx, d) }) }
  if (action === 'control.receipt') {
    if (d.status !== 'RELEASED_TO_SEND' || input.effectId !== d.effectId ||
      input.operationId !== d.operationId || input.attemptId !== d.attemptId) reject('RECEIPT_CONFLICT')
    // A late terminal receipt is evidence for this exact outbound request,
    // not a new grant. The original sender may have lost its execution lease.
    const a = getApproval(ctx, d.approvalId!)
    const { contentHash, endpointId, recipientId } = a.proposal
    if (input.contentHash !== contentHash || input.endpointId !== endpointId ||
      input.recipientId !== recipientId) reject('RECEIPT_CONFLICT')
    const source = input.verifiedByUser === true ? 'owner' : 'sender'
    if (source === 'owner' ? input.confirmed !== true : !same(d.sender, ctx.self)) reject('FORBIDDEN')
    if (source === 'owner' && input.releaseRevision !== undefined) {
      receiptOwner(ctx)
      const original = receiptDetail(ctx, d)
      if (original.releaseRevision !== input.releaseRevision ||
        original.inputVersion !== input.inputVersion || original.releasedAt !== input.releasedAt) reject('RECEIPT_CONFLICT')
    }
    const result = input.result
    if (result !== 'completed' && result !== 'rejected') reject()
    const evidenceHash = digest(input.evidenceHash)
    if (d.receipt) {
      if (d.receipt.evidenceHash !== evidenceHash || d.receipt.result !== result) reject('RECEIPT_CONFLICT')
      return { ...d, maySend: false }
    }
    if (result === 'rejected' && input.keyClosed !== true) reject('RECEIPT_UNKNOWN')
    d.receipt = { result, evidenceHash, by: ctx.self, at: ctx.now, source, contentHash, endpointId, recipientId }
    return save(ctx, d)
  }
  if (d.status === 'ABORTED') return { ...d, maySend: false }
  if (d.approvalId !== input.approvalId || d.proposalHash !== sum(proposal(ctx))) reject('DECISION_CONFLICT')
  if (action === 'control.release' && d.status === 'PREPARED') return release(ctx, d)
  return { ...d, maySend: false }
}
