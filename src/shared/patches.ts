/** UTF-16 offsets in the exact selected text, including the BOM and original line endings. */
export interface TextPatch {
  start: number
  end: number
  before: string
  replacement: string
}

export interface PatchSelection {
  selectionId: string
  path: string
  version: string
  text: string
}

/** Local permission for a reviewed merge in this exact subdirectory. */
export interface PatchGrant {
  id: string
  directory: string
  type: 'md' | 'txt'
  operation: 'replace'
  available: boolean
}

export interface PatchSummary {
  id: string
  path: string
  version: string
  createdAt: number
  status: 'review' | 'accepted' | 'approved' | 'delivered' | 'conflict' | 'stale' | 'pending'
}

/** Only returned to an authorized local project owner on explicit request. */
export interface PatchReview extends PatchSummary {
  baseVersion: string
  baseText: string
  patches: TextPatch[]
  text: string
  variants?: { id: string, version: string, text: string }[]
  evidence?: string
  deliveryId?: string
  /** The grant recorded by the original write intent or receipt. */
  grantId?: string
  message?: string
}
