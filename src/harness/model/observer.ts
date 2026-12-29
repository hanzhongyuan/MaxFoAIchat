import { AsyncLocalStorage } from 'node:async_hooks'
import type { CallRecord, ModelRequest, ProposedCall, Usage } from './types.ts'
import type { Submission } from './submission.ts'

/** A single admitted chat transmission, including continuation and repair turns.
 * Observe the assembled application messages, never the transport or its secrets. */
export type ModelInput = Pick<ModelRequest,
  'actorId'|'purpose'|'requestId'|'workId'|'messages'|'tools'|'outputFormat'>
export interface ModelOutput {
  status: Exclude<CallRecord['status'], 'sent'>
  reply?: string
  proposals?: readonly ProposedCall[]
  finishReason?: string
  usage?: Usage
}
type Observer = (input:ModelInput, call:Readonly<CallRecord>) => {
  submit: (value: Submission) => void
  finish: (output: ModelOutput) => void
} | undefined
const observers = new AsyncLocalStorage<Observer|undefined>()

export function withModelObserver<T>(observer:Observer|undefined, work:()=>T):T {
  return observers.run(observer, work)
}

export function observeModel(request:ModelRequest, call:CallRecord) {
  const observer = observers.getStore()
  if (!observer) return
  try {
    const {actorId, purpose, requestId, workId, outputFormat} = request
    const messages = request.messages.map(({role,content,calls,callId,images}) =>
      ({role,content,calls,callId,images}))
    const tools = request.tools?.map(({ref,name,description,inputSchema}) =>
      ({ref,name,description,inputSchema}))
    const sink = observer({actorId,purpose,requestId,workId,messages,tools,outputFormat}, call)
    if (sink) return {
      submit: sink.submit,
      finish(output:ModelOutput) {
        try { sink.finish(output) } catch { /* local history is best effort */ }
      },
    }
  } catch { /* observers cannot change the model transaction */ }
}
