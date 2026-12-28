export class WorkspaceError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
  }
}

export function ensure(valid: unknown, code: string, message: string): asserts valid {
  if (!valid) throw new WorkspaceError(code, message)
}

export type WorkspaceAction = 'bind' | 'read' | 'propose' | 'preview' | 'accept' | 'approve' |
  'commit' | 'backup' | 'restore' | 'send' | 'review' | 'abandon'
export type FileAction = 'create' | 'replace' | 'delete'
export type FileContent = string | Uint8Array

export interface WorkspaceRequest {
  action: WorkspaceAction
  projectId: string
  ownerId: string
  actorId: string
  path: string
  taskId?: string
  version?: string
  candidateId?: string
  operation?: FileAction
  operationId?: string
  recipient?: string
}

export interface WorkspaceOptions {
  ownerId: string
  projectId: string
  now?: () => number
  /** If installed, this gate also applies to the owner. Must check live privileges. */
  authorize?: (request: WorkspaceRequest) => boolean
  /** Re-run checks on both acceptance and publication. Never give this hook a writable path. */
  check?: (candidate: Candidate, bytes: Buffer | null) => readonly string[]
  /** Trusted delivery classification. Without a classifier, only the actual file suffix is eligible. */
  classify?: (path: string, bytes: Buffer) => string
  maxBytes?: number
}

export interface Binding {
  id: string
  root: string
  identity: string
}

export interface FileIdentity {
  object: string
  version: string
  bytes: number
  modified: string
}

export interface Snapshot {
  content: Buffer
  version: string
}

/** UTF-16 [start,end) in the original, decoded, unnormalised UTF-8 document. */
export interface TextPatch {
  start: number
  end: number
  before: string
  replacement: string
}

export interface Proposal {
  taskId: string
  authorId: string
  path: string
  /** null is a tombstone and cannot silently fall through to the original file. */
  content: FileContent | null
  expectedVersion?: string | null
  revisionOf?: string
  reason?: string
  type?: string
  sources?: Array<{ path: string, version: string }>
  requestId?: string
}

export interface Candidate {
  id: string
  projectId: string
  taskId: string
  authorId: string
  path: string
  version: string
  bytes: number
  type: string
  operation: FileAction
  bindingId: string
  parentIdentity: string
  baseline: FileIdentity | null
  sources: Array<{ path: string, version: string }>
  revisionOf?: string
  reason?: string
  parents: string[]
  createdAt: number
  issues: Array<{ raisedBy: string, reason: string, at: number }>
  acceptance?: { actorId: string, evidence: string, at: number }
  approval?: { actorId: string, at: number }
  supersededBy?: string
  deliveryId?: string
}

export interface Grant {
  id: string
  bindingId: string
  directory: string
  directoryIdentity: string
  type: string
  operation: 'create' | 'replace'
  /** A caller must name this exact grant. Other workflows cannot inherit it. */
  requireGrantId?: true
  createdAt: number
}

export type BackupStatus = 'local' | 'queued' | 'uploading' | 'verified' | 'retry'

export interface Delivery {
  id: string
  projectId: string
  taskId: string
  candidateId: string
  path: string
  version: string
  bytes: number
  operation: FileAction
  priorVersion: string | null
  revisionOf?: string
  reason?: string
  acceptedBy: string
  evidence: string
  approvedBy: string
  grantId?: string
  committedAt: number
  receipt: { operationId: string, object: string }
  backup: BackupStatus
  backupReceipt?: string
}

export interface CommitOptions {
  backup?: boolean
  requestId?: string
  /** A released replacement may only be compensated after its publisher exits. */
  trackReplacement?: true
  /** Pin approval to this grant even when another grant covers the same path. */
  grantId?: string
}

/** Proof that the original was restored, never a successful candidate delivery. */
export interface OriginalRestoration {
  operationId: string
  requestId: string
  projectId: string
  candidateId: string
  actorId: string
  path: string
  bindingId: string
  version: string
  baseVersion: string
  object: string
  at: number
}

/** This intent is saved before any formal filesystem change. Recovery checks the object identity. */
export interface WriteIntent {
  id: string
  candidateId: string
  requestId?: string
  grantId?: string
  backup: boolean
  before: string
  object?: string
  /** Optional for existing journals. The fallback copy can acquire a different object. */
  staged?: FileIdentity
  publisherPid?: number
  phase: 'preparing' | 'installing'
}

/** A record of an owner's decision. This cannot serve as a delivery or proof of non-delivery. */
export interface AbandonedCreate {
  operationId: string
  candidateId: string
  projectId: string
  taskId: string
  bindingId: string
  parentIdentity: string
  path: string
  version: string
  object: string
  requestId?: string
  grantId?: string
  backup: boolean
  actorId: string
  evidence: string
  at: number
  observedTarget: 'absent'
  outcome: 'unknown'
}

export interface DeliveryBatch {
  id: string
  backup: boolean
  status: 'pending' | 'partial' | 'complete'
  files: Array<{
    candidateId: string
    path: string
    version: string
    baseline: string | null
    deliveryId?: string
    error?: string
  }>
}

export interface InputManifest {
  taskId: string
  actorId: string
  scratch: string
  inputs: Array<{ path: string, version: string }>
  maxFiles?: number
  maxBytes?: number
}

export interface ToolOutput {
  path: string
  version: string
  expectedVersion: string | null
}

export interface Transfer {
  deliveryId: string
  projectId: string
  taskId: string
  path: string
  version: string
  bytes: number
}

export interface BackupPort {
  /** Use deliveryId as the stable remote idempotency key. Encrypt before cloud storage. */
  put(item: Transfer, content: Buffer): Promise<string>
  get(item: Transfer, receipt: string): Promise<Uint8Array>
}

export interface RestoreItem {
  id: string
  source: 'backup' | 'attachment' | 'original'
  path: string
  version: string
  bytes: number
  destination?: string
}

export interface RestoredItem extends RestoreItem {
  status: 'restored' | 'missing' | 'conflict' | 'denied' | 'invalid'
  reason?: string
}

export interface SendIntent {
  id: string
  deliveryId: string
  version: string
  recipient: string
  status: 'approved' | 'unknown' | 'sent'
  receipt?: string
}
