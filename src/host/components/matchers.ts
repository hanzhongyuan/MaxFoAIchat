import { AssemblyHost, type Contract, type Manifest } from '../../kernel/assembly/index.ts'
import type { RoleDefinition, RoleRecord } from '../../harness/roles/index.ts'
import { digest } from '../config.ts'

export type Implementation = 'scan' | 'priority'
export interface WorkKey { scopeId: string, workId: string, attempt: number }
export interface Body extends WorkKey {
  ref: string
  priority: number
  notBefore?: number
}
export interface Entry { record: RoleRecord, body?: Body & { position: number } }
interface Request { scopeId: string, now: number }
interface Pair { wait: string, receipt: string }
type Select = (request: Request) => Pair | null

export const roleId = 'maxfo.receipts'
export const v1 = 'work:1'
export const deferred = 'work:2'
const text = { type: 'string', minLength: 1 }
const contract: Contract = {
  id: roleId, version: '1.0.0', kind: 'single',
  methods: { next: {
    effect: 'pure',
    input: { type: 'object', additionalProperties: false, required: ['scopeId', 'now'],
      properties: { scopeId: text, now: { type: 'integer' } } },
    output: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false,
      required: ['wait', 'receipt'], properties: { wait: text, receipt: text } }] },
  } },
}

export function key({ scopeId, workId, attempt }: WorkKey, kind: 'wait' | 'receipt') {
  return JSON.stringify([scopeId, workId, attempt, kind])
}

// The scan implementation needs no secondary index. The earliest eligible wait wins.
function scan(entries: Entry[]): Select {
  const ordered = entries.filter(e => e.body && e.record.kind === 'wait')
    .sort((a, b) => a.body!.position - b.body!.position)
  return ({ scopeId }) => {
    for (const { record, body } of ordered) {
      if (record.scopeId !== scopeId) continue
      const receipt = key(body!, 'receipt')
      if (entries.some(e => e.body && e.record.id === receipt)) return { wait: record.id, receipt }
    }
    return null
  }
}

// Build the join once per projection. Delay is a hard gate, priority only breaks
// competition between ready pairs, and equal priorities retain arrival order.
function priority(entries: Entry[]): Select {
  const receipts = new Set(entries.filter(e => e.body && e.record.kind === 'receipt').map(e => e.record.id))
  const ready = new Map<string, Entry[]>()
  for (const entry of entries) {
    if (!entry.body || entry.record.kind !== 'wait' || !receipts.has(key(entry.body, 'receipt'))) continue
    const scope = entry.record.scopeId
    if (!ready.has(scope)) ready.set(scope, [])
    ready.get(scope)!.push(entry)
  }
  for (const group of ready.values()) {
    group.sort((a, b) => b.body!.priority - a.body!.priority || a.body!.position - b.body!.position)
  }
  return ({ scopeId, now }) => {
    const first = ready.get(scopeId)?.find(e => (e.body!.notBefore ?? -Infinity) <= now)
    return first ? { wait: first.record.id, receipt: key(first.body!, 'receipt') } : null
  }
}

const registry = {
  scan: { version: '1.0.0', schemas: [v1], build: scan },
  priority: { version: '2.0.0', schemas: [v1, deferred], build: priority },
}

/** The digest pins the built-in descriptor, not an externally supplied package. */
export function definition(name: string): RoleDefinition {
  if (typeof name !== 'string' || !Object.hasOwn(registry, name)) throw new Error('Unknown receipt implementation')
  const { version, schemas } = registry[name as Implementation]
  return {
    roleId, purpose: 'match-receipts', implementation: name, version, publisher: 'maxfo.host',
    contract: contract.id + '@' + contract.version, schemaVersions: [...schemas],
    artifactDigest: digest(JSON.stringify([contract, name, version, schemas])),
    dependencies: [], capabilities: [], modelSlots: [],
  }
}

/** Neither loader can reach the account, effects, or a caller-provided entry point. */
export function assemble(name: Implementation, generation: number, partitionId: string, trial: boolean) {
  const def = definition(name)
  const plugin = def.publisher + '.' + name
  const manifest: Manifest = { id: plugin, version: def.version, modes: ['A'],
    provides: [{ name: 'matcher', contract: def.contract, lifetime: 'singleton' }] }
  let select: Select | undefined
  const host = new AssemblyHost({
    profileId: roleId, planRev: generation, contracts: [contract],
    bundles: [{ bundle: plugin, publisher: def.publisher, version: def.version,
      digest: def.artifactDigest, plugins: [manifest] }],
    plugins: { [plugin]: { enabled: true, mode: 'A', phase: 2, start: 'auto', critical: true } },
  }, {
    [plugin]: () => ({
      services: { matcher: () => ({ next: input => select!(input as Request) }) },
      ready: () => !!select,
      dispose: () => { select = undefined },
    }),
  }, {
    partitionId,
    trust: (bundle, node, mode) => mode === 'A' && node.id === plugin && bundle.digest === def.artifactDigest,
  }, trial)
  return {
    host,
    restore(entries: Entry[]) {
      const records = new Map<string, RoleRecord>()
      for (const { record, body } of entries) {
        if (!def.schemaVersions.includes(record.schemaVersion) || records.has(record.id) ||
            (record.state === 'active') !== !!body) throw new Error('Invalid receipt projection')
        records.set(record.id, record)
      }
      select = registry[name].build(entries)
      return [...records.values()]
    },
    next: (scopeId: string, now: number) => host.invoke(roleId, 'next', { scopeId, now }) as Promise<Pair | null>,
  }
}
