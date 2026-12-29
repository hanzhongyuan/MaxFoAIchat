import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import { check, digest, namespace, required, unique } from './common.ts'

/** All fields describe requirements or provenance. Never export local model/authorization bindings. */
export interface RoleDefinition {
  roleId: string
  purpose: string
  contract: string
  implementation: string
  version: string
  publisher: string
  forwardedBy?: string
  artifactDigest: string
  schemaVersions: string[]
  capabilities?: string[]
  dependencies?: string[]
  modelSlots?: { id: string; inputs: string[]; reasoning?: string[] }[]
}

export interface RoleEnvironment {
  purpose: string
  contract: string
  /** Actual authority to use this implementation and its state in the specified scope. */
  trusted: boolean
  capabilities: string[]
  dependencies: Record<string, string>
  models?: Record<string, { modelRef: string; inputs: string[]; reasoning?: string; permitted: boolean }>
  permissionRevision: string
}

export interface RoleOptions {
  accountId: string
  environment: (definition: RoleDefinition) => RoleEnvironment
  /** The host must have quiesced the old writer or saved a verified checkpoint. */
  readyToReplace?: (old: RoleBinding) => boolean
  now?: () => number
  /** Effective scope checked again at every read, including pagination. */
  canRead?: (roleId: string, scopeId: string, callerId: string) => boolean
  readRevision?: (roleId: string, scopeId: string, callerId: string) => string
  onProbeCleanupFailure?: (roleId: string, bindingId: string) => void
}

export interface RoleBinding {
  definition: RoleDefinition
  generation: number
  bindingId: string
  environment: string
}

export interface RolePlan extends RoleBinding {
  expectedBindingId: string | null
}

export interface RoleRecord {
  id: string
  scopeId: string
  revision: number
  schemaVersion: string
  kind: 'fact' | 'wait' | 'receipt' | 'effect' | 'notice'
  state: 'active' | 'deleted' | 'consumed' | 'revoked' | 'expired'
  /** A stable reference to versioned public state, never a private cache key. */
  bodyRef?: string
  proofRef?: string
  expiresAt?: number
}

export type RoleChange = { id: string; expectedRevision: number } & (
  { kind: 'set'; record: Pick<RoleRecord, 'scopeId' | 'kind' | 'schemaVersion' | 'expiresAt'> & { bodyRef: string } } |
  { kind: 'delete' | 'consume' | 'revoke'; proofRef: string }
)

export interface RoleSnapshot {
  roleId: string
  contract: string
  generation: number
  position: number
  after: number
  records: RoleRecord[]
  checksum: string
}

export interface RoleProbe {
  /** Trial environments receive no database, trusted handle or executable tool. */
  start: (input: { definition: RoleDefinition; snapshot: RoleSnapshot; tools: [] }) => Promise<boolean> | boolean
  /** Return the public records the new implementation can continue to honour. */
  verify: (snapshot: RoleSnapshot) => RoleRecord[]
  dispose?: () => void | Promise<void>
}

function manifest(input: RoleDefinition): RoleDefinition {
  const definition: RoleDefinition = {
    roleId: required(input.roleId, 'role'),
    purpose: required(input.purpose, 'purpose'),
    contract: required(input.contract, 'contract'),
    implementation: required(input.implementation, 'implementation'),
    version: required(input.version, 'implementation version'),
    publisher: required(input.publisher, 'publisher'),
    artifactDigest: required(input.artifactDigest, 'artifact digest'),
    schemaVersions: unique(input.schemaVersions, 'schema'),
    capabilities: unique(input.capabilities ?? [], 'capability'),
    dependencies: unique(input.dependencies ?? [], 'dependency'),
    modelSlots: (input.modelSlots ?? []).map(slot => ({
      id: required(slot.id, 'model slot'),
      inputs: unique(slot.inputs, 'input modality'),
      reasoning: unique(slot.reasoning ?? [], 'reasoning level'),
    })),
  }
  if (input.forwardedBy !== undefined) definition.forwardedBy = required(input.forwardedBy, 'forwarder')
  check(new Set(definition.modelSlots?.map(m => m.id)).size === definition.modelSlots?.length, 'Duplicate model slot')
  return definition
}

