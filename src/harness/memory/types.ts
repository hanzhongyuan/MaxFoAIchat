/** The host supplies this context after authentication. No scope implies read access. */
export interface MemoryContext {
  actorId: string
  scopeId: string
  purpose: string
  extraScopes?: readonly string[]
  conditions?: Readonly<Record<string, string | number | boolean>>
  permissionVersion?: string | number
}

export type MemoryAction = 'scope' | 'inherit' | 'attach' | 'read' | 'history' | 'source'
  | 'propose' | 'review' | 'confirm' | 'delete' | 'expire' | 'extract' | 'model' | 'sync' | 'replace'

export interface MemoryScope {
  scopeId: string
  namespaceId: string
  parentScopeId?: string
  version: number
  active: boolean
}

export interface MemorySource {
  id: string
  version: number
  speaker: string
  text: string
  kind?: 'original' | 'summary' | 'trial' | 'progress' | 'review' | 'extraction'
  /** Optional trusted, contiguous source order. An ordered feed begins at 1. */
  stream?: string
  position?: number
  /** Any earlier segments required to understand this statement. Only references are accepted. */
  contextRefs?: readonly { id: string, version: number }[]
  /** Exclusive deadline of the source copy. An unconfirmed claim cannot outlive it. */
  expiresAt?: number
}

export interface Evidence {
  id: string
  version: number
  speaker: string
  /** UTF-16 offsets into one immutable source version. No copy of the conversation. */
  from: number
  to: number
  expiresAt?: number
}

export interface Relation {
  id: string
  version: number
  kind: 'exception' | 'replaces' | 'related' | 'derived'
}

export type MemoryKind = 'fact' | 'preference' | 'event' | 'decision' | 'intention' | 'agreement'

export interface MemoryInput {
  text: string
  topic?: string
  subject?: string
  kind?: MemoryKind
  strength?: 'default' | 'locked'
  /** Equality predicates on host-supplied attributes. Absent values never match. */
  conditions?: Readonly<Record<string, string | number | boolean>>
  inherit?: boolean
  purposes?: readonly string[]
  retention?: 'short' | 'long'
  validFrom?: number
  validUntil?: number
  endConditionRef?: string
  value?: number | string | boolean
  unit?: string
  operator?: 'exact' | 'max' | 'min'
  sources?: Evidence[]
  relations?: Relation[]
  extensions?: Record<string, unknown>
  suspended?: boolean
  activity?: 'pinned' | 'active' | 'sleeping'
}

export interface MemoryClaim extends MemoryInput {
  topic: string
  kind: MemoryKind
  sources: Evidence[]
  relations: Relation[]
  retention: 'short' | 'long'
}

export interface MemoryRevision extends MemoryClaim {
  scopeId: string
  id: string
  version: number
  previousVersion: number
  confirmed: true
  recordedAt: number
  confirmedBy: string
  candidateId: string
  deleted?: boolean
}

export interface Comparison {
  id: string
  version: number
  pending: boolean
  kind: 'conflict' | 'equivalent' | 'overlap' | 'exception' | 'unclear'
}

export interface MemoryCandidate extends MemoryClaim {
  id: string
  version: number
  scopeId: string
  recordId: string
  baseVersion: number
  kindOfChange: 'add' | 'edit' | 'delete'
  status: 'pending' | 'rejected' | 'confirmed'
  confirmed: false
  comparisons: Comparison[]
  /** Model judgments do not establish a confirmed relation or remove a structural conflict. */
  reviews?: MemoryReview[]
  proposedBy: string
  proposedAt: number
  /** A delete decision only applies to this set of dependencies. */
  impact?: { revisions: number, dependents: string[], pending: string[], pendingVersions: [string, number][] }
}

export interface ProposalOptions {
  operationId?: string
  /** Stable opaque original-message identifier for externally signed proposals. */
  originId?: string
  /** Advisory only. The host must verify the original signed proposal. */
  reviews?: readonly MemoryReview[]
}

