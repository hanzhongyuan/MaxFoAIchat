/** Only account and routing metadata crosses this boundary in clear text. */
export interface ChatContact {
  accountId: string
  username: string
}

export interface ChatRequest {
  id: string
  from: ChatContact
  to: ChatContact
  createdAt: number
  status: 'pending' | 'accepted' | 'declined'
}

export interface ChatAgent {
  id: string
  name: string
  role: string
  /** Built-in presentation/template hint only. Never an authorization. */
  templateId?: string
  ownerId: string
  ownerName: string
  shared: boolean
  manager?: true
  createdAt: number
}

export type ChatKind = 'direct' | 'ai' | 'agent' | 'group' | 'project' | 'task'

export interface ChatConversation {
  id: string
  kind: ChatKind
  title: string
  ownerId: string
  memberIds: string[]
  agentIds: string[]
  parentId?: string
  /** The current, non-reusable sender card. The role survives replacement. */
  managerId?: string
  managerRoleId?: string
  managerGeneration?: number
  /** Creation history only. Never grants current membership or authority. */
  creatorAgentId?: string
  /** Incremented on any audience change. */
  revision: number
  createdAt: number
  updatedAt: number
  lastSeq: number
}

export interface ConversationView extends ChatConversation {
  /** Earlier built-in senders from periods still visible to this member. Display only. */
  previousManagerIds?: string[]
  /** A delegated agent does not make its owner a participating human. */
  members: (ChatContact & { asAgentId?: string })[]
  /** chat.state only. Listed human identities need renewal in this specific room. */
  staleMemberIds?: string[]
  /** Changes when a member leaves and later rejoins. Clear local cursors on change. */
  membershipId: string
  readSeq: number
  unread: number
  archived: boolean
  unreadSubgroups: number
  announcementId?: string
  /** External agents only receive their own task messages, never their owner's contacts. */
  asAgentId?: string
}

export interface ChatMessage {
  id: string
  conversationId: string
  senderId: string
  /** Server receipt metadata for the account-only archive. Absent on legacy rows. */
  senderDeviceId?: string
  senderName: string
  clientId: string
  ciphertext: string
  agentId?: string
  replyTo?: string
  attachmentIds?: string[]
  seq: number
  revision: number
  createdAt: number
  /** Forwarded and archived messages are never interactive commands. */
  mode: 'message' | 'forward' | 'history'
}

export interface ChatPage {
  messages: ChatMessage[]
  next: number
  hasMore: boolean
  membershipId: string
  revision: number
}

export interface AgentLink {
  id: string
  fromAgentId: string
  toAgentId: string
  status: 'pending' | 'accepted' | 'declined' | 'revoked'
  createdAt: number
}

export interface Collaboration {
  id: string
  /** One proposed task with just the requester, the agent and a new manager.
   * Parent membership and the authorization snapshot remain server-side. */
  taskCreation?: { title: string }
  conversationId: string
  agentId: string
  requesterId: string
  ownerId: string
  payerId: string
  taskId: string
  materialVersion: string
  modelId: string
  revision: number
  createdAt: number
  expiresAt: number
  duration: 'once' | 'longTerm'
  /** Only the owner's permission to cooperate may carry over to a later task. */
  standingId?: string
  approvals: {
    invite: boolean
    cooperate: boolean
    memoryHistory: boolean
    materials: boolean
    payment: boolean
  }
  status: 'pending' | 'active' | 'revoked' | 'finished'
}

/** A project close is scoped to the owner's task rooms. Only the public
 * description and a digest of each approval sheet travel in the checklist. */
export interface ProjectGrants {
  projectId: string
  ownerId: string
  fence: number
  controlRevision: number
  closed: boolean
  groupIds: string[]
  released: { groupId: string, decisionId: string, revision: string }[]
  grants: {
    id: string
    conversationId: string
    groupName: string
    agentName: string
    taskId: string
    duration: Collaboration['duration']
    status: 'pending' | 'active'
    revision: string
  }[]
}

export interface ChatState {
  /** Older deployments may omit the public agent template directory revision. */
  templateRevision?: string
  friends: ChatContact[]
  requests: ChatRequest[]
  agents: (ChatAgent & { canChat?: boolean })[]
  conversations: ConversationView[]
  links: AgentLink[]
  collaborations: Collaboration[]
  /** Opt-ins on the authenticated payer device only. */
  relayDevices?: { grantId: string; modelRevision: string; ready?: boolean }[]
  identityChanges: {
    accountId: string
    identityVersion: number
    at: number
    oldFingerprint?: string
    fingerprint?: string
  }[]
}
