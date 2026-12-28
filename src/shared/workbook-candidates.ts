/** Local metadata only. No file bytes, absolute paths or publication capabilities. */
export interface WorkbookCandidate {
  id: string
  source: string
  version: string
  bytes: number
}

export interface WorkbookPair {
  id: string
  path: string
  baseVersion: string
  baseBytes: number
  createdAt: number
  candidates: [WorkbookCandidate, WorkbookCandidate]
}

/** A separate owner-confirmed copy. Neither imported candidate is published. */
export interface WorkbookCopy {
  path: string
  version: string
  bytes: number
  deliveryId: string
}
