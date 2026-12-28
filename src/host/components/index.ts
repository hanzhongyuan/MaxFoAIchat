import { isDeepStrictEqual } from 'node:util'
import { RoleManager, type RoleBinding, type RoleSnapshot } from '../../harness/roles/index.ts'
import type { Store } from '../../kernel/store/index.ts'
import { digest } from '../config.ts'
import { assemble, deferred, definition, key, roleId, v1,
  type Body, type Entry, type Implementation, type WorkKey } from './matchers.ts'

export type { Implementation, WorkKey } from './matchers.ts'
// A host that joins other services to this binding must move the whole set.
export const componentBindings = 'host.components.sets'
export interface ReceiptOptions {
  accountId: string
  authorize: (action: 'read' | 'write' | 'replace', scopeId?: string) => boolean
  now?: () => number
  /** Trusted host only. Join a replacement to other synchronous writes in this Store.
   * A failure rolls back the entire publication, including the receipt binding. */
  beforePublish?: (binding: Readonly<RoleBinding>) => void
}
export interface Match extends WorkKey { bindingId: string, waitRef: string, receiptRef: string }
type Engine = ReturnType<typeof assemble>
type Kind = 'wait' | 'receipt'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}
function text(value: string) {
  check(typeof value === 'string' && value.trim(), 'Invalid receipt reference')
  return value
}
function identity(input: WorkKey) {
  check(Number.isSafeInteger(input.attempt) && input.attempt > 0, 'Invalid receipt attempt')
  return { scopeId: text(input.scopeId), workId: text(input.workId), attempt: input.attempt }
}
function bodyRef(id: string, body: Body) {
  check(Number.isSafeInteger(body.priority) && (body.notBefore === undefined ||
    Number.isSafeInteger(body.notBefore)), 'Invalid receipt scheduling data')
  return digest(JSON.stringify([id, text(body.ref), body.priority, body.notBefore]))
}

/** The account owner supplies an already-open Store and authenticated evidence
 * references. No command, filename or plugin definition is accepted from a UI. */
