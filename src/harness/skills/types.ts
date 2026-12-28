import type { AccessOptions, Actor } from './common.ts'
import type { ExperienceManager, ExperienceRef, LessonHit, ExperienceFact } from './experience.ts'

export interface SkillRef { skillId: string; revision: number }
export interface SkillSummary extends SkillRef {
  identity: string
  creatorAgentId: string
  name: string
  summary: string
}
export interface SkillStep {
  id: string
  instructions: string
  /** An instruction, a fixed dependency call, a tool or a script. */
  childId?: string
  tool?: string
  script?: string
  /** Result and conditional dependencies. Omission means unknown. */
  reads?: string[]
  when?: string[]
  /** Execute only if this earlier result matches the expected JSON value. */
  guard?: { stepId: string; equals: unknown }
}

export interface SkillDocument {
  name: string
  summary: string
  instructions: string
  steps?: SkillStep[]
  tools?: string[]
  dependencies?: SkillRef[]
  scripts?: Record<string, string>
  resourceRefs?: string[]
  sourceRefs?: string[]
}

export interface LoadedSkill extends SkillSummary {
  instructions: string
  steps: SkillStep[]
  dependencies: SkillRef[]
  tools: string[]
  scriptNames: string[]
  resourceRefs: string[]
}
export type SkillStatus = 'draft' | 'ready' | 'broken' | 'removed'

export interface CasePolicy { minimum: number; version: string }
export interface DraftReview {
  reusable: string
  value: string
  verification: string
}
export interface DraftBasis {
  lesson: ExperienceRef
  policy: CasePolicy
  review: DraftReview
}
export interface SkillOptions extends AccessOptions {
  experience?: Pick<ExperienceManager, 'get' | 'readCases'>
  casePolicy?: CasePolicy | ((actor: Actor) => CasePolicy)
  maxSkillDepth?: number
  /** Host-verified script runner, dependency versions and isolation profile. */
  environment?: (actor: Actor) => string | undefined
  /** Supplied by a trusted transport, never inferred from a display name. */
  verifyOrigin?: (packet: SkillPacket, senderId: string) => boolean
}
export interface GenerateRequest {
  lesson: LessonHit
  examples: ExperienceFact[]
  review: DraftReview
  candidates: SkillSummary[]
}
export type DraftDecision = { reuse: SkillRef } | { document: SkillDocument; revise?: SkillRef }
export interface SkillPacket extends SkillRef {
  identity: string
  creatorAgentId: string
  document: SkillDocument
  children: SkillPacket[]
}
export interface Reception {
  forwardedBy: string
  incomingSkillId: string
  incomingRevision: number
  local: SkillRef
  fingerprint: string
}

export interface TrialSample {
  id: string
  input: unknown
  expected: unknown
  scenario?: 'normal' | 'error' | 'denied'
}
export interface TrialPlan {
  id?: string
  samples: TrialSample[]
  repeats?: number
  model?: string
  environment?: string
  tools?: string[]
}
export interface TrialResult { passed: boolean; evidence: string }
/** No complete output to compare. Keep the sample ungraded and close this attempt. */
export interface TrialInterruption {
  incomplete: 'timeout' | 'interrupted' | 'incomplete' | 'unavailable'
  evidence: string
}
export interface TrialCheck {
  sample: TrialSample
  index: number
  skill: LoadedSkill
  model?: string
  environment?: string
  tools: string[]
  simulation: true
  affectedStepIds: string[]
  /** Loads only a fixed, authorized dependency inside this particular batch. */
  load: (ref: SkillRef) => LoadedSkill
  /** Script content only, no executable tool or operating system privileges. */
  script: (ref: SkillRef, name: string) => string
}
type Evaluation = TrialResult | TrialInterruption
export type TrialEvaluator = (check: TrialCheck) => Evaluation | Promise<Evaluation>

export interface SkillCall {
  actor: Actor
  runId: string
  stepId: string
  path: SkillSummary[]
  step: SkillStep
  skill: SkillSummary
  input: unknown
  results: Record<string, unknown>
  /** Only provided to the tool adapter for a declared script. */
  script?: string
}

export type SkillResult = {status: 'complete'; value: unknown} | {status: 'waiting'; reason: string}
export interface SkillHandlers {
  instruction: (call: SkillCall, invoke: (ref: SkillRef, input: unknown, callId: string) => Promise<SkillResult>) =>
    SkillResult | Promise<SkillResult>
  /** The host's effect-aware tool adapter remains responsible for actual release. */
  tool?: (call: SkillCall) => SkillResult | Promise<SkillResult>
}
export interface StepImpact {
  steps: string[]
  /** The checkpoint immediately after this step is reusable if verified. */
  resumeAfter?: string
}
