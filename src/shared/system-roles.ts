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

export type SystemRoleStart = Pick<SystemRoleInvocation,'operation'|'kind'|'model'|'effort'> & {version?:number}
export type SystemRoleEnd = (status:Exclude<SystemRoleInvocation['status'],'running'>)=>void

/** The host supplies an account-bound instance. UI code only sees read-only receipts. */
export interface SystemRolePort {
  profile(role:SystemRoleId): SystemRoleProfile
  begin(role:SystemRoleId, input:SystemRoleStart): SystemRoleEnd
}
