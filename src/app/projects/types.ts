export interface Member {
  id: string
  name: string
  kind: 'human' | 'agent'
  /** Omitted for the owner's own agents. Foreign agents need an invitation. */
  ownerId?: string
}

export interface NewGroup {
  groupId?: string
  /** Existing group-specific role id from the host's authoritative roster. */
  adminId?: string
  ownerId: string
  name: string
  goal: string
  parentId?: string
  members?: Member[]
  creatorId?: string
  reviewPlans?: boolean
}

export interface PlanStep {
  id?: string
  title: string
  assigneeId?: string
  dependsOn?: string[]
  dueAt?: number
  criteria?: string
  materials?: string[]
  formal?: boolean
  /** Distinguish requests within a single chat message. */
  origin?: { messageId: string; partId: string }
}

export interface PlanInput {
  id?: string
  title?: string
  steps: PlanStep[]
  goalVersion?: number
}

export interface ProjectPlan {
  id: string
  title: string
  authorId: string
  publishedAt: number
  goalVersion: number
  status: 'review' | 'published' | 'retired'
  taskIds: string[]
  steps: PlanStep[]
}

export interface Submission {
  version: string
  evidence: string
  result: string
}

/** Only a trusted host should pass a currently verified collaboration. */
export type PartnerGrant = import('../../cloud/chat/types.ts').Collaboration

export interface PartnerResult {
  grant: PartnerGrant
  agentName: string
  requestId: string
  replyId: string
  title: string
  submission: Submission
}

/** Evidence of the sender and original terms. This is never a local capability. */
export interface PartnerRecord {
  grantId: string
  requestId: string
  replyId: string
  agentId: string
  ownerId: string
  materialVersion: string
  modelId: string
  payerId: string
  duration: PartnerGrant['duration']
  revision: number
  expiresAt: number
  goalVersion: number
  projectGoalVersion: number
  grantDigest: string
}

export interface ProjectTask {
  id: string
  planId: string
  title: string
  assigneeId: string
  dispatcherId: string
  dependsOn: string[]
  materials: string[]
  criteria: string
  formal: boolean
  dueAt?: number
  riskReportedAt?: number
  origin?: PlanStep['origin']
  status: 'waiting' | 'assigned' | 'running' | 'paused' | 'submitted' | 'accepted' | 'cancelled'
  blockers: string[]
  attempt: number
  previousAssignees: string[]
  lastActivity: number
  nudgedAt?: number
  unavailable?: string
  pause?: { by: string; private: boolean; authorizedRelay: boolean }
  submission?: Submission
  accepted?: { version: string; reviewerId: string; evidence: string }
  priorSubmissions: Submission[]
  partner?: PartnerRecord
  partnerHistory?: PartnerRecord[]
  deliveryReceipt?: string
}

export interface RequestPart {
  id: string
  text: string
  /** Only advances the clarification check. It grants no dispatch authority. */
  addressedToManager?: true
  /** Local observation session. This part is never a signed assignment. */
  publicScope?: string
  /** Structured recipient and instruction verified by the host. Never inferred from quoted text. */
  assigneeId?: string
  confirmed?: boolean
  materials?: string[]
}

export interface ProjectMessage {
  id: string
  revision?: number
  authorId: string
  source: 'project' | 'private' | 'forward' | 'tool' | 'echo' | 'observer'
  parts: RequestPart[]
}

export interface RequestRecord {
  messageId: string
  revision: number
  authorId: string
  part: RequestPart
  receivedAt: number
  status: 'open' | 'clarifying' | 'answered' | 'assigned'
  questionAt?: number
  /** Local, confirmed group message id, never an operation id or quoted text. */
  questionMessageId?: string
  supplements?: { messageId: string, text: string }[]
  /** Local only. A check covers all supplements through this exact message.
   * Keep older confirmed ids so replies to any of our questions still correlate. */
  supplementChecks?: SupplementCheck[]
  followUpOptOut?: true
  taskId?: string
}

export interface SupplementCheck {
  through: string
  focus: 'report' | 'object' | 'scope' | 'requirement' | 'none'
  postId?: string
  retryAt?: number
}

export interface ProjectEvent {
  seq: number
  groupId: string
  actorId: string
  at: number
  kind: string
  text: string
  taskId?: string
  ref?: string
}

export interface InvitationSpec {
  id: string
  taskId: string
  candidate: Member
  modelId: string
  temporary?: boolean
}

