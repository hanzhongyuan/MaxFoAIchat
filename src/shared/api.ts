/** The renderer consumes only this projection. Never return a token, private key or a credential handle. */
export interface Person {
  accountId: string
  username: string
}
/** A single exact match, returned only to the window that asked for it. */
export type FriendSearchResult =
  | {status:'notFound'}
  | (Person & {status:'self'|'friend'|'incoming'|'outgoing'|'available',requestId?:string})
/** Current human contacts only. Fingerprints are fetched separately on review. */
export interface IdentityNotice extends Person {
  identityVersion: number
  friend: boolean
  groupIds: string[]
  renewal?: true
}
/** Personal preferences stay on the owner's device. They are never part of a shared card. */
export interface AgentProfileDraft {
  instructions?: string
  /** Device-local role for this agent's own assignments in projects I lead. */
  projectInstructions?: string
  profileId?: string
  effort?: 'default'|'low'|'medium'|'high'
  /** Sparse personal toggles. An explicit empty object restores role defaults. */
  capabilities?: Record<string,boolean>
}
export interface Agent {
  id: string
  templateId?: string
  /** Device-local display preference. Absent for the default illustration. */
  avatar?: string
  name: string
  role: string
  ownerId: string
  ownerName: string
  shared: boolean
  /** This viewer's direct chat grant on a shared external card. Absent on older hosts. */
  canChat?: boolean
  manager?: boolean
}
export type Kind = 'direct' | 'ai' | 'agent' | 'group' | 'project' | 'task'
export interface Conversation {
  /** Latest sequence in the current viewer’s authorized timeline. */
  lastSeq?: number
  /** Device draft and read positions belong to one admission to the room. */
  viewKey?: string
  /** This device only. A project and its task rooms use the same owner preference. */
  directInstall?: boolean
  id: string
  kind: Kind
  title: string
  ownerId: string
  memberIds: string[]
  members?: (Person & {asAgentId?:string})[]
  agentIds: string[]
  parentId?: string
  managerId?: string
  managerRoleId?: string
  managerGeneration?: number
  creatorAgentId?: string
  asAgentId?: string
  /** The current account must renew its own membership before using this room. */
  viewerMembershipStale?: true
  /** The directory knows messages exist, but no first page is cached yet. */
  historyPending?: true
  unread: number
  revision?: number
  archived: boolean
  lastText: string
  lastAt: number
  announcement?: string
  draft: string
  scroll?: number
  anchor?: {seq:number,offset:number}
}
/** Transient, device-local transport status. Never part of a message or task on the wire. */
export type ModelReconnect = { attempt?: number; total?: number }