export interface MemorySuggestion {
  text: string
  topic: string
  kind: MemoryKind
  reviews: MemoryReview[]
}
export interface ReadOptions {
  /** Fact time, independently of when the system learned about the fact. */
  at?: number
  knownAt?: number
}

export interface MemoryChange {
  cursor: number
  scopeId: string
  id: string
  version: number
  action: 'scope' | 'proposal' | 'reject' | 'revision' | 'delete' | 'coverage' | 'revoke'
  time: number
}

export interface MemoryBasis {
  /** Include the full topic set to notice a new exception with a previously unseen ID. */
  topics?: string[]
  context: string
  references: { id: string, version: number, scopeId: string }[]
  gaps: string[]
}

export interface MemoryPolicy {
  authorize: (ctx: MemoryContext, action: MemoryAction, scopeId: string, id?: string) => boolean
  now?: () => number
  /** Host lease length for one reserved source across all required analysis calls. */
  analysisLeaseMs?: number
  /** A trusted, local text encoder. Remote requests need their own grant. */
  embed?: (text: string) => readonly number[]
  /** Query-time fusion. Candidate extraction and conflict checks keep their own ranking. */
  lookupFusion?: { k: number; weightByCosine: boolean }
  /** "unknown" blocks adoption and never extends a short-lived lease. */
  condition?: (ctx: MemoryContext, ref: string) => 'open' | 'ended' | 'unknown'
  /** Checked before confirmation, including when a delayed model result arrives. */
  verifyEvidence?: (ctx: MemoryContext, evidence: Evidence) => boolean
  /** Independent second pass receives the original alone, never first-pass output. */
  analyze?: (source: Readonly<MemorySource>, phase: 'extract' | 'check',
    run: MemoryAnalysisRun) => Promise<readonly SuggestedClaim[]>
  compare?: (pair: Readonly<ReviewPair>, run: MemoryAnalysisRun) => Promise<MemoryReview['kind']>
  /** Receives no request for a blocked or unauthorized source. */
  resolveSource?: (ctx: MemoryContext, id: string, version: number) => MemorySource | undefined
  /** Optional hook for adapting a versioned public schema at handover. */
  understands?: (claim: MemoryInput) => boolean
}

export interface MemoryReview {
  id: string
  version: number
  kind: 'equivalent' | 'conflict' | 'supplement' | 'exception' | 'unclear' | 'unrelated'
}

export interface ReviewPair {
  proposed: string
  existing: string
}

export interface MemoryAnalysisRun {
  context: Readonly<MemoryContext>
  support: readonly Readonly<MemorySource>[]
  operationId: string
  check: () => void
}

export interface SuggestedClaim {
  /** Verbatim text only. A model never supplies control fields, IDs, grants or operations. */
  quote: string
  kind?: MemoryKind
  topic?: string
}

export interface Coverage {
  sourceId: string
  version: number
  status: 'processed' | 'excluded' | 'incomplete' | 'running'
  candidates: string[]
  reason?: 'temporary' | 'restricted' | 'unverified' | 'unavailable' | 'changed' | 'busy' | 'gap' | 'uncertain'
}

export interface ExtractionResult { candidates: MemoryCandidate[], coverage: Coverage[] }

export class MemoryError extends Error {
  readonly code: 'denied' | 'invalid' | 'changed' | 'stale' | 'conflict' | 'gap' | 'incompatible' | 'uncertain'
  constructor(code: MemoryError['code'], message: string) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
  }
}

export function requireMemory(ok: unknown, code: MemoryError['code'] = 'invalid'): asserts ok {
  if (ok) return
  throw new MemoryError(code, {
    denied: '无权读取或处理此记忆',
    invalid: '请检查记忆内容、适用条件或来源',
    changed: '记忆、权限或审核依据已变化，请重新核对',
    stale: '此记忆服务已移交或已失效',
    conflict: '记忆存在未处理的冲突，请先核对或修订',
    gap: '记忆同步存在缺口，请重新获取完整记录',
    incompatible: '无法保留必要的记忆语义或版本',
    uncertain: '模型请求的结果未知，自动处理已暂停'
  }[code])
}