function environmentKey(definition: RoleDefinition, environment: RoleEnvironment) {
  const issues: string[] = []
  if (environment.trusted !== true) issues.push('untrusted implementation')
  if (definition.purpose !== environment.purpose) issues.push('purpose')
  if (definition.contract !== environment.contract) issues.push('contract')
  for (const cap of definition.capabilities ?? []) if (!environment.capabilities.includes(cap)) issues.push('capability ' + cap)
  const dependencies = (definition.dependencies ?? []).map(name => {
    if (!Object.hasOwn(environment.dependencies, name) || !environment.dependencies[name]) issues.push('dependency ' + name)
    return [name, environment.dependencies[name]]
  })
  const models = (definition.modelSlots ?? []).map(slot => {
    const model = environment.models?.[slot.id]
    if (!model?.modelRef || model.permitted !== true) issues.push('model ' + slot.id)
    else {
      for (const input of slot.inputs) if (!model.inputs.includes(input)) issues.push(slot.id + ' input ' + input)
      if (slot.reasoning?.length && (!model.reasoning || !slot.reasoning.includes(model.reasoning))) {
        issues.push(slot.id + ' reasoning')
      }
    }
    return [slot.id, model]
  })
  check(!issues.length, 'Role unavailable: ' + issues.join(', '))
  return digest([definition, required(environment.permissionRevision, 'authorization revision'), dependencies, models])
}

function recordsFit(definition: RoleDefinition, snapshot: RoleSnapshot) {
  for (const row of snapshot.records) {
    check(definition.schemaVersions.includes(row.schemaVersion), 'Unsupported role schema ' + row.schemaVersion)
  }
}

interface Receipt {
  operation: string
  position: number
}

type ImportView = Pick<Store, 'get' | 'list'>

/** Public obligations survive a replacement in a common transaction domain. */
class BuiltinRoleManager {
  readonly #store: Store
  readonly #options: RoleOptions
  readonly #now: () => number

  constructor(store: Store, options: RoleOptions) {
    this.#store = store
    required(options.accountId, 'account')
    this.#options = { ...options }
    this.#now = options.now ?? Date.now
  }

  #bucket(kind: string, roleId = '') {
    return namespace(this.#options.accountId, 'bindings', kind, roleId)
  }

  #environment(definition: RoleDefinition) {
    return environmentKey(definition, this.#options.environment(structuredClone(definition)))
  }