export interface Message {
  reconnecting?: ModelReconnect
  id: string
  /** Compose identifier for reconciling this device's bubbles with their receipts. */
  clientId?: string
  conversationId: string
  senderId: string
  senderName: string
  agentId?: string
  manager?: true
  assigneeId?: string
  role?: string
  text: string
  createdAt: number
  seq: number
  mine: boolean
  forwarded?: boolean
  replyTo?: string
  status?: 'sent' | 'sending' | 'pending' | 'checking' | 'failed' | 'generating' | 'syncing'
  attachment?: { id: string, name: string, size: number }
}
/** Review guidance only. The host checks the entire candidate and its dependencies. */
export interface ImpactView {
  coverage: 'locations' | 'whole'
  reaccept: true
  reason: string
  changes: {
    id: string
    kind: 'added' | 'updated' | 'removed'
    from?: number
    to?: number
    before?: string
    after?: string
  }[]
  locations: {
    label: string
    line: number
    excerpt: string
    sourceId: string
    evidence: 'text' | 'reference' | 'section'
  }[]
  upstream: string[]
}
/** Previously activated local defaults. Trial inputs and failed drafts stay in the host. */
export interface PromptHistory {
  id: string
  activeVersion: number
  versions: { version: number, text: string, restoredFrom?: number, restricted?: true }[]
}
/** A task may keep an older selection after the default changes. Only activated revisions are offered. */
export interface TaskPromptView {
  id: string
  title: string
  /** Zero while a source template is unavailable. Confirm a local choice with this handoff's token. */
  version: number
  handoff?: { sourceVersion: number, confirmation: string }
  activeVersion: number
  versions: { version: number, text: string, restricted?: true }[]
}
export interface ManagerReviewView {
  state: 'pending' | 'reviewing' | 'revising' | 'awaitingReply' | 'blocked' | 'delivered'
  managerId: string
  version: string
  reason?: string
  attempt: number
  retryable?: true
}
export interface TaskPlanView {
  id: string
  title: string
  status: 'review' | 'published' | 'retired'
  /** Goal version at publication. The current version belongs to the project. */
  goalVersion: number
  publishedAt: number
  /** One-based position in the published plan. Parallel steps can finish in any order. */
  position: number
  size: number
  /** Assignment generation, also advanced on interruption and cancellation. */
  attempt: number
  previousTaskId?: string
  successorTaskId?: string
  changes: {
    kind: 'reassign' | 'revision' | 'rework' | 'goal' | 'cancel' | 'plan'
    at?: number
    text: string
    from?: string
    to?: string
  }[]
}
export interface TaskView {
  plan?: TaskPlanView
  managerReview?: ManagerReviewView
  thinking?: true
  reconnecting?: ModelReconnect
  id: string
  title: string
  assigneeId: string
  modelOverride?: {model:string,effort:string,profileId?:string,provider?:ModelSettings['provider']}
  modelSelectionRequired?: boolean
  promptSelectionRequired?: boolean
  blockers?: string[]
  pauseId?: string
  waits?: {kind:'manual'|'material'|'approval',revision:number,satisfied:boolean}[]
  riskReportedAt?: number
  dueAt?: number
  /** Current owner-side choices for a stalled assignment, rechecked at dispatch. */
  reassignment?: {attempt:number,nudgedAt:number,candidates:string[]}
  dependsOn: string[]
  status: 'waiting'|'assigned'|'running'|'paused'|'awaitingReply'|'submitted'|'accepted'|'cancelled'|'delivered'|'failed'
  /** Only a confirmed group post may be used to route a public reply. */
  questionMessageId?: string
  /** A model reported a missing source or capability. Match this pauseId before adding material. */
  canSupplement?: true
  sourceMessageId?: string
  pendingCreate?: {operationId:string,path:string}
  impact?: ImpactView
  /** Current ruling only. The dispatch title stays intact for matching and history. */
  revisionDecision?: string
  revisionDiff?: {beforeVersion:string, afterVersion:string, changed:string[], unchanged:number}
  text?: string
  version?: string
  reason?: string
  path?: string
  updatedAt?: number
  history?: { version: string, path: string }[]
}
export type ScheduleView = import('../app/projects/types.ts').ScheduleSpec & {
  id: string
  status: 'active' | 'paused' | 'stopped'
  nextAt?: number
  issued: number
  reason?: string
}
export interface TakeoverPreview {
  expectedFence: number
  headHash: string | null
  syncedAt?: number
  pending: number
  conflict?: { token: string, localTasks: TakeoverPreview['tasks'], canAdopt: boolean, reason?: string }
  tasks: (Pick<TaskView, 'id' | 'title' | 'status'> & { conversationId: string, group: string })[]
  schedules: (Pick<ScheduleView, 'id' | 'title' | 'assigneeId' | 'cadence' | 'timeZone' | 'issued'> & {
    conversationId: string, group: string, nextAt: number, status: 'active' | 'paused'
  })[]
}
export interface SavedProgress {
  savedAt: number
  tasks: Array<TakeoverPreview['tasks'][number] & { text?: string, version?: string }>
}
/** Explicit owner review only. Neither outbound content nor evidence is part of AppState. */
export interface ProjectReceiptView {
  conversationId: string
  decisionId: string
  operationId: string
  attemptId: string
  recipientId: string
  endpointId: string
  inputVersion: string
  contentHash: string
  releaseRevision: string
  releasedAt: number
}
export type ProjectReceiptConfirmation = ProjectReceiptView & {
  evidence: string
  confirmed: true
} & ({ result: 'completed' } | { result: 'rejected', keyClosed: true })
export interface ProjectView {
  managerReview?:true
  conversationId: string
  /** Local, transient progress for a public manager answer. */
  managerReply?: { requestId?: string, reconnecting?: ModelReconnect }
  /** Only historical local tasks are available. The goal and decisions are unknown. */
  progressPending?: true
  goal: string
  goalVersion?: number
  reviewPlans?: boolean
  pendingPlans?: {
    id: string, goalVersion: number, publishedAt: number, kind: 'message'|'schedule'|'plan'
    steps: {taskId: string, detail?: string}[]
  }[]
  editors?: string[]
  goals?: import('../app/projects/types.ts').GoalChange[]
  disputes?: (import('../app/projects/types.ts').Dispute & {openedAt?:number})[]
  status: string
  tasks: TaskView[]
  schedules?: ScheduleView[]
  components?: {implementation:'scan'|'priority',generation:number,memory:'hybrid'|'recent'}
  deliveryGrant?: {id:string,directory:string,type:'md'|'txt',operation:'create',available:boolean}
  invitations?: {id:string,status:'publishing'|'pending'|'held'|'rejected'|'joined'|'ended',reason?:string,publishedAt?:number,dueAt?:number,inviteWaitMinutes?:number}[]
  control?: {canRun:boolean,canCaptureWorkspace?:boolean,label?:string,paused:boolean,pending?:boolean,pendingReceipts?:number,transfer?:boolean,backupDeviceId?:string,holderId?:string,reviewRecovery?:boolean,hasSavedProgress?:boolean}
  events: { text: string, at: number }[]
}
/** Original roles used for onboarding and bulk assignment. */
export const modelRoles = ['chat', 'planning', 'memory', 'knowledge', 'compression', 'review'] as const
export const optionalModelRoles = ['manager', 'experience', 'tools'] as const
export const allModelRoles = [...modelRoles, ...optionalModelRoles] as const
export type ModelRole = typeof allModelRoles[number]
export interface ModelSettings {
  provider: 'demo'|'local'|'api'|'codex'
  model: string
  endpoint: string
  effort: 'default'|'low'|'medium'|'high'
  roles: ModelRole[]
  overrides?: Record<string, {model:string,effort:ModelSettings['effort']}>
  /** Only active connections. The host owns these references, never API keys. */
  routes?: Partial<Record<ModelRole,import('./model-catalog.ts').ModelRoute>>
}
export interface Settings {
  workspace: string
  model: ModelSettings
  /** Stored for this account on this device. Absent keys inherit the built-in defaults. */
  customization?: Partial<import('./customization.ts').Customization>
  notifications: boolean
  retryCount: number
  skillDepth: number
  /** Account-local K in S / (S + 2F + K). Older clients may omit it. */
  recommendationOffset?: number
  retentionDays: number
}
export interface MemoryView {
  id: string
  scopeId: string
  text: string
  version: number
  confirmed: boolean
  warning?: string
  /** Distinguish same-number revisions created independently while disconnected. */
  revisionKey?: string
}
export interface MemoryOutboxView {
  id: string
  recordId: string
  version: number
  action: 'save' | 'delete' | 'reject'
  status: 'pending' | 'conflict'
  /** Only conflicts expose a separate local draft. Never include erased original text. */
  text?: string
  reason?: string
}
/** Per-window receipts only. Message bodies and proposals stay in their original views. */
export interface ExtractionView {
  requestId: string
  scopeId: string
  conversationId: string
  messageId: string
  status: 'running' | 'done' | 'failed' | 'unknown'
  candidates?: string[]
  error?: string
}
/** The catalogue contains summaries only. Load instructions and examples with skill.get. */
export interface SkillView {
  id: string
  agentId: string
  scopeId: string
  name: string
  description: string
  version: string
  revision: number
  activeRevision?: number
  status: string
  source: 'learned' | 'custom' | 'copy'
  archived: boolean
}
export interface SkillDetail extends SkillView {
  /** Original reference only, never part of the prompt or execution permissions. */
  origin?: import('./featured.ts').SkillOrigin
  instructions: string
  sample?: string
  expected?: string
  tools: string[]
  history: {
    revision: number
    name: string
    status: string
    retainedBy: string[]
    canRollback: boolean
    canPrune: boolean
  }[]
  canEdit: boolean
  canCopy: boolean
  canTrial: boolean
  canArchive: boolean
  trialHint?: string
  checks: {label:string,passed:boolean|null}[]
  copiedFrom?: {skillId:string,revision:number}
}
export interface DirectoryOutboxView {
  id: string
  action: string
  title: string
  status: 'pending' | 'syncing' | 'blocked'
  conversationId?: string
  issue?: string
  canCancel: boolean
}
export interface AppState {
  /** A private embedded desktop profile. No account selection or sign-in UI. */
  standalone?:true
  /** Updated by the existing local projection. No history content is included. */
  systemRoleRevisions?:Partial<Record<import('./system-roles.ts').SystemRoleId,number>>
  /** This host can apply a single confirmed directory change without a full sync. */
  interactiveDirectory?:true
  /** When present, syncOnConnect can stage supported directory changes locally. */
  directoryOutbox?: DirectoryOutboxView[]
  autoSyncMessages?:true
  realtimeDisconnected?:true
  /** Local desktop transport only. Read by send.wait, never uploaded as chat history. */
  sendingIds?: string[]
  /** Revision is scoped to the current session. The host never accepts a caller-supplied account id. */
  session?: Person & {deviceId:string,locked:boolean,admin?:boolean,email?:string}
  /** The server advertises mail only when a delivery service has been configured. */
  emailEnabled?: boolean
  /** A configured model is required on this device before the cloud desktop starts. */
  modelSetupRequired?: boolean
  initializing?: boolean
  online: boolean
  canAskOffline?: boolean
  mode: 'embedded'|'remote'
  friends: Person[]
  identityNotices?: IdentityNotice[]
  links: {id:string,fromAgentId:string,toAgentId:string,status:string}[]
  collaborations: import('../cloud/chat/types.ts').Collaboration[]
  /** Includes approvals bound to an earlier model configuration so they can be revoked. */
  relayApproved?: string[]
  /** Grants approved on this device for its current model configuration. */
  relayEnabled?: string[]
  requests: {id:string,from:Person,to:Person,status:string}[]
  agents: Agent[]
  mcpRequests?: import('./mcp-market.ts').McpRequest[]
  mcpWeatherAccess?: boolean
  mcpResearchAccess?: boolean
  templates?: {id:string,name:string,role:string,description:string,instructions?:string}[]
  templateRevision?: string
  agentTemplateUpdates?: string[]
  agentTemplates?: Record<string,{id:string,name:string,role:string,description:string,instructions:string}>
  agentProfiles?: Record<string,AgentProfileDraft & {revision:string}>
  conversations: Conversation[]
  activeId?: string
  messages: Message[]
  projects: ProjectView[]
  todos: {id:string,title:string,conversationId:string,taskId?:string}[]
  outbox: {id:string,conversationId:string,text:string,createdAt:number,status:'pending'|'checking',assigneeId?:string,
    autoSync?:true,syncIssue?:string,audienceChanged?:boolean,forwarded?:boolean,attachment?:{name:string,size:number},replyTo?:string,editBlocked?:string}[]
  devices: {id:string,name:string,current:boolean,revoked:boolean,trusted?:boolean,canVerify?:boolean}[]
  settings?: Settings
  modelCatalog?: import('./model-catalog.ts').ModelCatalog
  memories: MemoryView[]
  memoryOutbox?: MemoryOutboxView[]
  extractions?: ExtractionView[]
  knowledge: {id:string,title:string,status:string,chapters:number}[]
  knowledgeSync?: import('./knowledge-sync.ts').KnowledgeSyncView
  skills: SkillView[]
  /** Host-supplied upper bound for a manual skill trial, never a renderer override. */
  skillTrialBudgetMs?: number
  prompts: {id:string,title:string,text:string,version:number,restricted?:true}[]
  tools: {name:string,description:string}[]
  records: {at:number,action:string,status:string,project?:string,task?:string,actor?:string,scopeId?:string,membershipId?:string}[]
  notice?: string
}
export type Input = Record<string,unknown>
export interface HostResponse { data: AppState, result?: unknown }
export type Command = (action:string,input?:Input)=>Promise<unknown>
/*
POST /api, JSON {action,input}, receive HostResponse or {error:string}.
state, register/login {username,password}, logout, changePassword {oldPassword,newPassword},
email.request {purpose:'register'|'login'|'reset'|'bind',email,username?} -> {retryAfterSeconds,expiresInSeconds}.
When enabled, register also takes {email,code}. email.login {email,code},
email.reset {email,code,newPassword}, email.bind {email,code,password} for the signed-in owner.
unlock {recoveryKey}, device.revoke {deviceId}, recovery.create -> result {code}, history.export -> result {recoveryKey}.
friend.search {username} -> FriendSearchResult. Only incoming includes the requestId for a response.
friend.request {accountId} or {username} -> FriendSearchResult (outgoing, incoming or friend).
friend.respond {requestId,accept}, agent.create {name,role,shared?},
agent.capabilities {agentId?} -> CapabilityGroup[]; omit agentId when creating an agent.
agent.capabilities.save {agentId,revision,capabilities} edits a current group manager.
create {kind,title?,parentId?,memberIds?:string[],agentIds?:string[],goal?,requestId},
delegated task creation also requires {creatorAgentId,creatorConfirmed:true,parentRevision,memoryHistory:true}.
Include the agent in agentIds. creatorAgentId in a response records origin only.
open {conversationId}, draft {conversationId,text,scroll?}, read {conversationId,seq}, archive {conversationId,archived},
Desktop navigation uses localOnly:true and a membership-bound viewKey. history.page also
requires revision, beforeSeq and an optional limit. For draft, read and history.page the desktop
can request resultOnly:true. In that case ignore data and use only result.
send {conversationId,requestId,text,replyTo?,agentId?,queueOnly?,syncOnConnect?,attachment?:{name,base64}}: agentId is direct assignment in project/task.
An explicit queueOnly:true keeps the message in the outbox even if the connection has returned.
syncOnConnect:true on a new desktop message saves the intent to deliver in conversation order
after reconnect. Membership and scope are rechecked. Explicit manual drafts retain that policy.
Desktop compose uses send with background:true, viewKey and revision. It returns after local
acceptance. A repeated requestId cannot release a previous draft. send.wait {ids} waits for
a local delivery change without requesting a cloud refresh. privateOnly:true requests an independent
offline personal answer. Only the completed exchange is synced as history.
outbox.edit {id,text,confirmAssigneeId?} -> result {id} replaces the unsent version locally. A local assignment
requires a fresh confirmation of the same assignee. The replacement keeps the previous delivery policy and position.
outbox.send / outbox.delete {id}, attachment.download {conversationId,id} -> result {name,base64}.
project.plan {conversationId,requestId,steps:[{id?,title,assigneeId,dependsOn?:string[]}]},
project.suggestPlan {conversationId,requestId,revision,goal,goalVersion,catalogRevision,confirmed:true}
  -> {steps:{title:string,requiredRole:string,assigneeId?:string,dependsOn:number[]}[],notes:string[]}. Preview only.
project.reviewDuplicates {conversationId,requestId,confirmed:true} -> {status:'none'|'checking'|'reported'|'requested'}.
Only the current group owner can request the background check. Reports are private work records.
project.pause/resume/retry/accept/deliver {conversationId,taskId,requestId,filename?,backup?},
project.revise {conversationId,taskId,requestId,text}, project.close {conversationId,requestId}.
projectReceipt.list {conversationId} -> ProjectReceiptView[] for the project and its authorized task groups.
projectReceipt.confirm ProjectReceiptConfirmation -> {decisionId,result}. Only the evidence digest goes to the cloud.
model.configure {model:ModelSettings,apiKey?:string} only for this account on this device.
model.codexStatus {} checks installation and sign-in without sending a model request.
codex.models {} -> {models:string[]} reads optional visible model IDs from the standalone user's local CLI cache.
model.save {revision,profile:{id?,name,provider,endpoint,model,effort},apiKey?}
model.test {profileId,revision} starts a single isolated check. Results appear in modelCatalog.tests.
model.delete {revision,id} removes an unused device-local model.
model.assign {revision,assignments} selects an existing profile and optional effort per role.
settings.save {settings:Settings}, memory.save {id?,text,scopeId,version?,revisionKey?} (personal scopeId=accountId, confirm first),
memory.extract {scopeId,conversationId,messageId} returns MemoryView[]. With {background:true,requestId}
it returns {requestId} and the active conversation's subsequent state carries the extraction receipt.
memory.confirm / memory.delete {id,version,revisionKey?}. Pass the displayed revisionKey when present.
memory.discard {id} removes a conflicting private draft from memoryOutbox on this device only.
knowledge.add {title,text}, knowledge.remove {id},
knowledge.search {query} -> result [{text,title,level,confidence}].
prompt.history {id} -> PromptHistory. prompt.save {id,version,text,trial?:boolean} or
{id,version,restoreVersion,trial?:boolean} creates a new revision. Framework always requires trial:true.
task.prompt.list {conversationId,taskId} -> TaskPromptView[].
task.prompt.switch {conversationId,taskId,id,version,expectedVersion,expectedActiveVersion?,expectedAssigneeId?,confirmation?,
confirmed:true,requestId} -> TaskPromptView[] for the next run. Replays return current selections.
skill.search {query} -> SkillView[], skill.get {id,revision?} -> SkillDetail.
skill.save {agentId,scopeId,name,description,instructions,sample,expected,requestId} (replace agentId,scopeId with id,revision to revise),
skill.copy/trial/rollback/prune {id,revision,requestId}, skill.archive {id,revision,archived,requestId} return latest SkillDetail.
records.list and records.export accept query?, project?, task?, actor?, action?, status?, from?, to?.
Both dates are inclusive Unix milliseconds. Export returns the same filtered summaries in five CSV columns.
Request IDs are stable UUIDs for retries.
*/
