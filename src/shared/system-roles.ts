import { coreAgents } from './system-agents.ts'

/** System friends are local role profiles, not chat identities or grants. */
export type SystemRoleId = keyof typeof coreAgents
export const systemRoleIds = Object.freeze(Object.keys(coreAgents) as SystemRoleId[])

export interface SystemRoleProfile {
  id: SystemRoleId
  version: number
  instructions: string
  customized: boolean
  updatedAt?: number
}

export interface SystemRoleInvocation {
  id: string
  role: SystemRoleId
  version: number
  kind: 'model'|'local'
  operation: string
  model?: string
  effort?: string
  startedAt: number
  endedAt?: number
  status: 'running'|'succeeded'|'failed'|'cancelled'|'interrupted'
}

export interface SystemRoleHistory {
  profile: SystemRoleProfile
  entries: SystemRoleInvocation[]
  next?: string
}

/** Device-local text is fetched only when a single invocation is opened. */
export interface SystemRoleDetail {
  entry: SystemRoleInvocation
  demand?: string
  response?: string
}

/** Supply only the caller's need and the answer returned to it. Exclude
 * hidden instructions, attachments, raw requests and diagnostic errors. */
export type SystemRoleStart = Pick<SystemRoleInvocation,'operation'|'kind'|'model'|'effort'> & {
  version?: number
  demand?: string
}
export type SystemRoleEnd = (status:Exclude<SystemRoleInvocation['status'],'running'>, response?:string)=>void

/** The host supplies an account-bound instance. UI code only sees read-only receipts. */
export interface SystemRolePort {
  profile(role:SystemRoleId): SystemRoleProfile
  begin(role:SystemRoleId, input:SystemRoleStart): SystemRoleEnd
}
