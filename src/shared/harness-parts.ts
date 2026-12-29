export interface PartFile { file: string, revision: string }
export interface HarnessRow {
  name: string
  kind: 'class' | 'function'
  /** A missing file is the built-in implementation. */
  active?: PartFile
  /** Absent = unchanged. null = restore the built-in implementation on restart. */
  pending?: PartFile | null
  /** A failed startup left this selection inactive. */
  blocked?: true
  tests: string[]
}
export type HarnessAction = 'test' | 'install' | 'restore' | 'undo' | 'startup'
export interface HarnessRecord {
  at: number
  name: string
  action: HarnessAction
  file?: string
  revision?: string
  ok: boolean
  passed: string[]
  failed?: string
  message: string
}
export interface HarnessView {
  rows: HarnessRow[]
  /** Most recent first. */
  history: HarnessRecord[]
  external: boolean
}
export interface HarnessSource { file: string, source: string }
