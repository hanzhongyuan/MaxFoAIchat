export const maxBytes = 8 * 1024 * 1024
export const maxRecords = 256

/** The private replica is read-only. It is separate from the local knowledge
 * collection and never grants a model permission to process these records. */
export interface KnowledgeSyncView {
  role: 'off' | 'writer' | 'reader'
  /** Send this exact revision back when confirming a new selection. */
  revision: number
  sharedIds: string[]
  received: { id: string, title: string }[]
  pending: boolean
}
