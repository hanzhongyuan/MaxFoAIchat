import { AsyncLocalStorage } from 'node:async_hooks'
import type { ModelSubmission } from './types.ts'

/** The body only. A local adapter can replace the chat envelope with its
 * final stdin prompt. Parallel transmissions have independent collectors. */
export type Submission = ModelSubmission
type Sink = (value: Submission) => void
const sinks = new AsyncLocalStorage<Sink | undefined>()

export function withSubmission<T>(sink: Sink | undefined, send: () => T): T {
  return sinks.run(sink, send)
}

export function submitted(kind: Submission['kind'], text: string) {
  try { sinks.getStore()?.({ kind, text }) } catch { /* history is best effort */ }
}
