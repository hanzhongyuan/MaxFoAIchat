import { randomUUID } from 'node:crypto'
import type { Store } from '../store/index.ts'
import { EffectAuthority, type Access, type AuthorityOptions, type GrantRef } from './authority.ts'
import { AttemptBook, type EffectReceipt } from './attempts.ts'
import { audit, audited, count, digest, EffectError, ids, requireDurableBoundary, requireEffect, snapshot } from './base.ts'
import { bind, intentReference, type Binding, type EffectIntent } from './intent.ts'
import { branchKey, type Branch, type BranchRecord, type DecisionState } from './participants.ts'
import { UsageBook, type UsageReceipt } from './usage.ts'

export interface LedgerOptions extends AuthorityOptions {
  /** Only for isolated fixtures. Host code should use a durable control store. */
  simulation?: boolean
  strictUsage?: boolean
  maxQueries?: number
  queryWindowMs?: number
  /** Verify transport-authenticated branch evidence before recording it. */
  verifyPreparation?: (record: Readonly<BranchRecord>) => boolean
  /** Policy hooks on the host side. No network or blocking work inside transactions. */
  verifyApproval?: (approval: Readonly<ApprovalRequest>, digest: string) => boolean
  verifyReceipt?: (receipt: Readonly<EffectReceipt>) => boolean
  verifyUsage?: (receipt: Readonly<UsageReceipt>) => boolean
}

export interface ApprovalRequest {
  id: string
  approver: Access
  expiresAt: number
  /** The trusted policy fixes the reservation parties before user confirmation. */
  branches?: Branch[]
}

export interface Approval extends ApprovalRequest {
  binding: Binding
  authorityRefs: GrantRef[]
  verifyDevice: boolean
  verifyReceipt: boolean
  verifyUsage: boolean
  heldBy: string | null
  consumedBy: string | null
  revoked: boolean
}

export interface PrepareRequest {
  decisionId: string
  approvalId: string
  deadline: number
  branches?: Branch[]
}

export interface Decision {
  id: string
  approvalId: string
  state: DecisionState
  slot: string
  domain: string
  effectBranch: string
  operationId: string
  effectId: string
  businessKey: string
  kind: EffectIntent['kind']
  previousEffectId: string | null
  inputRef: string | null
  inputVersion: string
  digest: string
  requestHash: string
  deadline: number
  branches: Branch[]
  receipts: BranchRecord[]
  attemptId: string | null
}

export interface Release {
  /** This flag is never persisted. A replay returns the facts but no permission. */
  issued: boolean
  decision: Decision
}

export interface Delivery {
  attemptId: string
  operationId: string
  effectId: string
  businessKey: string
  digest: string
  target: string
  inputVersion: string
  parameters: unknown
}

export type Sender = (delivery: Readonly<Delivery>, signal?: AbortSignal) =>
  EffectReceipt | undefined | Promise<EffectReceipt | undefined>

const approvals = 'kernel.effects.approvals'
const revokedApprovals = 'kernel.effects.revokedApprovals'
const decisions = 'kernel.effects.decisions'
const aborted = 'kernel.effects.aborted'
const stopped = 'kernel.effects.stopped'
const slots = 'kernel.effects.slots'
const keys = 'kernel.effects.businessKeys'
const operations = 'kernel.effects.operations'
const effects = 'kernel.effects.identities'
const operationBranches = 'kernel.effects.operationBranches'
const claims = 'kernel.effects.claims'
const prepared = 'kernel.effects.prepared'

function waiting(domain: string, slot: string) {
  return 'kernel.effects.waiting.' + digest([domain, slot])
}

interface Claim {
  slot: string
  priorSlot: string | null
  priorKey: string | null
}

function participants(branches: Branch[]): Branch[] {
  requireEffect(Array.isArray(branches) && branches.length <= 64)
  const members = new Map<string, Branch>()
  for (const { participant, branch, rev } of branches) {
    const member = { participant, branch, rev }
    members.set(branchKey(member), member)
  }
  requireEffect(members.size === branches.length)
  return [...members.keys()].sort().map(key => members.get(key)!)
}

