/** Direct is the historical delivery method. Discovery is opt-in for each run. */
export type DeliveryMode = 'direct' | 'discover'
export interface EvalOptions {
  deliveryMode?: DeliveryMode
}

/** Each call to cases() constructs an isolated copy of each scenario.
 * Data, grading keys and callable functions remain in the host. */
export interface EvalCall {
  name:string
  args:Record<string,unknown>
  output?:unknown
}
export interface EvalTool {
  name:string
  description:string
  inputSchema:Record<string,unknown>
  /** Synthetic scenario state only. No filesystem, subprocess, network or shell capabilities. */
  execute:(args:Record<string,unknown>)=>unknown|Promise<unknown>
}
export interface EvalScore {
  passed:boolean
  reason:string
  details?:Record<string,unknown>
}
export interface EvalCase {
  id:string
  prompt:string
  tools?:EvalTool[]
  /** Read-only grading. Discovery may score the same answer twice with different ledger views. */
  score:(answer:string,trace:readonly EvalCall[])=>EvalScore|Promise<EvalScore>
  close?:()=>void
}
export type CaseLoader=()=>EvalCase[]|Promise<EvalCase[]>