export async function openReceiptRole(store: Store, options: ReceiptOptions) {
  const { accountId, authorize, beforePublish, now = Date.now } = options
  const bodies = 'host.components.receipts.' + digest(text(accountId))
  let live: Engine
  let binding: RoleBinding
  let switching: Promise<void> | undefined
  let closed = false
  let projected: string | undefined
  const roles = new RoleManager(store, {
    accountId, now,
    environment: def => ({
      purpose: 'match-receipts', contract: definition('scan').contract,
      trusted: isDeepStrictEqual(def, definition(def.implementation)),
      capabilities: [], dependencies: {}, permissionRevision: '1',
    }),
    readyToReplace: old => old.bindingId === binding.bindingId && live.host.frozen &&
      !live.host.activeCalls && !live.host.activeJobs,
  })

  function allowed(action: Parameters<ReceiptOptions['authorize']>[0], scopeId?: string) {
    check(!closed && authorize(action, scopeId) === true, 'Receipt access denied')
  }
  function current() {
    check(!closed && !live.host.frozen, 'Receipt role unavailable')
    check(roles.active(roleId).bindingId === binding.bindingId, 'Stale receipt binding')
  }

  // References, not implementation-private indexes, are durable. A closed record
  // must be carried through the handoff even though its body has been erased.
  function entries(snapshot: RoleSnapshot): Entry[] {
    return snapshot.records.map(record => {
      check(record.kind === 'wait' || record.kind === 'receipt', 'Invalid receipt kind')
      const body = store.get<Entry['body']>(bodies, record.id)
      if (record.state !== 'active') {
        check(!body && !record.bodyRef && record.proofRef, 'Invalid receipt tombstone')
        return { record }
      }
      check(body && Number.isSafeInteger(body.position) && body.position > 0 && body.position <= snapshot.position &&
        body.scopeId === record.scopeId && key(identity(body), record.kind) === record.id &&
        bodyRef(record.id, body) === record.bodyRef && record.schemaVersion === (body.notBefore === undefined ? v1 : deferred),
      'Receipt evidence unavailable')
      return { record, body }
    })
  }

  function recover(engine: Engine, snapshot: RoleSnapshot, name: Implementation, data = entries(snapshot)) {
    if (snapshot.generation > 0) {
      const refs = new Set(data.filter(e => e.body).map(e => e.record.bodyRef))
      roles.verifyImport(store, snapshot.checksum, definition(name), record => refs.has(record.bodyRef))
    } else check(snapshot.position === 0 && !data.length, 'Receipt binding missing')
    return engine.restore(data)
  }

  async function start(engine: Engine, data: Entry[]) {
    await engine.host.start()
    check(engine.host.status === 'SERVING', 'Receipt component startup failed')
    const at = now()
    const receipts = new Set(data.filter(e => e.body && e.record.kind === 'receipt').map(e => e.record.id))
    const eligible = data.filter(e => e.body && e.record.kind === 'wait' &&
      (e.body.notBefore ?? -Infinity) <= at && receipts.has(key(e.body, 'receipt')))
    const scope = eligible[0]?.record.scopeId ?? data[0]?.record.scopeId ?? accountId
    const result = await engine.next(scope, at)
    check(result ? eligible.some(e => e.record.scopeId === scope && e.record.id === result.wait &&
      key(e.body!, 'receipt') === result.receipt) : eligible.length === 0, 'Invalid receipt probe result')
  }

  // The role binding is the only durable publication decision. Both assemblies
  // are pure and unreachable by callers until the activation transaction commits.
  async function publish(name: Implementation, expected: string | null) {
    const plan = store.transaction(() => {
      allowed('replace')
      const prepared = roles.prepare(definition(name))
      check(prepared.expectedBindingId === expected, 'Stale receipt binding')
      return prepared
    })
    const candidate = assemble(name, plan.generation, accountId, false)
    const previous = live
    try {
      const active = await roles.activate(roleId, plan.bindingId, {
        async start({ snapshot }) {
          const trial = assemble(name, plan.generation, accountId, true)
          try {
            const data = entries(snapshot)
            trial.restore(structuredClone(data))
            await start(trial, data)
            candidate.restore(data)
            await start(candidate, data)
          } finally { await trial.host.stop() }
          if (previous) {
            previous.host.freeze()
            previous.host.seal()
          }
          return true
        },
        verify(snapshot) {
          allowed('replace')
          const recovered = recover(candidate, snapshot, name)
          if (!expected) store.set(bodies, 'initialized', true)
          else if (beforePublish) {
            const { definition, bindingId, generation, environment } = plan
            store.transaction(() => beforePublish(structuredClone({ definition, bindingId, generation, environment })))
          }
          const joined = store.get<{ bindingId: string }>(componentBindings, accountId)
          check(!joined || joined.bindingId === plan.bindingId, 'Replace the bound component set together')
          return recovered
        },
      })
      binding = active
      live = candidate
      projected = undefined
    } catch (error) {
      if (previous?.host.frozen) previous.host.thaw()
      await candidate.host.stop()
      throw error
    }
    await previous?.host.stop()
  }

  if (!store.get(bodies, 'initialized')) await publish('scan', null)
  else {
    binding = roles.active(roleId)
    const name = binding.definition.implementation as Implementation
    live = assemble(name, binding.generation, accountId, false)
    try {
      const data = store.transaction(() => {
        const snapshot = roles.snapshot(binding)
        const data = entries(snapshot)
        recover(live, snapshot, name, data)
        projected = snapshot.checksum
        return data
      })
      await start(live, data)
      current()
    } catch (error) {
      await live.host.stop()
      throw error
    }
  }

  function add(kind: Kind, operationId: string, body: Body) {
    return store.transaction(() => {
      current()
      allowed('write', body.scopeId)
      const id = key(body, kind)
      const schemaVersion = body.notBefore === undefined ? v1 : deferred
      const result = roles.commit(binding, operationId, [{ id, kind: 'set', expectedRevision: 0,
        record: { scopeId: body.scopeId, kind, schemaVersion, bodyRef: bodyRef(id, body) } }])
      // A late retry still owns its original operation receipt, never its former body.
      if (!result.duplicate) store.set(bodies, id, { ...body, position: result.position })
      return result
    })
  }

  function inspect() {
    current()
    const { bindingId, generation, definition } = binding
    return { bindingId, generation, implementation: definition.implementation as Implementation,
      version: definition.version, position: roles.snapshot(binding).position }
  }

  return {
    inspect,
    async replace(name: Implementation, expectedBindingId: string) {
      current()
      check(!switching, 'Receipt replacement in progress')
      check(binding.bindingId === expectedBindingId, 'Stale receipt binding')
      if (name !== binding.definition.implementation) {
        switching = publish(name, expectedBindingId)
        try { await switching } finally { switching = undefined }
      }
      return inspect()
    },
    wait(operationId: string, input: WorkKey & { ref: string, priority?: number, notBefore?: number }) {
      return add('wait', operationId, { ...identity(input), ref: input.ref,
        priority: input.priority ?? 0, notBefore: input.notBefore })
    },
    receive(operationId: string, input: WorkKey & { ref: string }) {
      return add('receipt', operationId, { ...identity(input), ref: input.ref, priority: 0 })
    },
    async next(scopeId: string): Promise<Match | null> {
      const snapshot = store.transaction(() => {
        current()
        allowed('read', text(scopeId))
        const snapshot = roles.snapshot(binding)
        if (projected !== snapshot.checksum) {
          live.restore(entries(snapshot))
          projected = snapshot.checksum
        }
        return snapshot
      })
      const pair = await live.next(scopeId, now())
      return store.transaction(() => {
        current()
        allowed('read', scopeId)
        check(roles.snapshot(binding).checksum === snapshot.checksum, 'Receipt projection outdated')
        if (!pair) return null
        const wait = store.get<Body>(bodies, pair.wait)
        const receipt = store.get<Body>(bodies, pair.receipt)
        check(wait && receipt && wait.scopeId === scopeId && key(wait, 'wait') === pair.wait &&
          key(wait, 'receipt') === pair.receipt, 'Mismatched receipt')
        return { ...identity(wait), bindingId: binding.bindingId, waitRef: wait.ref, receiptRef: receipt.ref }
      })
    },
    consume(operationId: string, match: Match) {
      return store.transaction(() => {
        current()
        const work = identity(match)
        allowed('write', work.scopeId)
        check(match.bindingId === binding.bindingId, 'Stale receipt binding')
        const wait = key(work, 'wait'), receipt = key(work, 'receipt')
        const proofRef = digest(JSON.stringify([operationId, text(match.waitRef), text(match.receiptRef)]))
        const result = roles.commit(binding, operationId, [wait, receipt].map(id =>
          ({ id, kind: 'consume', expectedRevision: 1, proofRef })))
        if (!result.duplicate) {
          const row = store.get<Body>(bodies, wait)
          check(row?.ref === match.waitRef && (row.notBefore ?? -Infinity) <= now() &&
            store.get<Body>(bodies, receipt)?.ref === match.receiptRef, 'Mismatched receipt')
          store.delete(bodies, wait)
          store.delete(bodies, receipt)
        }
        return result
      })
    },
    withdraw(operationId: string, input: WorkKey, kind: Kind, proofRef: string) {
      return store.transaction(() => {
        current()
        check(kind === 'wait' || kind === 'receipt', 'Invalid receipt kind')
        const work = identity(input)
        allowed('write', work.scopeId)
        const id = key(work, kind)
        const result = roles.commit(binding, operationId, [{ id, kind: 'delete', expectedRevision: 1, proofRef }])
        if (!result.duplicate) store.delete(bodies, id)
        return result
      })
    },
    async close() {
      closed = true
      try { await switching } finally { await live.host.stop() }
    },
  }
}