/**
 * A single trusted decision point over one control store. This is not a plugin
 * API. Identity, grant issuance, approval authentication and receipt verification
 * belong at the trusted boundary. Opaque references must not contain secrets.
 */
export class EffectLedger {
  readonly authority: EffectAuthority
  readonly #db: Store
  readonly #attempts: AttemptBook
  readonly #usage: UsageBook
  readonly #now: () => number
  readonly #options: LedgerOptions

  constructor(store: Store, options: LedgerOptions = {}) {
    const clock = options.now ?? Date.now
    this.#now = () => count(clock())
    this.#db = store
    this.#options = { ...options }
    this.authority = new EffectAuthority(store, options)
    this.#attempts = new AttemptBook(store, this.#now)
    this.#usage = new UsageBook(store, options.strictUsage === true, options.verifyUsage)
  }

  approval(id: string): Approval | undefined { return this.#db.get<Approval>(approvals, id) }
  decision(id: string): Decision | undefined { return this.#db.get<Decision>(decisions, id) }

  /** Look up the active preparation or last released action without rebuilding the request. */
  atSlot(domain: string, slot: string, branch = 'main'): Decision | undefined {
    ids(domain, slot, branch)
    return this.#db.transaction(() => {
      const id = this.#db.get<string>(slots, digest([domain, slot, branch]))
      return id ? this.decision(id) : undefined
    })
  }

  state(id: string): DecisionState | undefined {
    return this.#db.get(aborted, id) ? 'ABORTED' : this.decision(id)?.state
  }