  #bound(roleId: string) {
    return this.#store.get<RoleBinding>(this.#bucket('active'), roleId)
  }

  active(roleId: string) {
    const current = this.#bound(roleId)
    check(current && this.#environment(current.definition) === current.environment, 'Role requires revalidation')
    return current
  }

  #check(ticket: RoleBinding) {
    const current = this.active(ticket.definition.roleId)
    check(current.bindingId === ticket.bindingId && current.generation === ticket.generation, 'Stale role writer')
    return current.definition
  }

  pending(roleId: string) {
    return this.#store.get<RolePlan>(this.#bucket('pending'), roleId)
  }

  prepare(input: RoleDefinition): RolePlan {
    const definition = manifest(input)
    const { roleId } = definition
    return this.#store.transaction(() => {
      const old = this.#bound(roleId)
      check(!old || (old.definition.contract === definition.contract && old.definition.purpose === definition.purpose),
        'Role contract migration required')
      const plan: RolePlan = {
        definition, bindingId: randomUUID(), expectedBindingId: old?.bindingId ?? null,
        generation: (old?.generation ?? 0) + 1, environment: this.#environment(definition),
      }
      recordsFit(definition, this.#snapshot(definition, old?.generation ?? 0))
      this.#store.set(this.#bucket('pending'), roleId, plan)
      return plan
    })
  }

  #currentPlan(roleId: string, bindingId: string) {
    const plan = this.pending(roleId)
    const old = this.#bound(roleId)
    check(plan?.bindingId === bindingId && plan.expectedBindingId === (old?.bindingId ?? null), 'Role plan superseded')
    check(this.#environment(plan.definition) === plan.environment, 'Role dependencies changed')
    return plan
  }

  /**
   * Called by the trusted host during controlled startup. Probe on a detached snapshot,
   * then verify the latest state again inside the publication transaction.
   */
  async activate(roleId: string, bindingId: string, probe: RoleProbe): Promise<RoleBinding> {
    const current = this.#bound(roleId)
    if (current?.bindingId === bindingId) return this.active(roleId)
    const trial = this.#store.transaction(() => {
      const plan = this.#currentPlan(roleId, bindingId)
      const snapshot = this.#snapshot(plan.definition, plan.generation - 1)
      recordsFit(plan.definition, snapshot)
      return { definition: plan.definition, snapshot }
    })
    try {
      check(await probe.start({ ...trial, tools: [] }) === true, 'Role trial failed')
      return this.#store.transaction(() => {
        const current = this.#bound(roleId)
        if (current?.bindingId === bindingId) return this.active(roleId)
        const plan = this.#currentPlan(roleId, bindingId)
        if (current) check(this.#options.readyToReplace?.(current) === true, 'Old writer not checkpointed')
        const { definition, generation, environment } = plan
        const snapshot = this.#snapshot(definition, generation - 1)
        recordsFit(definition, snapshot)
        const recovered = probe.verify(structuredClone(snapshot))
        check(Array.isArray(recovered) && recovered.length === snapshot.records.length &&
          digest([...recovered].sort(byId)) === digest(snapshot.records), 'Incomplete role handoff')
        this.#currentPlan(roleId, bindingId)
        check(this.#snapshot(definition, generation - 1).checksum === snapshot.checksum, 'State changed during verification')
        const published = { definition, generation, environment, bindingId }
        this.#store.set(this.#bucket('active'), roleId, published)
        this.#store.delete(this.#bucket('pending'), roleId)
        this.#store.set(this.#bucket('history', roleId), bindingId, published)
        return published
      })
    } finally {
      try {
        await probe.dispose?.()
      } catch {
        // A cleanup failure cannot turn a committed publication into a failed one.
        this.#options.onProbeCleanupFailure?.(roleId, bindingId)
      }
    }
  }

  #position(roleId: string, view: ImportView = this.#store) {
    return view.get<number>(this.#bucket('positions'), roleId) ?? 0
  }

  #snapshot(definition: RoleDefinition, generation: number, after = 0, view: ImportView = this.#store): RoleSnapshot {
    const { roleId, contract } = definition
    const position = this.#position(roleId, view)
    check(Number.isSafeInteger(after) && after >= 0 && after <= position, 'Invalid role cursor')
    const recordsBucket = this.#bucket('records', roleId)
    let records: RoleRecord[]
    if (after === 0) records = view.list<RoleRecord>(recordsBucket)
    else {
      const changed = new Set<string>()
      for (let i = after + 1; i <= position; i++) {
        const ids = view.get<string[]>(this.#bucket('changes', roleId), String(i))
        check(ids, 'Role change sequence incomplete')
        for (const id of ids) changed.add(id)
      }
      records = Array.from(changed, id => {
        const record = view.get<RoleRecord>(recordsBucket, id)
        check(record, 'Role state incomplete')
        return record
      })
    }
    const now = this.#now()
    for (const row of records) {
      if (row.state === 'active' && row.expiresAt !== undefined && row.expiresAt <= now) {
        delete row.bodyRef
        row.state = 'expired'
      }
    }
    const data = { roleId, contract, generation, position, after, records: records.sort(byId) }
    return { ...data, checksum: digest(data) }
  }

  /** Only a live trusted implementation can access the complete handoff snapshot. */
  snapshot(ticket: RoleBinding, after = 0) {
    return this.#store.transaction(() => this.#snapshot(this.#check(ticket), ticket.generation, after))
  }

  /**
   * Pass this check to DomainStore.publish before making a staged device snapshot visible.
   * The host authenticates the expected checksum independently of the received content.
   * Each live reference still requires a local decoder and a current permission check.
   */
  verifyImport(view: ImportView, expectedChecksum: string, candidate: RoleDefinition,
    canResolve: (record: RoleRecord) => boolean): boolean {
    const definition = manifest(candidate)
    const { roleId } = definition
    this.#environment(definition)
    const previous = view.get<RoleBinding>(this.#bucket('active'), roleId)
    check(previous?.definition.contract === definition.contract && previous.definition.purpose === definition.purpose,
      'Wrong role handoff')
    const snapshot = this.#snapshot(definition, previous.generation, 0, view)
    check(snapshot.checksum === expectedChecksum, 'Role state mismatch')
    recordsFit(definition, snapshot)
    const receipts = view.list<Receipt>(this.#bucket('receipts', roleId))
    const positions = new Set(receipts.map(r => r.position))
    check(positions.size === snapshot.position && receipts.length === snapshot.position, 'Role receipts incomplete')
    const revisions = new Map<string, number>()
    for (let i = 1; i <= snapshot.position; i++) {
      const changed = view.get<string[]>(this.#bucket('changes', roleId), String(i))
      check(changed?.length && positions.has(i), 'Role consumption gap')
      for (const id of changed) revisions.set(id, (revisions.get(id) ?? 0) + 1)
    }
    check(snapshot.records.length === revisions.size, 'Missing role record')
    for (const row of snapshot.records) {
      check(revisions.get(row.id) === row.revision, 'Wrong role revision')
      revisions.delete(row.id)
      if (row.state === 'active') {
        check(row.bodyRef && canResolve(row) === true, 'Role evidence unavailable')
      } else {
        check(!row.bodyRef && (row.state === 'expired' || row.proofRef), 'Incomplete terminal record')
      }
    }
    return true
  }

  /** All facts, claims, resulting work and the operation receipt commit together. */
  commit(ticket: RoleBinding, operationId: string, changes: RoleChange[]) {
    required(operationId, 'operation')
    const operation = digest(changes)
    return this.#store.transaction(() => {
      const definition = this.#check(ticket)
      const { roleId } = definition
      const receipts = this.#bucket('receipts', roleId)
      const prior = this.#store.get<Receipt>(receipts, operationId)
      if (prior) {
        check(prior.operation === operation, 'Role operation changed')
        return { position: prior.position, duplicate: true }
      }
      const ids = changes.map(c => required(c.id, 'record id'))
      check(ids.length > 0 && new Set(ids).size === ids.length, 'Empty or duplicate change')
      const bucket = this.#bucket('records', roleId)
      for (const change of changes) {
        const { id, expectedRevision } = change
        const old = this.#store.get<RoleRecord>(bucket, id)
        check((old?.revision ?? 0) === expectedRevision, 'Stale role record')
        if (old) {
          check(old.state === 'active', 'Role record already closed')
          if (change.kind === 'set' || change.kind === 'consume') {
            check(old.expiresAt === undefined || old.expiresAt > this.#now(), 'Role record expired')
          }
        }
        const revision = expectedRevision + 1
        let next: RoleRecord
        if (change.kind === 'set') {
          const record = change.record
          check(definition.schemaVersions.includes(record.schemaVersion), 'Unsupported role schema')
          check(!old || (old.kind === record.kind && old.scopeId === record.scopeId), 'Record identity changed')
          check(['fact', 'wait', 'receipt', 'effect', 'notice'].includes(record.kind), 'Unknown record type')
          check(record.expiresAt === undefined || (Number.isSafeInteger(record.expiresAt) && record.expiresAt > this.#now()),
            'Invalid record expiry')
          next = {
            id, revision, kind: record.kind, state: 'active', schemaVersion: record.schemaVersion,
            scopeId: required(record.scopeId, 'record scope'), bodyRef: required(record.bodyRef, 'public state reference'),
            ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
          }
        } else {
          check(old && ['consume', 'delete', 'revoke'].includes(change.kind), 'Missing original record')
          const state = change.kind === 'consume' ? 'consumed' : change.kind === 'delete' ? 'deleted' : 'revoked'
          next = { ...old, revision, state, proofRef: required(change.proofRef, 'proof') }
          delete next.bodyRef
        }
        this.#store.set(bucket, id, next)
      }
      const position = this.#position(roleId) + 1
      this.#store.set(this.#bucket('positions'), roleId, position)
      this.#store.set(this.#bucket('changes', roleId), String(position), ids)
      this.#store.set(receipts, operationId, { operation, position })
      return { position, duplicate: false }
    })
  }

  /** Rebuild an optional private index after the durable commit. Restoring it never consumes work. */
  async rebuild(ticket: RoleBinding, build: (snapshot: RoleSnapshot) => Promise<void> | void) {
    const snapshot = this.snapshot(ticket)
    const { checksum, position } = snapshot
    await build(snapshot)
    check(this.snapshot(ticket).checksum === checksum, 'Projection outdated')
    return { checksum, position }
  }

  /** An opaque cursor binds the reader, query, current authority and visible record set. */
  summaries(roleId: string, callerId: string, scopeId: string, limit = 20, cursor?: string) {
    return this.#store.transaction(() => {
      required(callerId, 'caller')
      required(scopeId, 'scope')
      check(Number.isSafeInteger(limit) && limit > 0 && limit <= 100, 'Invalid page size')
      const active = this.active(roleId)
      check(this.#options.canRead?.(roleId, scopeId, callerId) === true, 'Role summaries unavailable')
      const rows = this.#snapshot(active.definition, active.generation).records
        .filter(row => row.state === 'active' && row.scopeId === scopeId)
        .map(({ id, revision, kind }) => ({ id, revision, kind }))
      const revision = this.#options.readRevision?.(roleId, scopeId, callerId)
      const basis = digest([active.bindingId, active.environment, callerId, scopeId, revision, rows])
      // A cursor never grants access. Recompute visibility and the query on every page.
      // Stateless cursors can retry a dropped response and do not advance a write domain.
      const token = (index: number) => String(index) + '.' + digest([basis, index])
      let offset = 0
      if (cursor !== undefined) {
        offset = Number(cursor.split('.', 1)[0])
        check(Number.isSafeInteger(offset) && offset > 0 && cursor === token(offset), 'Summary cursor expired')
      }
      const items = rows.slice(offset, offset + limit)
      if (offset + limit >= rows.length) return { items }
      return { items, next: token(offset + limit) }
    })
  }
}

function byId(a: RoleRecord, b: RoleRecord) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export type RoleManager = BuiltinRoleManager
export const RoleManager = harnessClass('RoleManager', BuiltinRoleManager, import.meta.url)
