/** Locations are UTF-16 offsets in an immutable chapter. Ends are exclusive. */
export interface SourceRef {
  scopeId: string
  sourceId: string
  sourceRev: string
}

export interface Citation extends SourceRef {
  chapterId: string
  start: number
  end: number
  digest: string
}

export interface SourceMeta extends SourceRef {
  title: string
  publisher?: string
  publishedAt?: number
  location?: string
  target?: string
  version?: string
  effectiveAt?: number
  expiresAt?: number
  conditions?: string[]
  digest: string
}

export interface Chapter {
  id: string
  title: string
  kind?: 'text' | 'table' | 'image' | 'appendix' | 'footnote'
  /** Original text, including original layout and table contents. */
  text?: string
  /** For example, a missing scan, unit, table header or continuation. */
  missing?: string[]
  header?: string
  unit?: string
  notes?: string
  /** Other chapters needed to interpret this one. */
  references?: string[]
}

export type SourceInput = Omit<SourceMeta, 'digest'> & {
  operationId: string
  /** CAS against the previous revision of the same source, target and version. */
  expectedSourceRev?: string | null
  text?: string
  chapters?: Chapter[]
}

export type Permission = 'import' | 'retain' | 'extract' | 'model' | 'read' | 'evidence'
  | 'propose' | 'verify' | 'invalidate' | 'sync' | 'handoff'
export type KnowledgeLevel = 1 | 2 | 3
export type Confidence = 'low' | 'medium' | 'high'

/** Input to the *independent* pass never contains the first model's findings. */
export interface ReadingRequest {
  workId: string
  source: SourceMeta
  chapter: Chapter & { text: string }
  /** Offsets of this fragment within the original chapter. */
  start: number
  end: number
  before: string
  after: string
}

export interface Finding {
  quote: string
  /** An absolute offset is necessary when the quote repeats. */
  start?: number
  /** Different text is an inference. Agreement between models does not verify it. */
  text?: string
  conditions?: string[]
  topic?: string
  value?: string
}

export interface CrossReview {
  /** Entry ids from the current source revision only. */
  links?: { left: string; right: string; kind: 'exception' | 'conflict' | 'related' }[]
  gaps?: string[]
}

type Result<T> = Promise<T> | T

export interface Reader {
  extract(request: ReadingRequest): Result<Finding[]>
  reread(request: ReadingRequest): Result<Finding[]>
  crossCheck?(request: {
    workId: string
    source: SourceMeta
    entries: Entry[]
    chapters: Chapter[]
  }): Result<CrossReview>
}

/** A transport may report this only if it knows the attempt did not execute. */
export class NotExecutedError extends Error {}

export interface Verification {
  outcome: 'verified' | 'inconclusive' | 'refuted'
  method: string
  traceId: string
  conditions: string[]
}

export interface Proposal extends SourceRef {
  operationId: string
  entryId?: string
  expectedRevision?: number
  text: string
  evidence: Citation[]
  conditions?: string[]
  /** Immutable experimental record or external independent proof identifier. */
  proofId?: string
}

export interface KnowledgeOptions {
  /** Bound by the host to the actual principal, purpose and audience. Defaults to deny. */
  authorize: (action: Permission, source: SourceRef, purpose?: string) => boolean
  now?: () => number
  reader?: Reader
  /** Optional local encoder approved for these materials. */
  embed?: (text: string) => readonly number[]
  /** Trusted proof checker. Never inferred from an LLM score or majority vote. */
  verify?: (request: Readonly<Proposal>, excerpts: readonly string[]) => Verification
  maxFragmentChars?: number
  maxStagesPerBatch?: number
  maxStagesPerSource?: number
  parallelism?: number
  /** Optional fence against writes by a replaced component. */
  canCommit?: () => boolean
}

export interface Entry extends SourceRef {
  entryId: string
  revision: number
  text: string
  level: KnowledgeLevel
  evidence: Citation[]
  conditions: string[]
  topic?: string
  value?: string
  verification?: Verification
  refuted?: boolean
}

export interface KnowledgeItem extends Entry {
  title: string
  chapterTitles: string[]
  location?: string
  effectiveAt?: number
  expiresAt?: number
  target?: string
  version?: string
  publishedAt?: number
  publisher?: string
  confidence: Confidence
  reason: string
  conflicts: string[]
  related: string[]
  historical: boolean
  gaps: string[]
}

export interface Query {
  scopeId: string
  query: string
  purpose?: string
  target?: string
  version?: string
  sourceId?: string
  sourceRev?: string
  at?: number
  limit?: number
  history?: boolean
}

export interface LookupResult {
  items: KnowledgeItem[]
  gaps: string[]
}

export type Stage = 'extract' | 'reread' | 'crossCheck'

export interface Coverage extends SourceMeta {
  chapters: {
    id: string
    title: string
    fragments: number
    extracted: number
    checked: number
    complete: boolean
    gaps: string[]
  }[]
  /** An in-flight request surviving restart must be reconciled before replay. */
  unsettled: { workId: string; stage: Stage; chapterId?: string }[]
  checked: number
  total: number
  complete: boolean
  conflicts: string[][]
  conflictsTruncated: boolean
  gaps: string[]
  attempts: number
  state: 'partial' | 'complete' | 'conflict'
}

export type Invalidation = SourceRef & {
  reason: 'revoked' | 'deleted' | 'superseded' | 'expired' | 'invalid'
  operationId: string
}

export interface CatalogPage {
  scopeId: string
  /** Monotonically increasing revision assigned by the catalog authority. */
  revision: number
  batchId: string
  index: number
  total: number
  entries: SourceRef[]
}
