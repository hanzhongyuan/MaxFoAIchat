import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import { fingerprint, required } from './identity.ts'

export type WaitKind = 'reply' | 'input' | 'material' | 'manual' | 'approval' | 'receipt' |
  'authorization' | 'context' | 'model' | 'model-receipt' | 'association' | 'validation'

export interface WaitCondition {
  id: string
  revision: number
  kind: WaitKind
  /** The directed reply capability, not a display name. */
  responder: string
  /** Stable request, object version or digest. */
  subject: string
  fields?: string[]
}

export interface DirectedReply extends WaitCondition {
  channel: 'direct' | 'observation'
  outcome: 'accepted' | 'satisfied' | 'denied'
  evidence: string
  values?: Record<string, string>
}

const replies = 'harness.runtime.inbox'
const conflicts = 'harness.runtime.inbox.conflicts'

function key(workId: string, condition: WaitCondition) {
  const { id, revision, kind, responder, subject } = condition
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid wait revision')
  return fingerprint([required(workId), required(id), revision, required(kind), required(responder), required(subject)])
}

export type Match =
  | { status: 'missing' | 'conflict' }
  | { status: 'satisfied' | 'denied'; reply: DirectedReply }

/** Persist early receipts before attempting to wake a run. The ingress must authenticate the responder. */
class BuiltinDirectedInbox {
  readonly #db: Store

  constructor(store: Store) { this.#db = store }

  accept(workId: string, reply: DirectedReply) {
    if (reply.channel !== 'direct' || !['satisfied', 'denied'].includes(reply.outcome)) return 'ignored'
    required(reply.evidence)
    const id = key(workId, reply)
    return this.#db.transaction(() => {
      const current = this.#db.get<DirectedReply>(replies, id)
      if (!current) {
        this.#db.set(replies, id, reply)
        return 'received'
      }
      if (current.outcome === reply.outcome && fingerprint(current.values ?? {}) === fingerprint(reply.values ?? {})) {
        return 'duplicate'
      }
      this.#db.set(conflicts, id, { original: current, disputed: reply })
      return 'conflict'
    })
  }

  match(workId: string, wait: WaitCondition): Match {
    const id = key(workId, wait)
    if (this.#db.get(conflicts, id)) return { status: 'conflict' }
    const reply = this.#db.get<DirectedReply>(replies, id)
    if (!reply || reply.outcome === 'accepted') return { status: 'missing' }
    const allowed = wait.fields ?? []
    const fields = reply.values ?? {}
    if (Object.entries(fields).some(([name, value]) => !allowed.includes(name) || typeof value !== 'string')
      || (reply.outcome === 'satisfied' && allowed.some(f => !Object.hasOwn(fields, f)))) {
      return { status: 'conflict' }
    }
    return { status: reply.outcome, reply }
  }

  /** A trusted adjudicator can select a verified reply. Retain the conflicting pair for review. */
  decide(workId: string, reply: DirectedReply, proof: string) {
    const id = key(workId, reply)
    if (reply.channel !== 'direct' || !['denied', 'satisfied'].includes(reply.outcome)) throw new Error('Invalid decision')
    this.#db.transaction(() => {
      const pair = this.#db.get(conflicts, id)
      if (!pair) throw new Error('No conflict')
      this.#db.set(conflicts + '.resolved', fingerprint([id, required(proof)]), { pair, reply, proof })
      this.#db.set(replies, id, reply)
      this.#db.delete(conflicts, id)
    })
  }
}

export type DirectedInbox = BuiltinDirectedInbox
export const DirectedInbox = harnessClass('DirectedInbox', BuiltinDirectedInbox, import.meta.url)
