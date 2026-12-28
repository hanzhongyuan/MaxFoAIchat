import { ProjectService } from '../app/projects/index.ts'
import type { PlainMessage } from '../app/sync/index.ts'
import type { ChatAgent, ChatState, Collaboration, ConversationView } from '../cloud/chat/types.ts'
import type { Input, ProjectView } from '../shared/api.ts'
import { numericOptions, validOption } from '../shared/customization.ts'
import { digest, id, logEvent } from './config.ts'
import type { HostControl } from './control.ts'
import type { OwnerStatus } from './control-snapshots.ts'
import { UserError } from './http.ts'
import type { Rooms } from './rooms.ts'

export interface InvitationView {
  id: string
  status: 'publishing' | 'pending' | 'held' | 'rejected' | 'joined' | 'ended'
  reason?: string
  publishedAt?: number
  dueAt?: number
  inviteWaitMinutes?: number
}
interface Recommendation extends InvitationView {
  binding: string
  parentSeq: number
  messageHash: string
  messageId?: string
  seq?: number
}
interface Options {
  project: (id: string) => ProjectView | undefined
  basis: (id: string) => string
  control: Pick<HostControl, 'authorize' | 'status'>
  live: () => boolean
  inviteWaitMinutes?: () => number
  now?: () => number
}
interface Pair { room: ConversationView; parent: ConversationView }
interface Candidate { row: Recommendation; grant: Collaboration; card: ChatAgent }
// The server enforces ten minutes. A new recommendation can require a longer
// local wait. Older requests and persisted records always mean ten minutes.
const minimumWaitMinutes = numericOptions.inviteWaitMinutes.min
const clientId = (key: string) => 'invite.' + key
const labels = { invite: '邀请', cooperate: '任务协作', memoryHistory: '全部群记忆及历次修订披露',
  materials: '任务资料', payment: '付款' }
function missing(grant: Collaboration) {
  return (Object.keys(labels) as (keyof typeof labels)[])
    .filter(key => grant.approvals[key] !== true).map(key => labels[key])
}
function projectReady(project?: ProjectView): project is ProjectView {
  return project?.status === 'active' && !!project.goal.trim() && !!project.goalVersion &&
    !project.goals?.some(g => g.status === 'pending' || g.status === 'conflict')
}
function publicView({ id, status, reason, publishedAt, dueAt, inviteWaitMinutes }: Recommendation): InvitationView {
  return { id, status, reason, publishedAt, dueAt, inviteWaitMinutes: inviteWaitMinutes ?? minimumWaitMinutes }
}

/** A recommendation is local scheduling consent for one existing grant. Only
 * chat.authorize can supply permissions. This class never dispatches work. */
export class HostInvitations {
  readonly #rooms: Rooms
  readonly #options: Options
  readonly #projects: ProjectService
  readonly #now: () => number
  readonly #busy = new Set<string>()
  readonly #committing = new Set<string>()

  constructor(rooms: Rooms, options: Options) {
    this.#rooms = rooms
    this.#options = options
    this.#now = options.now ?? Date.now
    this.#projects = new ProjectService(rooms.client.store, { now: this.#now })
  }

