/** Values are selected by the application for this purpose and revision. */
export interface ModelConfig {
  provider: 'deterministic' | 'openai-compatible'
  model: string
  baseURL?: string
  revision?: string
  credentialRef?: string
  reasoningEffort?: string
  supportedEfforts?: readonly string[]
  allowOmitEffort?: boolean
  stream?: boolean
  maxTokens?: number
  /** Explicit capability metadata, not inferred from a model name. */
  acceptsTools?: boolean
  acceptsImages?: boolean
  rateScope?: string
}

export interface ProposedCall {
  id: string
  ref: string
  args: Record<string, unknown>
}

export interface ModelTool {
  ref: string
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type ModelSubmission = { kind: 'chat' | 'codex', text: string }

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  calls?: readonly ProposedCall[]
  callId?: string
  /** Only caller-approved inline images. The adapter never fetches a URL. */
  images?: readonly string[]
}

interface Operation {
  requestId: string
  workId: string
  actorId: string
  taskId?: string
  purpose?: string
  config: ModelConfig
  signal?: AbortSignal
  deadline?: number
  beforeAttempt?: (transmissionId: string, purpose: CallRecord['purpose']) => boolean
  /** Applies only to a documented refusal with no cost or effects. */
  retryRejected?: boolean
}

export interface ModelRequest extends Operation {
  messages: readonly ModelMessage[]
  tools?: readonly ModelTool[]
  /** Provisional, unverified text, never a tool receipt or a final answer. */
  onDelta?: (text: string) => void
  maxContinuations?: number
  /** Check the original request plus a text continuation or tool repair prompt against the selected input budget. */
  fitsContinuation?: (messages: readonly ModelMessage[]) => boolean
  /** Strict structured replies must fit a single, complete response. */
  outputFormat?: 'text' | 'json'
  /** A stable digest of the source versions, plus the logical operation scope. */
  regeneration?: { scope: string; inputVersion: string }
}

export interface EmbeddingRequest extends Operation {
  input: readonly string[]
  dimensions?: number
}

export interface Usage {
  input?: number
  output?: number
  total?: number
}

export interface CallRecord {
  transmissionId: string
  model: string
  effort?: string
  revision?: string
  started: number
  priorChars?: number
  purpose: 'initial' | 'retry' | 'continue' | 'regenerate' | 'repair'
  status: 'sent' | 'unknown' | 'ok' | 'invalid' | 'unavailable' | 'rejected'
  /** Fixed observations from this transmission only. Never copy provider messages here. */
  issue?: 'model-not-found' | 'effort-rejected' | 'incomplete-output' | 'no-continuation' | 'disconnected' | 'proposal-interrupted'
  finishReason?: string
  providerId?: string
  providerModel?: string
  usage?: Usage
  retryAt?: number
}

export interface ResultInfo {
  requestId: string
  callsMade: number
  possibleDuplicateCharge?: boolean
}

export type ModelFailure =
  | { kind: 'unavailable'; reason: string; retryAt?: number; draft?: string; choices?: readonly string[] }
  | { kind: 'unknown'; draft?: string; reference?: string }
  | { kind: 'invalid'; reason: string; draft?: string }

export type ModelResponse = ResultInfo & (ModelFailure
  | { kind: 'answer'; text: string }
  | { kind: 'tools'; calls: ProposedCall[]; draft?: string })

export type EmbeddingResponse = ResultInfo & (ModelFailure | { kind: 'vectors'; vectors: number[][] })

export interface Rejection {
  status: number
  headers: Headers
  /** Structured provider error for contract-specific refusal checks. Never persisted. */
  error: unknown
}

export interface ModelReceipt {
  transmissionId: string
  providerId: string
  providerModel?: string
  usage?: Usage
  /** Optional when a usage-only receipt arrives. No implicit completion. */
  answer?: string
}

export interface ModelOptions {
  authorize?: (request: ModelRequest) => boolean
  authorizeEmbedding?: (request: EmbeddingRequest) => boolean
  credential?: (ref: string) => string | undefined
  /** Only return true when the adapter can prove zero acceptance, billing and effects. */
  isTemporaryRejection?: (response: Rejection) => boolean
  /** Bound local transport attests that the failed turn could only propose
   * text or function calls, and that no completion escaped the adapter. */
  interruptedProposal?: (response: Response) => boolean
  /** Fresh host evidence of recovery and permission for this exact generation.
   * A boolean never covers tools. A list can only approve a locally attested
   * proposal, and must match the entire submitted tool list in order. */
  allowRegeneration?: (request: ModelRequest, previous: CallRecord, signal: AbortSignal) =>
    boolean | Promise<boolean | { proposalOnly: string | readonly string[] }>
  /** Trusted, read-only lookup on the bound provider. Never submits a replacement job. */
  lookup?: (request: ModelRequest, call: CallRecord, signal: AbortSignal) => Promise<ModelReceipt | undefined>
  fetch?: typeof globalThis.fetch
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Persist the retry timestamp and release the worker slot immediately. */
  deferRetry?: boolean
  jitterMs?: () => number
  timeoutMs?: number
  /** Explicit local responder for fixture-driven tests. */
  simulate?: (request: ModelRequest) => string | ProposedCall[] | Promise<string | ProposedCall[]>
}