export interface Invitation extends InvitationSpec {
  goalVersion: number
  projectGoalVersion: number
  status: 'proposed' | 'held' | 'rejected' | 'joined' | 'ended'
  publishedAt?: number
  payerId?: string
  approved?: boolean
  missing: string[]
}

/** Returned by a trusted permission adapter at the point of use. */
export interface Collaboration {
  invite?: boolean
  collaborate?: boolean
  history?: 'all' | string[]
  materials?: string[]
  payment?: { payerId: string; modelId: string }
  expiresAt?: number
}

export interface GoalChange {
  id: string
  baseVersion: number
  goal: string
  affected?: string[]
  authorId: string
  status: 'suggested' | 'pending' | 'conflict' | 'resolved'
  decision?: { ownerId: string; goal: string; version: number }
}

export interface Dispute {
  id: string
  taskId: string
  version: string
  issue: string
  authorId: string
  reviewerId?: string
  review?: string
  needsRevision?: boolean
  status: 'independent' | 'owner' | 'resolved'
  decision?: string
}

export interface ScheduleSpec {
  title: string
  assigneeId: string
  cadence: 'daily' | 'weekly' | 'monthly'
  firstAt: number
  timeZone: string
}

export type ScheduleChange = { requestId: string } & (
  { action: 'create', spec: ScheduleSpec } |
  { action: 'pause' | 'resume' | 'stop', scheduleId: string }
)

export interface PeriodicSchedule {
  spec: ScheduleSpec
  /** Advanced in the same transaction as the project plan and scheduler batch. */
  issued: number
  changes: Pick<ScheduleChange, 'requestId' | 'action'>[]
}

export interface Obligation {
  id: string
  kind: 'periodic' | 'external' | 'grant'
  label: string
  status: 'active' | 'closed' | 'checking' | 'confirmed'
  receipt?: string
  schedule?: PeriodicSchedule
}

export interface CloseItem {
  groupId: string
  id: string
  kind: Obligation['kind'] | 'task' | 'invitation'
  label: string
  revision: string
  action: 'stop' | 'preserve' | 'revoke' | 'reconcile'
}

export interface ProjectGroup {
  groupId: string
  parentId?: string
  projectId: string
  ownerId: string
  adminId: string
  name: string
  goal: string
  goalVersion: number
  status: 'active' | 'paused' | 'closed'
  reviewPlans: boolean
  members: Member[]
  editors: string[]
  plans: ProjectPlan[]
  tasks: ProjectTask[]
  invitations: Invitation[]
  memoryRevisions: string[]
  goals: GoalChange[]
  disputes: Dispute[]
  obligations: Obligation[]
  closedItems?: CloseItem[]
  requests: RequestRecord[]
  events: ProjectEvent[]
  lastReview: number
  needsReview: boolean
}

export interface Candidate extends Member {
  /** Values normalized by the capability directory. No implicit permissions. */
  fit: number
  context: number
  availability: number
  quality: number
  load: number
}

export interface ProjectOptions {
  now?: () => number
  followupMs?: number
  /** The current owner is already handling an explicit request for this task. */
  handlingRequest?: (groupId:string,taskId:string,agentId:string)=>boolean
  canClarify?: (group: Readonly<ProjectGroup>, request: Readonly<RequestRecord>) => boolean
  reviewMs?: number
  invitationMs?: number
  warnBeforeMs?: number
  /** Synchronous local checks only. The callbacks receive the single root scheduling domain. */
  canSchedule?: (projectId: string) => boolean
  bindAdmin?: (group: Readonly<ProjectGroup>) => boolean
  canCreateSubgroup?: (group: Readonly<ProjectGroup>, actorId: string) => boolean
  canWork?: (group: Readonly<ProjectGroup>, task: Readonly<ProjectTask>) => boolean
  canReview?: (group: Readonly<ProjectGroup>, reviewerId: string, task: Readonly<ProjectTask>) => boolean
  authorize?: (group: Readonly<ProjectGroup>, invitation: Readonly<Invitation>, task: Readonly<ProjectTask>) => Collaboration | undefined
  stillSuitable?: (group: Readonly<ProjectGroup>, invitation: Readonly<Invitation>) => boolean
  candidateScore?: (group: Readonly<ProjectGroup>, invitation: Readonly<Invitation>) => number
}