  #pair(state: ChatState, key: string): Pair {
    const { accountId, client } = this.#rooms
    const room = state.conversations.find(r => r.id === key)
    const parent = state.conversations.find(r => r.id === room?.parentId)
    if (!room || !parent || room.kind !== 'task' || parent.kind !== 'project' || !room.managerId ||
        !client.session.trusted || client.session.accountId !== accountId ||
        [room, parent].some(r => r.ownerId !== accountId || r.asAgentId || !r.memberIds.includes(accountId))) {
      throw new UserError('仅任务小群群主可以安排缺人推荐')
    }
    return { room, parent }
  }

  #table(key: string) {
    const { room } = this.#pair(this.#rooms.state, key)
    return 'invitations.' + digest(JSON.stringify([room.id, room.membershipId]))
  }
  #read(key: string, grantId: string) {
    return this.#rooms.client.getSecret<Recommendation>(this.#table(key), digest(grantId))
  }
  #save(key: string, row: Recommendation) {
    this.#rooms.client.setSecret(this.#table(key), digest(row.id), row)
    return row
  }
  #rows(key: string) {
    const table = this.#table(key)
    return this.#rooms.client.secretKeys(table).map(ref => this.#rooms.client.getSecret<Recommendation>(table, ref)!)
  }
  view(key: string): InvitationView[] {
    // A partial directory must not make unrelated conversations unavailable.
    try { this.#pair(this.#rooms.state, key) }
    catch (error) { if (error instanceof UserError) return []; throw error }
    return this.#rows(key).map(publicView)
  }
  #ready(key: string) {
    return this.#options.live() && this.#options.control.status(key).canRun
  }

  // A new external task number can be reserved by an application before
  // dispatch. It must never overwrite an assignment, an old result or a pause.
  #inspect(state: ChatState, { room, parent }: Pair, grant: Collaboration) {
    const card = state.agents.find(a => a.id === grant.agentId)
    const group = this.#options.project(room.id), root = this.#options.project(parent.id)
    const work = this.#projects.getGroup(room.id)
    const task = work.tasks.find(t => t.id === grant.taskId)
    if (grant.conversationId !== room.id || grant.requesterId !== room.ownerId || grant.status !== 'pending' ||
        grant.revision !== room.revision || grant.expiresAt <= this.#now() ||
        !grant.payerId || !grant.modelId.trim() || !grant.materialVersion.trim() ||
        !card?.shared || card.manager || grant.ownerId !== card.ownerId || room.memberIds.includes(card.ownerId) ||
        !state.friends.some(f => f.accountId === card.ownerId) ||
        state.collaborations.some(g => g.conversationId === room.id && g.taskId === grant.taskId && g.status === 'active')) {
      throw new UserError('请重新核对协作申请、群成员和人选')
    }
    if (room.staleMemberIds?.length || parent.staleMemberIds?.length ||
        !projectReady(group) || !projectReady(root) || work.parentId !== parent.id ||
        group.disputes?.some(d => d.taskId === grant.taskId && d.status !== 'resolved') ||
        (!task && work.reviewPlans) || (task && (task.assigneeId || task.status !== 'waiting' || task.pause ||
          task.blockers.some(b => !['等待人选', '等待工作授权'].includes(b)) ||
          (task.materials.length && (task.materials.length !== 1 || task.materials[0] !== grant.materialVersion))))) {
      throw new UserError('请核对项目目标、待派工作及资料范围')
    }
    const binding = digest(JSON.stringify([
      room.id, room.membershipId, room.managerId, room.revision, room.announcementId,
      parent.id, parent.membershipId, parent.revision, parent.announcementId,
      group.goal, group.goalVersion, root.goal, root.goalVersion, this.#options.basis(room.id),
      task && [task.planId, task.title, task.attempt, task.materials],
      card.id, card.name, card.role, card.ownerId, grant.id, grant.taskId, grant.modelId, grant.payerId,
      grant.materialVersion, grant.createdAt, grant.expiresAt, grant.duration, grant.standingId,
    ]))
    return { card, binding }
  }

  #published(key: string, grantId: string, message: PlainMessage) {
    const row = this.#read(key, grantId)!
    if (row.status !== 'publishing' || message.status !== 'sent') return row
    const room = this.#rooms.room(key)
    if (message.conversationId !== key || message.clientId !== clientId(grantId) ||
        message.agentId !== room.managerId || message.senderId !== room.ownerId || message.mode !== 'message' ||
        message.replyTo || message.data || message.attachmentIds?.length || digest(message.text) !== row.messageHash ||
        !message.id || message.seq < 1 || !Number.isSafeInteger(message.createdAt)) {
      throw new UserError('推荐消息与原申请不符，请人工核对')
    }
    const delay = (row.inviteWaitMinutes ?? minimumWaitMinutes) * 60_000
    return this.#save(key, { ...row, status: 'pending', reason: '等待群内意见',
      messageId: message.id, seq: message.seq, publishedAt: message.createdAt, dueAt: message.createdAt + delay })
  }

  async command(action: string, input: Input): Promise<InvitationView> {
    const key = id(input.conversationId), grantId = id(input.id)
    const existing = this.#read(key, grantId)
    if (action === 'invitation.hold' || action === 'invitation.reject') {
      if (this.#committing.has(grantId)) throw new UserError('入群已提交，请核实回执后撤销协作')
      if (!existing || !['publishing', 'pending', 'held', 'rejected'].includes(existing.status)) {
        throw new UserError('当前没有可停止的自动邀请')
      }
      if (existing.status === 'rejected') return publicView(existing)
      const reject = action === 'invitation.reject'
      return publicView(this.#save(key, { ...existing, status: reject ? 'rejected' : 'held',
        reason: reject ? '已取消自动邀请' : '已暂缓，等待人工核实' }))
    }
    const minutes = input.inviteWaitMinutes === undefined ? minimumWaitMinutes : input.inviteWaitMinutes
    if (action !== 'invitation.recommend' || input.confirmed !== true || input.autoInvite !== true ||
        typeof minutes !== 'number' || !validOption('inviteWaitMinutes', minutes) ||
        Object.keys(input).some(k => !['id', 'conversationId', 'confirmed', 'autoInvite', 'requestId', 'inviteWaitMinutes'].includes(k))) {
      throw new UserError('请单独确认向本群发布推荐、等待时间和自动邀请')
    }
    if (existing) return publicView(existing)
    const verifyWait = () => {
      if (minutes !== (this.#options.inviteWaitMinutes?.() ?? minimumWaitMinutes)) {
        throw new UserError('自动邀请的等待时间已变化，请刷新后重新确认')
      }
    }
    verifyWait()
    if (!this.#ready(key) || !await this.#options.control.authorize(key, 'dispatch')) {
      throw new UserError('请先核实本机项目调度资格')
    }
    const state = await this.#rooms.client.call<ChatState>('chat.state', {})
    const pair = this.#pair(state, key)
    const grant = state.collaborations.find(g => g.id === grantId)
    if (!this.#ready(key) || !grant || pair.room.membershipId !== this.#rooms.room(key).membershipId ||
        pair.room.revision !== this.#rooms.room(key).revision) throw new UserError('请刷新并核对本群的协作申请')
    const { card, binding } = this.#inspect(state, pair, grant)
    const prior = this.#read(key, grantId)
    if (prior) return publicView(prior)
    verifyWait()
    const text = '缺人推荐：拟邀请「' + card.name + '」参与任务「' + id(grant.taskId) +
      '」。如有异议请回复本条。群主已允许发布满 ' + minutes + ' 分钟后核对授权，条件齐备才加入本小群。'
    this.#save(key, { id: grantId, binding, inviteWaitMinutes: minutes, parentSeq: pair.parent.lastSeq, messageHash: digest(text),
      status: 'publishing', reason: '尚未收到群内送达回执，未开始计时' })
    const sent = await this.#rooms.client.send(key, text, { clientId: clientId(grantId),
      agentId: pair.room.managerId, expectedRevision: pair.room.revision })
    return publicView(this.#published(key, grantId, sent))
  }

  // Only the host evaluates group responses. Unresolved human messages and
  // replies are never interpreted as permission, even if they say "同意".
  #feedback(room: ConversationView, first: number, row: Recommendation) {
    const client = this.#rooms.client
    // A human can reply while disconnected. Do not race an unsent objection
    // on reconnect, and never flush the outbox on behalf of the author.
    const concern = (m: PlainMessage) => m.replyTo === row.messageId ||
      (!m.agentId && m.mode === 'message' && (!m.data || m.senderId !== room.ownerId))
    if (client.outbox().some(m => m.conversationId === room.id && concern(m) &&
        (m.replyTo === row.messageId || m.authoredAt >= row.publishedAt!))) return true
    if (client.cursor(room.id) !== room.lastSeq || first > room.lastSeq + 1) {
      throw new UserError('群内消息尚未同步完整')
    }
    for (let end = room.lastSeq; end >= first;) {
      const count = Math.min(end - first + 1, 100)
      const { messages } = client.page(room, end + 1, count)
      if (messages.length !== count) throw new UserError('请先核对最新群内发言')
      if (messages.some(concern)) return true
      end -= count
    }
    return false
  }

  #choose(state: ChatState, room: ConversationView, candidates: Candidate[]) {
    // The requester nominated the external candidates. Prefer a current local
    // specialist of the same role, then compare actual active assignments.
    const roles = new Set(candidates.map(c => c.card.role.trim().toLowerCase()))
    const local = state.agents.filter(a => room.agentIds.includes(a.id) && !a.manager &&
      a.ownerId === room.ownerId && roles.has(a.role.trim().toLowerCase()))
    const ranked = this.#projects.candidates(room.id, [...local, ...candidates.map(c => c.card)].map(a => ({
      id: a.id, name: a.name, kind: 'agent', ownerId: a.ownerId, fit: 1, context: 0, availability: 1, quality: 0,
      load: state.collaborations.filter(g => g.status === 'active' && g.agentId === a.id).length,
    })))
    return candidates.find(c => c.card.id === ranked[0]?.id)
  }

  async tick(key: string): Promise<number> {
    if (this.#busy.has(key) || !this.#options.live() || this.#rooms.room(key).kind !== 'task') return 0
    const rows = this.#rows(key).filter(r => r.status === 'publishing' || r.status === 'pending')
    if (!rows.length) return 0
    this.#busy.add(key)
    try {
      const client = this.#rooms.client
      const due: Recommendation[] = []
      for (let row of rows) {
        if (row.status === 'publishing') {
          try { row = this.#published(key, row.id, await client.reconcile(clientId(row.id))) }
          catch (error) {
            if (!(error instanceof Error) || error.message !== 'SYNC_NOT_QUEUED') throw error
            if (this.#read(key, row.id)?.status === 'publishing') {
              this.#save(key, { ...row, status: 'ended', reason: '推荐未送达，已停止计时' })
            }
          }
        }
        if (row.status === 'pending' && row.dueAt !== undefined && row.dueAt <= this.#now()) due.push(row)
      }
      if (!due.length || !this.#ready(key) || !await this.#options.control.authorize(key, 'dispatch')) return 0
      const parentId = this.#rooms.room(key).parentId!
      const control = await client.call<OwnerStatus>('control.status', { projectId: parentId })
      if (!control.active || control.deviceId !== client.session.deviceId || control.restricted) return 0
      const state = await client.call<ChatState>('chat.state', {})
      const pair = this.#pair(state, key)
      const { room, parent } = pair
      for (const r of [room, parent]) {
        if (client.cursor(r.id) < r.lastSeq) await client.sync(r.id)
        if (client.cursor(r.id) !== r.lastSeq) return 0
      }
      if (!this.#ready(key)) return 0
      const byTask = new Map<string, Candidate[]>()
      for (const row of due) {
        if (this.#read(key, row.id)?.status !== 'pending') continue
        const grant = state.collaborations.find(g => g.id === row.id && g.conversationId === key)
        if (!grant || grant.status !== 'pending' || grant.expiresAt <= this.#now()) {
          this.#save(key, { ...row, status: grant?.status === 'active' ? 'joined' : 'ended', reason: undefined })
          continue
        }
        let candidate: { card: ChatAgent; binding: string }
        try { candidate = this.#inspect(state, pair, grant) }
        catch (e) {
          if (!(e instanceof UserError)) throw e
          this.#save(key, { ...row, status: 'held', reason: e.message })
          continue
        }
        if (candidate.binding !== row.binding || !row.seq || !row.messageId ||
            this.#feedback(room, row.seq + 1, row) || this.#feedback(parent, row.parentSeq + 1, row)) {
          this.#save(key, { ...row, status: 'held', reason: '目标、资料、人选或群内意见有变化，请人工核实' })
          continue
        }
        const gaps = missing(grant)
        if (gaps.length) {
          const reason = '等待授权：' + gaps.join('、')
          if (row.reason !== reason) this.#save(key, { ...row, reason })
          continue
        }
        const choices = byTask.get(grant.taskId) ?? []
        choices.push({ row, grant, card: candidate.card })
        byTask.set(grant.taskId, choices)
      }
      for (const options of byTask.values()) {
        const selected = this.#choose(state, room, options)
        if (!selected) {
          for (const { row } of options) this.#save(key, { ...row, status: 'held', reason: '本群已有相同岗位，请先核对群内人选' })
          continue
        }
        const { row } = selected
        if (!this.#ready(key) || this.#read(key, row.id)?.status !== 'pending') return 0
        this.#committing.add(row.id)
        try {
          const result = await client.call<Collaboration>('chat.activate', {
            id: row.id, recommendationId: row.messageId, expectedLastSeq: room.lastSeq,
            expectedParentLastSeq: parent.lastSeq, expectedParentRevision: parent.revision,
            fence: control.fence, expectedControlRevision: control.revision,
          })
          if (result.status !== 'active' || result.id !== row.id || result.conversationId !== key) {
            throw new UserError('请核对本次入群回执')
          }
          this.#save(key, { ...row, status: 'joined', reason: undefined })
          logEvent(client.store, '缺人推荐', '已加入任务小群', key, selected.grant.taskId)
          // Joining increments the audience revision. No other invitation
          // may reuse the state we just consumed.
          return 1
        } finally { this.#committing.delete(row.id) }
      }
      return 0
    } finally { this.#busy.delete(key) }
  }
}