  #checkApprover(intent: EffectIntent, approval: ApprovalRequest): GrantRef[] {
    const { approver, expiresAt } = approval
    requireEffect(count(expiresAt) > this.#now() && approver.action === 'approve' &&
      approver.resource === intent.access.resource && approver.purpose === intent.access.purpose &&
      approver.subject !== intent.access.subject, 'APPROVAL_INVALID')
    return this.authority.authorize(approver)
  }

  #verifyApproval(approval: ApprovalRequest, binding: Binding): void {
    if (!this.#options.verifyApproval) return
    const { id, expiresAt, approver } = approval
    const proof = snapshot({ id, expiresAt, approver, branches: approval.branches ?? [] })
    requireEffect(this.#options.verifyApproval(proof, binding.digest) === true, 'APPROVAL_INVALID')
  }

  approve(intent: EffectIntent, request: ApprovalRequest): Approval {
    const { id, expiresAt } = request
    ids(id)
    return audited(this.#db, this.#now, 'approval', id, () => {
      requireEffect(!this.#db.get(revokedApprovals, id), 'APPROVAL_INVALID')
      const authorityRefs = this.#checkApprover(intent, request)
      const binding = this.#bind(intent)
      const { subject, grantId, action, resource, purpose } = request.approver
      const approver = { subject, grantId, action, resource, purpose }
      const branches = participants(request.branches ?? [])
      requireEffect(!branches.length || this.#options.verifyPreparation, 'UNSUPPORTED_EFFECT')
      this.#verifyApproval({ id, expiresAt, approver, branches }, binding)
      const old = this.approval(id)
      if (old) {
        requireEffect(old.binding.digest === binding.digest && digest(old.approver) === digest(approver) &&
          old.expiresAt === expiresAt && digest(old.branches ?? []) === digest(branches) &&
          !old.revoked, 'APPROVAL_INVALID')
        return old
      }
      const approval: Approval = {
        id, expiresAt, approver, authorityRefs, binding, branches, heldBy: null, consumedBy: null, revoked: false,
        verifyDevice: !!this.#options.verifyApproval, verifyReceipt: !!this.#options.verifyReceipt,
        verifyUsage: !!intent.payment && !!this.#options.verifyUsage,
      }
      this.#db.set(approvals, id, approval)
      audit(this.#db, this.#now(), 'approved', [id, binding.digest])
      return approval
    })
  }

  revokeApproval(id: string): void {
    ids(id)
    this.#db.transaction(() => {
      if (this.#db.get(revokedApprovals, id)) return
      this.#db.set(revokedApprovals, id, true)
      audit(this.#db, this.#now(), 'approval.revoked', id)
      const approval = this.approval(id)
      if (!approval) return
      approval.revoked = true
      this.#db.set(approvals, id, approval)
      if (approval.heldBy) this.abort(approval.heldBy)
    })
  }

  #bind(intent: EffectIntent): Binding {
    const binding = bind(this.authority, intent)
    requireEffect(!this.#db.get(stopped, digest([binding.writer.domain, intent.slot])), 'DECISION_ABORTED')
    return binding
  }

  #check(intent: EffectIntent, approvalId: string, expectedHolder: string | null): Approval {
    const approval = this.approval(approvalId)
    requireEffect(approval && !approval.revoked && !approval.consumedBy && approval.heldBy === expectedHolder,
      'APPROVAL_INVALID')
    requireEffect(!approval.verifyDevice || this.#options.verifyApproval, 'APPROVAL_INVALID')
    requireEffect(!approval.verifyReceipt || this.#options.verifyReceipt, 'UNTRUSTED_RECEIPT')
    requireEffect(!approval.verifyUsage || this.#options.verifyUsage, 'UNTRUSTED_RECEIPT')
    this.#verifyApproval(approval, approval.binding)
    const refs = this.#checkApprover(intent, approval)
    const binding = this.#bind(intent)
    requireEffect(approval.binding.digest === binding.digest && digest(refs) === digest(approval.authorityRefs),
      'APPROVAL_INVALID')
    return approval
  }

  #remember(table: string, key: string, value: string): void {
    const old = this.#db.get<string>(table, key)
    if (old === undefined) this.#db.set(table, key, value)
    else requireEffect(old === value, 'IDEMPOTENCY_CONFLICT')
  }

  // The original slot and the provider business key are both checked. Changing
  // a device, operation id or one of the two keys cannot free an unresolved send.
  #claim(intent: EffectIntent, id: string, binding: Binding): void {
    const branch = intent.effectBranch ?? 'main'
    const slot = digest([binding.writer.domain, intent.slot, branch])
    const priorSlot = this.#db.get<string>(slots, slot)
    const priorKey = this.#db.get<string>(keys, intent.businessKey)
    if (intent.previousEffectId) {
      const previous = priorSlot && this.decision(priorSlot)
      requireEffect(previous && (previous.effectId === intent.previousEffectId || previous.effectId === intent.effectId),
        'PENDING_REVIEW')
    }
    for (const previous of new Set([priorSlot, priorKey])) {
      if (!previous) continue
      const old = this.decision(previous)
      requireEffect(old, 'PENDING_REVIEW')
      if (old.state === 'ABORTED') continue
      requireEffect(old.state === 'RELEASED_TO_SEND', 'PENDING_REVIEW')
      const attempt = this.#attempts.get(old.id)
      if (attempt.state === 'VOID') continue
      const revision = old.effectId === intent.previousEffectId && old.businessKey !== intent.businessKey
      const repeatable = old.kind === 'repeatable' && intent.kind === 'repeatable'
      requireEffect(revision && (repeatable || attempt.state === 'CONFIRMED'), 'PENDING_REVIEW')
    }
    this.#remember(operations, intent.operationId, binding.operationHash)
    this.#remember(operationBranches, digest([intent.operationId, branch]),
      digest([intent.target, intent.parameters, intent.kind]))
    this.#remember(effects, intent.effectId, binding.commandHash)
    this.#db.set(claims, id, { slot, priorSlot: priorSlot ?? null, priorKey: priorKey ?? null })
    this.#db.set(slots, slot, id)
    this.#db.set(keys, intent.businessKey, id)
  }

  #finishPreparation(d: Decision, released: boolean): void {
    const claim = this.#db.get<Claim>(claims, d.id)
    requireEffect(claim && this.#db.get(slots, claim.slot) === d.id &&
      this.#db.get(keys, d.businessKey) === d.id, 'IDEMPOTENCY_CONFLICT')
    if (!released) {
      // A failed revision cannot hide a prior completed or unresolved effect.
      if (claim.priorSlot) this.#db.set(slots, claim.slot, claim.priorSlot)
      else this.#db.delete(slots, claim.slot)
      if (claim.priorKey) this.#db.set(keys, d.businessKey, claim.priorKey)
      else this.#db.delete(keys, d.businessKey)
    }
    this.#db.delete(claims, d.id)
    this.#db.delete(prepared, d.id)
    this.#db.delete(waiting(d.domain, d.slot), d.id)
  }

  prepare(intent: EffectIntent, request: PrepareRequest): Decision {
    const { decisionId: id, approvalId, deadline } = request
    ids(id, approvalId)
    return audited(this.#db, this.#now, 'prepare', id, () => {
      requireEffect(!this.#db.get(aborted, id), 'DECISION_ABORTED')
      const members = participants(request.branches ?? this.approval(approvalId)?.branches ?? [])
      const branchIds = members.map(branchKey)
      const { intentHash } = intentReference(intent)
      const requestHash = digest([id, approvalId, intentHash, deadline, branchIds])
      const old = this.decision(id)
      if (old) {
        requireEffect(old.requestHash === requestHash, 'IDEMPOTENCY_CONFLICT')
        return old
      }
      const approval = this.#check(intent, approvalId, null)
      requireEffect(!members.length || this.#options.verifyPreparation, 'UNSUPPORTED_EFFECT')
      requireEffect(digest(members) === digest(approval.branches ?? []), 'APPROVAL_INVALID')
      requireEffect(count(deadline) > this.#now() && deadline <= approval.expiresAt, 'APPROVAL_INVALID')
      this.#claim(intent, id, approval.binding)
      const decision: Decision = {
        id, approvalId, deadline, requestHash, slot: intent.slot, digest: approval.binding.digest,
        domain: intent.lease.domain, effectBranch: intent.effectBranch ?? 'main',
        operationId: intent.operationId, effectId: intent.effectId, businessKey: intent.businessKey,
        kind: intent.kind, previousEffectId: intent.previousEffectId ?? null, inputRef: intent.inputRef ?? null,
        inputVersion: intent.inputVersion, branches: members, receipts: [], state: 'PREPARED', attemptId: null,
      }
      this.#db.set(decisions, id, decision)
      this.#db.set(prepared, id, deadline)
      this.#db.set(waiting(decision.domain, decision.slot), id, id)
      this.#db.set(approvals, approvalId, { ...approval, heldBy: id })
      audit(this.#db, this.#now(), 'prepared', id)
      return decision
    })
  }

  acceptPreparation(receipt: BranchRecord): Decision {
    const { decisionId, participant, branch, rev, receiptId, reservation, state } = receipt
    const proof = Object.freeze({
      decisionId, participant, branch, rev, receiptId, reservation, state, digest: receipt.digest,
    })
    ids(receiptId)
    requireEffect(state === 'PREPARED' && reservation &&
      this.#options.verifyPreparation?.(proof) === true, 'UNTRUSTED_RECEIPT')
    return this.#db.transaction(() => {
      const d = this.decision(decisionId)
      requireEffect(d && d.digest === proof.digest && d.state === 'PREPARED', 'UNTRUSTED_RECEIPT')
      const key = branchKey(proof)
      requireEffect(d.branches.some(member => branchKey(member) === key), 'UNTRUSTED_RECEIPT')
      const old = d.receipts.find(item => branchKey(item) === key)
      if (old) {
        requireEffect(digest(old) === digest(proof), 'IDEMPOTENCY_CONFLICT')
        return d
      }
      d.receipts.push(proof)
      this.#db.set(decisions, d.id, d)
      return d
    })
  }

  /** Atomically close a missing key as well. A later prepare cannot resurrect it. */
  abort(id: string): DecisionState {
    ids(id)
    return this.#db.transaction(() => {
      const d = this.decision(id)
      if (d?.state === 'RELEASED_TO_SEND') return d.state
      if (this.#db.get(aborted, id)) return 'ABORTED'
      if (d) {
        const approval = this.approval(d.approvalId)
        requireEffect(approval?.heldBy === id && !approval.consumedBy, 'APPROVAL_INVALID')
        this.#finishPreparation(d, false)
        this.#db.set(approvals, approval.id, { ...approval, heldBy: null })
        this.#db.set(decisions, id, { ...d, state: 'ABORTED' })
      }
      this.#db.set(aborted, id, true)
      audit(this.#db, this.#now(), 'aborted', id)
      return 'ABORTED'
    })
  }

  /** Cancel this slot permanently. A genuine new work item needs a fresh slot. */
  cancel(domain: string, slot: string): void {
    ids(domain, slot)
    this.#db.transaction(() => {
      const key = digest([domain, slot])
      if (this.#db.get(stopped, key)) return
      this.#db.set(stopped, key, true)
      for (const id of this.#db.list<string>(waiting(domain, slot))) this.abort(id)
      audit(this.#db, this.#now(), 'cancelled', key)
    })
  }

  /** Called by the decision authority during recovery, never by an offline participant. */
  expirePending(): number {
    let expired = 0
    for (const [id, deadline] of this.#db.entries<number>(prepared)) {
      if (deadline <= this.#now() && this.abort(id) === 'ABORTED') expired++
    }
    return expired
  }

  /**
   * Invoke only at the chosen egress immediately before sending. Never wait on
   * the network within this transaction. After a lost reply only query state.
   */
  release(id: string, actual: EffectIntent): Release {
    ids(id)
    requireDurableBoundary(this.#db, this.#options.simulation)
    const result = this.#db.transaction(() => {
      const d = this.decision(id)
      requireEffect(d, this.#db.get(aborted, id) ? 'DECISION_ABORTED' : 'NOT_FOUND')
      if (d.state !== 'PREPARED') return { issued: false, decision: d }
      try {
        // Nested savepoint rolls back any strict reservations on a failed check.
        return this.#db.transaction(() => this.#issue(d, actual))
      } catch (error) {
        if (!(error instanceof EffectError)) throw error
        if (error.code !== 'RECEIPTS_INCOMPLETE') this.abort(id)
        audit(this.#db, this.#now(), 'release.denied', id, error.code)
        return error
      }
    })
    if (result instanceof EffectError) throw result
    return result
  }

  #issue(d: Decision, actual: EffectIntent): Release {
    requireEffect(d.deadline > this.#now(), 'DECISION_ABORTED')
    requireEffect(d.receipts.length === d.branches.length, 'RECEIPTS_INCOMPLETE')
    for (const proof of d.receipts) {
      requireEffect(this.#options.verifyPreparation?.(Object.freeze({ ...proof })) === true, 'UNTRUSTED_RECEIPT')
    }
    const approval = this.#check(actual, d.approvalId, d.id)
    requireEffect(approval.binding.digest === d.digest, 'APPROVAL_INVALID')
    const attemptId = randomUUID()
    const queriesRemaining = count(this.#options.maxQueries ?? 3)
    const checkUntil = count(this.#now() + count(this.#options.queryWindowMs ?? 300_000))
    if (actual.payment) this.#usage.reserve(actual.payment, attemptId, checkUntil, queriesRemaining)
    const validUntil = this.authority.validUntil([...approval.authorityRefs, ...approval.binding.dependencies])
    const lease = this.authority.assertLease(approval.binding.writer)
    requireEffect(this.authority.assertOpen(lease.domain) === approval.binding.controlRev, 'DOMAIN_BLOCKED')
    const now = this.#now()
    requireEffect(now < d.deadline, 'DECISION_ABORTED')
    requireEffect(now < validUntil, 'ACCESS_DENIED')
    requireEffect(now < lease.expiresAt, 'LEASE_EXPIRED')
    this.#finishPreparation(d, true)
    this.#attempts.register({
      id: attemptId, decisionId: d.id, operationId: d.operationId, effectId: d.effectId,
      digest: d.digest, businessKey: d.businessKey, sentAt: now, state: 'SENT',
      receipt: null, resolution: null, queryCount: 0,
      queriesRemaining, checkUntil,
    })
    this.#db.set(approvals, approval.id, { ...approval, heldBy: null, consumedBy: d.id })
    d.state = 'RELEASED_TO_SEND'
    d.attemptId = attemptId
    this.#db.set(decisions, d.id, d)
    audit(this.#db, now, 'released', [d.id, attemptId])
    return { issued: true, decision: d }
  }

  /**
   * Preferred egress. The callback receives a detached, checked request exactly
   * once. Neither a lost response nor user cancellation fabricates a negative.
   */
  async dispatch(id: string, actual: EffectIntent, send: Sender, signal?: AbortSignal): Promise<Release> {
    if (signal?.aborted) this.abort(id)
    const command = snapshot(actual)
    const result = this.release(id, command)
    if (!result.issued) return result
    const d = result.decision
    const delivery = Object.freeze({
      attemptId: d.attemptId!, operationId: d.operationId, effectId: d.effectId,
      businessKey: d.businessKey, digest: d.digest, target: command.target,
      inputVersion: d.inputVersion, parameters: command.parameters,
    })
    let proof: EffectReceipt | undefined
    try {
      proof = await send(delivery, signal)
    } catch {
      // The transport error may contain credentials. Only store the uncertainty.
      this.markUnknown(id)
      return result
    }
    if (!proof) this.markUnknown(id)
    else {
      try {
        this.recordReceipt(id, proof)
      } catch (error) {
        if (error instanceof EffectError) this.markUnknown(id)
        throw error
      }
    }
    return result
  }

  pending() { return this.#attempts.pending() }
  attempt(id: string) { return this.#attempts.get(id) }
  markUnknown(id: string) { return this.#attempts.unknown(id) }
  claimQuery(id: string) {
    requireDurableBoundary(this.#db, this.#options.simulation)
    return this.#attempts.query(id)
  }

  /** Only a trusted receipt adapter may call this. Old writers cannot advance work. */
  recordReceipt(id: string, receipt: EffectReceipt) {
    const d = this.decision(id)
    const approval = d && this.approval(d.approvalId)
    requireEffect(approval && (!approval.verifyReceipt || this.#options.verifyReceipt), 'UNTRUSTED_RECEIPT')
    if (this.#options.verifyReceipt) {
      requireEffect(this.#options.verifyReceipt(Object.freeze({ ...receipt })) === true, 'UNTRUSTED_RECEIPT')
    }
    return this.#attempts.record(id, receipt)
  }

  recordVerification(id: string, proof: EffectReceipt, verifier: Access) {
    return this.#db.transaction(() => {
      const decision = this.decision(id)
      const binding = decision && this.approval(decision.approvalId)?.binding
      requireEffect(binding && verifier.action === 'verify' && verifier.resource === binding.resource &&
        verifier.purpose === binding.purpose, 'ACCESS_DENIED')
      this.authority.authorize(verifier)
      return this.#attempts.record(id, proof, verifier.subject)
    })
  }

  configureLimits(payer: string, limits: Record<string, number>) { this.#usage.configure(payer, limits) }
  limits(payer: string) { return this.#usage.limits(payer) }
  recordUsage(receipt: UsageReceipt) { return this.#usage.settle(receipt) }
  usage(payer: string) { return this.#usage.summary(payer) }
  pendingUsage(payer: string) { return this.#usage.pending(payer) }
  claimUsageQuery(attemptId: string) {
    requireDurableBoundary(this.#db, this.#options.simulation)
    return this.#usage.query(attemptId, this.#now)
  }
}
