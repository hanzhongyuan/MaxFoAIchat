import type { CopyContext, CopyInput, CopyResult } from '../copies/index.ts'
import type { ModelMessage, ModelTool } from '../model/types.ts'

/** IDs come from the trusted producer. Text, tool output and model output cannot grant a role. */
export type ContextKind =
  | 'system' | 'goal' | 'constraint' | 'decision' | 'lesson' | 'pending' | 'user'
  | 'memory' | 'knowledge' | 'experience' | 'evidence' | 'completed' | 'assistant'
  | 'tool' | 'exchange' | 'image' | 'question' | 'criterion' | 'segment' | 'encoding'

export interface ContextRef {
  id: string
  version: string
  /** Scope of the upstream record, not a group role or an application-specific ACL. */
  scope?: string
  expiresAt?: number
}

export interface ContextBlock extends ContextRef {
  kind: ContextKind
  text?: string
  required?: boolean
  /** Even separable redactions make this source unusable for the current check. */
  requireComplete?: boolean
  /** An exception, conflicting evidence, or the specific hypothesis being verified. */
  critical?: boolean
  relevant?: boolean
  priority?: number
  step?: number
  /** For completed sections, undefined means the source cannot prove independence.
   * An empty array explicitly attests independence from other decisions. */
  dependsOn?: readonly ContextRef[]
  /** Additional verbatim fragments the compressor must preserve. */
  preserve?: readonly string[]
  /** Optional short text prepared and verified by the source adapter. */
  summary?: string
  /** Only the trusted history adapter sets this on a completed plain-text turn. */
  historyRole?: 'user' | 'assistant'
  /** Input manifest behind a provider history chain. Mandatory for opaque continuations. */
  historyManifestId?: string
  knowledge?: {
    level: 1 | 2 | 3
    confidence: 'low' | 'medium' | 'high'
    reason: string
    conditions: string
    citation: string
  }
  tool?: ModelTool
  selection?: 'lookup' | 'selected'
  /** One indivisible, complete assistant call and its corresponding tool results. */
  exchange?: {
    messages: readonly ModelMessage[]
    model: string
    protocol: string
    /** Only adapter-declared round-trip data, never internal reasoning. */
    opaque?: string
  }
  image?: {
    page: string
    inline?: string
    requireOriginal?: boolean
    ocr?: { text: string; gaps: string }
  }
}

export interface ContextScope {
  workId: string
  runId: string
  actorId: string
  taskId?: string
  model: string
  protocol: string
  audience: readonly string[]
  purpose?: 'reason' | 'review' | 'encode' | 'compress'
  /** A versioned model assignment, delivery policy and selected processing route. */
  policy?: string
  window: number
  reserve: number
  inputLimit?: number
  acceptsTools?: boolean
  acceptsImages?: boolean
  acceptsOpaque?: boolean
}

export type ContextAction = 'read' | 'send' | 'retain' | 'compress' | 'deliver'

export interface ContextRequest {
  messages: ModelMessage[]
  tools: ModelTool[]
  /** Only for an adapter which explicitly supports these fields. */
  opaque?: { message: number; value: string }[]
  /** Embedding requests bypass the conversational envelope. */
  input?: string[]
}

export interface ContextGap {
  reason: 'restricted' | 'source-changed' | 'inconsistent' | 'missing' | 'protocol' |
    'image' | 'knowledge' | 'capacity' | 'retention' | 'compression' | 'incomplete'
  blocking: boolean
  /** Omitted for restricted sources. */
  id?: string
}

export interface ContextArchive {
  save(ctx: CopyContext, input: CopyInput): { id: string }
  read(ctx: CopyContext, id: string, options: { version: string; use?: 'model' }): CopyResult
}

export interface ContextOptions {
  authorize?: (ctx: Readonly<ContextScope>, ref: Readonly<ContextRef>, action: ContextAction) => boolean
  /** When supplied, missing or unavailable versions fail closed. */
  currentVersion?: (ctx: Readonly<ContextScope>, ref: Readonly<ContextRef>) => string | null | undefined
  /** New constraints, appended messages or control changes during an asynchronous build. */
  revision?: (ctx: Readonly<ContextScope>) => string
  /** The authoritative change provider may prove that a changed revision did not
   * affect this completed output, including any newly applicable exceptions. */
  unaffected?: (ctx: Readonly<ContextScope>, prior: string | undefined, refs: readonly ContextRef[]) => boolean
  now?: () => number
  /** Must account for the complete provider envelope, tool definitions and any media. */
  estimate?: (request: ContextRequest, ctx: Readonly<ContextScope>) => number
  copies?: ContextArchive
  strategy?: string
  /** An independently selected compression model, if it differs from the main model. */
  compressionModel?: Pick<ContextScope, 'model' | 'protocol' | 'window' | 'reserve' | 'inputLimit' | 'policy'> & {
    /** Trusted role guidance, counted in the helper's input budget and summary cache key. */
    instruction?: string
  }
  /** Supplied by the runtime, with its own authorized no-tool model and call budget. */
  summarize?: (segment: Readonly<ContextBlock>, ctx: Readonly<ContextScope>,
    operationId: string, request: ContextRequest) => Promise<string> | string
  validateSummary?: (segment: Readonly<ContextBlock>, text: string) => boolean
}

export interface InputLocation extends ContextRef {
  kind: ContextKind
  coverage: 'complete' | 'partial'
  start: number
  length: number
  channel: 'messages' | 'tools' | 'input'
  digest: string
  dependencies: ContextRef[]
  summaryId?: string
}

export interface ContextManifest {
  id: string
  scope: string
  frame: string
  prefix: string
  revision?: string
  createdAt: number
  ready: boolean
  digest: string
  inputs: InputLocation[]
}

export interface ContextResult {
  status: 'ready' | 'paused'
  manifestId: string
  request: ContextRequest
  gaps: ContextGap[]
  capacity: number
  initial: number
  used: number
  compressed: string[]
  reused: string[]
  paged: number
  /** True only when paid work was deferred below the current hysteresis threshold. */
  compressionDeferred: boolean
}

/** The writer, not the model, reports the actual footprint against an immutable candidate. */
export interface ContextWrite {
  operationId: string
  manifestId: string
  artifact: string
  baseline: string
  candidate: string
  beforeDigest: string
  afterDigest: string
  /** Stable section, cell or symbol identifiers. Missing locations mean the whole artifact. */
  locations?: readonly string[]
  /** Upstream operation ids used for a translation, merge, or downstream summary. */
  upstream?: readonly string[]
}

export type ContextSource = readonly ContextBlock[] | (() => readonly ContextBlock[])
