import { randomUUID } from 'node:crypto'
import type { SyncClient } from '../app/sync/index.ts'
import type { ConversationView } from '../cloud/chat/types.ts'
import type { Input, ProjectView, TakeoverPreview } from '../shared/api.ts'
import type { Store } from '../kernel/store/index.ts'
import { digest, id } from './config.ts'
import { ProjectSnapshots, unresolvedRemoval, type OwnerStatus, type ProjectHooks, type ProgressChoice } from './control-snapshots.ts'
import type { RemovalTarget } from './temporary-removals.ts'
import { UserError } from './http.ts'
import type { Rooms } from './rooms.ts'

type Projection = NonNullable<ProjectView['control']>
interface ControlRequest { signature: string; action: string; body: Input }
const requests = 'host.control.requests'
const confirmations = 'host.control.confirmations'
const resolutionFields = new Set(['conversationId', 'requestId', 'confirmed', 'token'])
const managerFields = new Set(['conversationId', 'requestId', 'confirmed', 'expectedManagerId',
  'expectedManagerGeneration', 'revision'])
const excerptFields = ['conversationId', 'taskId', 'actorId', 'requestId', 'id', 'version']
const codes: Record<string, string> = {
  CHAT_MANAGER_STALE: '管理员任命已变化，请刷新后核对',
  CHAT_MANAGER_UNAVAILABLE: '无法确认本群管理员可用，请刷新后核对',
  CHAT_REVISION_STALE: '本群成员已变化，请刷新后核对',
  CHAT_MEMBERSHIP_STALE: '本群席位已变化，请刷新后核对',
  CHAT_PROJECT_BLOCKED: '本群已暂停、正在交接或已经结项',
  CONTROL_TRANSFER_CONFLICT: '移交请求已变化，请核对当前设备',
  CONTROL_LEASE_STALE: '调度权已变化，请刷新后重新确认',
  CONTROL_LEASE_BUSY: '设备已经持有调度权',
  CONTROL_BLOCKED: '项目已限制新增操作',
  CONTROL_REVISION_STALE: '控制记录已更新，请核对后重试',
  CONTROL_CONFIRMATION_EXPIRED: '移除预览已失效，请重新核对',
  CONTROL_PAUSE_PENDING: '部分执行端尚未确认停止，暂不能恢复',
  CONTROL_PAUSE_CONFLICT: '暂停状态已变化，请核对后重试',
  CONTROL_FORBIDDEN: '请核对项目成员和设备授权',
  CONTROL_RECOVERY_REQUIRED: '项目进度尚未核对完成',
}

/** Project-wide scheduling authority also covers the task groups. A display projection
 * is never a dispatch token. Each operation checks the live cloud generation. */
export class HostControl {
  readonly #client: SyncClient
  readonly #rooms: Rooms
  readonly #hooks?: ProjectHooks
  readonly #db: Store
  readonly #device: string
  readonly #snapshots: ProjectSnapshots
  readonly #states = new Map<string, OwnerStatus>()
  readonly #suspended = new Set<string>()
  readonly #unknown = new Map<string, string>()
  readonly #dirty = new Set<string>()
  readonly #pending = new Map<string, { pending: number; receipts: number }>()
  readonly #queue = new Map<string, Promise<unknown>>()
  readonly #checkpoints = new Map<string, Set<() => void>>()
  readonly #removals = new Map<string, { token: string, basis: string, expiresAt: number }>()
  readonly #reviews = new Map<string, { token: string, basis: string, expiresAt: number,
    localDigest: string, canAdopt: boolean }>()
  #closed = false

  constructor(client: SyncClient, rooms: Rooms, hooks?: ProjectHooks) {
    this.#client = client
    this.#rooms = rooms
    this.#db = client.store
    this.#device = client.session.deviceId
    this.#hooks = hooks
    this.#snapshots = new ProjectSnapshots(client, hooks, () => this.#check())
  }

  #check() {
    if (this.#closed || this.#client.store !== this.#db || this.#client.session.deviceId !== this.#device ||
      this.#client.session.accountId !== this.#rooms.accountId) throw new UserError('当前设备或账号已切换')
  }

  #project(conversationId: string) {
    this.#check()
    const r = this.#rooms.room(conversationId)
    const parent = r.kind === 'task' && r.parentId ? this.#rooms.room(r.parentId) : r
    if (parent.kind !== 'project' || parent.ownerId !== this.#rooms.accountId || r.ownerId !== parent.ownerId ||
      parent.asAgentId || r.asAgentId) throw new UserError('仅项目群主可在此设备操作调度')
    return parent.id
  }

  #groups(projectId: string): ConversationView[] {
    this.#project(projectId)
    return [this.#rooms.room(projectId), ...this.#rooms.state.conversations
      .filter(r => r.kind === 'task' && r.parentId === projectId && r.ownerId === this.#rooms.accountId && !r.asAgentId)
      .sort((a, b) => a.id.localeCompare(b.id))]
  }

  #mine(s: OwnerStatus) { return s.active && s.deviceId === this.#device }
  #confirmationKey(projectId: string) {
    return JSON.stringify([this.#device, this.#client.session.identityVersion, projectId])
  }
  #usable(s: OwnerStatus) {
    return this.#mine(s) && !s.restricted && !s.paused && !s.pendingPauseCount &&
      !s.recoveryPending && !s.transfer && !unresolvedRemoval(s)
  }

  async #pendingCount(projectId: string) {
    const counts = await this.#client.call<{ pending: number; receipts: number }>('control.pendingCount', { projectId })
    this.#project(projectId)
    if (!counts || !Number.isSafeInteger(counts.pending) || !Number.isSafeInteger(counts.receipts) ||
        counts.receipts < 0 || counts.receipts > counts.pending) throw new UserError('无法核对外部操作回执')
    // An unsent reservation still blocks release, but only a released operation
    // can be reconciled by the owner. Both counts span the same project groups.
    this.#pending.set(projectId, { pending: counts.pending, receipts: counts.receipts })
    return counts.pending
  }

  #enqueue<T>(projectId: string, operation: () => Promise<T>) {
    const prior = this.#queue.get(projectId) ?? Promise.resolve()
    const next = prior.catch(() => undefined).then(() => { this.#check(); return operation() })
    this.#queue.set(projectId, next)
    return next.finally(() => {
      if (this.#queue.get(projectId) === next) this.#queue.delete(projectId)
    })
  }

  async #remote(projectId: string, action = 'control.status', input: Input = {}) {
    this.#project(projectId)
    const remote = await this.#client.call<OwnerStatus>(action, { projectId, ...input })
    this.#project(projectId)
    if (!remote || !('deviceId' in remote) || !Number.isSafeInteger(remote.revision) ||
      !Number.isSafeInteger(remote.fence) || !Array.isArray(remote.pauseRequests)) throw new Error('CONTROL_FORBIDDEN')
    if (remote.deletionSeq) {
      await this.#snapshots.checkRemovals(projectId, remote)
      this.#project(projectId)
    }
    const prior = this.#states.get(projectId)
    if ((prior && (remote.revision < prior.revision || remote.fence < prior.fence ||
        remote.deletionSeq < prior.deletionSeq)) || (this.#snapshots.read(projectId)?.deletionSeq ?? 0) > remote.deletionSeq) {
      throw new Error('CONTROL_REVISION_STALE')
    }
    this.#states.set(projectId, remote)
    this.#unknown.delete(projectId)
    this.#snapshots.initialize(projectId, remote)
    return remote
  }

  /** The owner can read a paused local project. A chat replica on a second
   * device has no project facts until the handoff has been verified and applied. */
  hasLocalProgress(conversationId: string): boolean {
    let projectId: string
    try { projectId = this.#project(conversationId) } catch { return false }
    const state = this.#states.get(projectId)
    if (!state) return false
    if (!state.fence) return this.#rooms.hasInitialGoal(conversationId)
    return this.#mine(state) && state.expiresAt > Date.now() &&
      !state.recoveryPending && this.#snapshots.matches(projectId, state)
  }

  status(conversationId: string): Projection {
    let projectId: string
    try { projectId = this.#project(conversationId) }
    catch { return { canRun: false, paused: false, label: '未获项目调度授权' } }
    const state = this.#states.get(projectId)
    const warning = this.#unknown.get(projectId)
    if (!state) return { canRun: false, paused: false, label: warning ?? '正在核对调度权' }
    const counts = this.#pending.get(projectId)
    const base = {
      // An expired local identity may need manual confirmation after its store
      // was lost. Do not advertise the stale device id as an active local lease.
      holderId: !state.active && state.deviceId === this.#device ? undefined : state.deviceId ?? undefined,
      backupDeviceId: state.backupDeviceId ?? undefined,
      paused: state.paused, pending: state.pendingPauseCount > 0, transfer: !!state.transfer,
      ...(this.#mine(state) && state.head && state.recoveryPending && !state.transfer &&
        !unresolvedRemoval(state) && { reviewRecovery: true }),
      ...(this.#snapshots.hasSaved(projectId) && { hasSavedProgress: true }),
      ...(counts?.receipts ? { pendingReceipts: counts.receipts } : {}),
    }
    const disabled = (label: string) => ({
      ...base, canRun: false,
      label: base.pending && !base.paused && !label.includes('项目暂停尚未生效')
        ? label + '，项目暂停尚未生效' : label,
    })
    if (warning) return disabled(warning)
    if (unresolvedRemoval(state)) return disabled('有待核对的删除记录，已停止新增操作')
    if (state.transfer) return disabled('等待原设备同步进度并移交')
    if (state.recoveryPending) return disabled(!state.active && !state.deviceId
      ? '接管尚未完成，请在最近完成同步的设备核对进度并确认接管' : '正在核对接管进度和未决操作')
    if (state.paused) return disabled('项目已暂停')
    if (state.restricted || state.pendingPauseCount) return disabled('新增共享放行已暂缓，项目暂停尚未生效')
    if (!state.fence) return { ...base, canRun: true, label: '首次派工时在本机启动' }
    const sync = state.head ? '上次同步 ' + new Date(state.head.committedAt).toLocaleString('zh-CN', { hour12: false })
      : '尚未收到完整进度'
    if (!state.active || state.expiresAt <= Date.now()) return disabled('原调度资格已失效。' + sync + '，请核对后接管')
    if (!this.#mine(state)) return disabled('由另一台设备调度。' + sync)
    if (this.#suspended.has(projectId)) return disabled('正在核实本机进度')
    const mark = this.#snapshots.read(projectId)
    if (!mark || !this.#snapshots.matches(projectId, state)) return disabled('尚未恢复完整项目进度')
    const label = mark.workspaceDeviceId !== this.#device ? '本机调度，正式交付需回原工作区设备核实' : '本机调度'
    const { pending = 0, receipts = 0 } = counts ?? {}
    const note = [
      label,
      this.#dirty.has(projectId) && '部分进度待同步，换机前请核对原设备',
      pending > receipts && (pending - receipts) + ' 项操作已预留，尚未放行',
      receipts > 0 && receipts + ' 项外部操作待核对，不自动重发',
    ].filter(Boolean).join('。')
    return { ...base, canRun: true, canCaptureWorkspace: mark.workspaceDeviceId === this.#device && !pending,
      label: note }
  }

  /** Must not wait behind suspendForTransfer: it is itself waiting for workers to finish. */
  async authorize(conversationId: string, kind: 'dispatch' | 'generate' | 'deliver' | 'close'): Promise<boolean> {
    let projectId: string | undefined
    try {
      projectId = this.#project(conversationId)
      if (!['dispatch', 'generate', 'deliver', 'close'].includes(kind) || this.#suspended.has(projectId)) return false
      let state = await this.#remote(projectId)
      if (!state.fence && !state.restricted && (kind === 'dispatch' || kind === 'close')) {
        state = await this.#remote(projectId, 'control.acquire', {
          requestId: digest(JSON.stringify(['initial', projectId, this.#device])), confirmed: true, expectedFence: 0,
        })
      }
      if (!this.#usable(state) || this.#suspended.has(projectId) || !this.#snapshots.matches(projectId, state)) return false
      if (kind === 'deliver') {
        if (this.#snapshots.read(projectId)?.workspaceDeviceId !== this.#device) return false
        if (await this.#pendingCount(projectId)) return false
      }
      const checked = await this.#remote(projectId, 'control.check', {
        fence: state.fence, expectedRevision: state.revision, expectedParentRevision: state.parentRevision,
        ...(kind === 'close' && { closing: true }),
      })
      return this.#project(conversationId) === projectId && checked.fence === state.fence &&
        this.#usable(checked) && !this.#suspended.has(projectId) && this.#snapshots.matches(projectId, checked)
    } catch (error) {
      // A lost close receipt must not re-enable work or hide the close retry.
      if (error instanceof Error && error.message === 'CONTROL_PROJECT_CLOSED') return false
      if (projectId) this.#unknown.set(projectId, '本机调度资格待核实')
      return false
    }
  }

  async #freeze(projectId: string, groups: ConversationView[]) {
    this.#suspended.add(projectId)
    // A command can be waiting for publication behind this very transfer.
    // Stop that wait before joining workers. The frozen cut includes its receipt.
    for (const cancel of this.#checkpoints.get(projectId) ?? []) cancel()
    await Promise.all(groups.map(g => this.#hooks?.suspendForTransfer(g.id)))
    this.#check()
  }

  async #process(projectId: string, s: OwnerStatus, choice?: ProgressChoice) {
    const groups = this.#groups(projectId)
    const self = this.#device
    if (!s.active && s.fence > 0) {
      const backup = !s.transfer && s.backupDeviceId === self && !!s.head
      const target = s.transfer?.to.deviceId === self
      const returning = !s.transfer && s.deviceId === self && this.#snapshots.matches(projectId, s)
      if (backup || target || returning) {
        s = await this.#remote(projectId, 'control.acquire', {
          requestId: randomUUID(), expectedFence: s.fence, automatic: backup, confirmed: !backup,
        })
      }
    }
    if (!this.#mine(s)) {
      if (s.fence && !this.#suspended.has(projectId)) await this.#freeze(projectId, groups)
      await this.#snapshots.restrictTemporary(projectId, () => this.#groups(projectId), s)
      // A child group can release an operation before the root has a lease.
      if (!unresolvedRemoval(s) && (s.fence || groups.length > 1)) await this.#pendingCount(projectId)
      return
    }
    if (s.expiresAt - Date.now() < 90_000 && !s.transfer) {
      s = await this.#remote(projectId, 'control.renew', { fence: s.fence, requestId: randomUUID() })
    }
    if (unresolvedRemoval(s)) {
      await this.#freeze(projectId, groups)
      return
    }
    if (s.recoveryPending || !this.#snapshots.matches(projectId, s)) {
      await this.#freeze(projectId, groups)
      const confirmed = this.#db.get<number>(confirmations, this.#confirmationKey(projectId)) === s.fence
      for (const group of groups) {
        await this.#client.sync(group.id)
        this.#check()
        if (this.#client.cursor(group.id) < group.lastSeq) throw new UserError('项目消息尚未同步完成')
      }
      // A pending external send blocks release, not recovery or unrelated local work.
      await this.#pendingCount(projectId)
      await this.#snapshots.restore(projectId, groups, s, confirmed, choice)
      if (s.recoveryPending) {
        s = await this.#remote(projectId, 'control.confirmRecovery', {
          expectedRevision: s.revision, fence: s.fence, headHash: s.head?.hash ?? null,
          verified: true, deletionSeq: s.deletionSeq, requestId: randomUUID(),
        })
      }
    } else await this.#pendingCount(projectId)
    if (s.pauseRequests.length || s.transfer) {
      await this.#freeze(projectId, groups)
      for (const pause of s.pauseRequests) {
        if (pause.acceptedAt !== undefined) continue
        s = await this.#remote(projectId, 'control.acceptPause', {
          expectedRevision: s.revision, fence: s.fence, pauseId: pause.id, requestId: randomUUID(),
        })
      }
    }
    if (s.transfer) {
      s = await this.#snapshots.publish(projectId, groups, s)
      await this.#remote(projectId, 'control.handoff', {
        requestId: randomUUID(), transferId: s.transfer!.id, fence: s.fence,
        finalSynced: true, headHash: s.head?.hash ?? null,
      })
      return
    }
    if (this.#usable(s) && this.#suspended.delete(projectId)) {
      for (const group of groups) this.#hooks?.recover(group.id)
    }
    await this.#publish(projectId, groups, s)
  }

  async #publish(projectId: string, groups: ConversationView[], s: OwnerStatus) {
    try {
      await this.#snapshots.publish(projectId, groups, s, next => {
        const current = this.#states.get(projectId)
        if (current?.revision === next.revision && current.fence === next.fence) {
          this.#states.set(projectId, { ...current, head: next.head })
        }
      })
      this.#dirty.delete(projectId)
      return true
    } catch {
      // A missing receipt or non-portable operation keeps the previous local head.
      this.#dirty.add(projectId)
      return false
    }
  }

  /** A local decision is already durable. Do not acquire, resume or transfer a
   * lease here. Only publish under the same active, verified project holder. */
  async checkpoint(conversationId: string): Promise<boolean> {
    const projectId = this.#project(conversationId)
    const prior = this.#states.get(projectId)
    if (!prior || !this.#usable(prior) || this.#suspended.has(projectId)) return false
    const waiting = this.#checkpoints.get(projectId) ?? new Set<() => void>()
    this.#checkpoints.set(projectId, waiting)
    const stop = Promise.withResolvers<boolean>()
    const cancel = () => stop.resolve(false)
    waiting.add(cancel)
    this.#dirty.add(projectId)
    try {
      const publish = this.#enqueue(projectId, async () => {
        if (!waiting.has(cancel) || this.#suspended.has(projectId)) return false
        const current = await this.#remote(projectId)
        if (!this.#usable(current) || current.fence !== prior.fence ||
            this.#project(conversationId) !== projectId || !this.#snapshots.matches(projectId, current)) return false
        return this.#publish(projectId, this.#groups(projectId), current)
      })
      return await Promise.race([stop.promise, publish])
    } catch {
      return false
    } finally {
      waiting.delete(cancel)
      if (!waiting.size) this.#checkpoints.delete(projectId)
    }
  }

  #basis(projectId: string, s: OwnerStatus, conversationId: string) {
    const groups = this.#groups(projectId)
    if (!this.#mine(s) || !s.recoveryPending || s.transfer || !s.head || unresolvedRemoval(s) ||
        groups.some(g => g.staleMemberIds?.length)) throw new UserError('恢复状态已变化，请重新核对')
    return digest(JSON.stringify([this.#confirmationKey(projectId), conversationId, s.fence, s.revision,
      s.head.hash, s.deletionSeq, groups.map(g => [g.id, g.membershipId, g.revision])]))
  }

  async #resolve(projectId: string, s: OwnerStatus, action: string, input: Input) {
    const requestId = id(input.requestId)
    const conversationId = id(input.conversationId)
    if (input.confirmed !== true || Object.keys(input).some(k => !resolutionFields.has(k))) {
      throw new UserError('请核对两端进度并明确确认本次处理')
    }
    const key = JSON.stringify([this.#confirmationKey(projectId), requestId])
    const signature = digest(JSON.stringify([action, conversationId, id(input.token)]))
    const prior = this.#db.get<ControlRequest>(requests, key)
    if (prior) {
      if (prior.signature !== signature) throw new UserError('请求编号已用于另一条控制指令')
      // Never apply a previous choice to another holder or generation.
      if (prior.action === 'control.revokeLease') await this.#remote(projectId, prior.action, prior.body)
      else if (s.fence === prior.body.expectedFence && this.#mine(s) && s.recoveryPending &&
          this.#snapshots.matches(projectId, s)) await this.#process(projectId, s)
      return this.status(projectId)
    }
    const plan = this.#reviews.get(projectId)
    if (!plan || plan.token !== input.token || plan.expiresAt <= Date.now() ||
        plan.basis !== this.#basis(projectId, s, conversationId)) throw new UserError('进度清单已失效，请重新核对')
    const body = { requestId, expectedFence: s.fence, expectedRevision: s.revision, expectedHeadHash: s.head!.hash,
      deletionSeq: s.deletionSeq, confirmed: true }
    if (action === 'control.abandonTakeover') {
      const request = { action: 'control.revokeLease', body: { ...body, abandonRecovery: true }, signature }
      this.#db.set(requests, key, request)
      await this.#remote(projectId, request.action, request.body)
    } else {
      if (!plan.canAdopt || !plan.localDigest) throw new UserError('本机有待核对的工作，不能采用已同步进度')
      await this.#process(projectId, s, {
        localDigest: plan.localDigest,
        record: () => {
          if (plan.expiresAt <= Date.now() || plan.basis !== this.#basis(projectId, s, conversationId)) {
            throw new UserError('进度清单已失效，请重新核对')
          }
          this.#db.set(requests, key, { action, body, signature })
        },
      })
    }
    this.#reviews.delete(projectId)
    return this.status(projectId)
  }

  async refresh(targetProject?: string): Promise<void> {
    if (this.#closed) return
    const ids = this.#rooms.state.conversations
      .filter(r => r.kind === 'project' && !r.asAgentId && r.ownerId === this.#rooms.accountId &&
        (targetProject === undefined || r.id === targetProject)).map(r => r.id)
    for (let index = 0; index < ids.length; index += 4) {
      await Promise.all(ids.slice(index, index + 4).map(projectId => this.#enqueue(projectId, async () => {
        try { await this.#process(projectId, await this.#remote(projectId)) }
        catch (error) {
          this.#unknown.set(projectId, error instanceof UserError ? error.message : '项目状态或同步进度待核实')
          if (error instanceof Error && /^(CLOUD_|AUTH_|SYNC_SESSION)/.test(error.message)) throw error
        }
      })))
    }
  }

  async #prepare(projectId: string, action: string, input: Input, s: OwnerStatus): Promise<ControlRequest> {
    const requestId = id(input.requestId)
    const key = JSON.stringify([this.#confirmationKey(projectId), requestId])
    if (action === 'control.rebuildManager' && (input.confirmed !== true ||
        Object.keys(input).some(k => !managerFields.has(k)))) throw new UserError('请单独确认重建本群管理员')
    const signature = digest(JSON.stringify(action === 'control.rebuildManager'
      ? [action, input.conversationId, input.expectedManagerId, input.expectedManagerGeneration, input.revision]
      : [action, input.conversationId, input.deviceId, input.confirmed, input.pauseId, input.expectedFence, input.headHash]))
    const prior = this.#db.get<ControlRequest>(requests, key)
    if (prior) {
      if (prior.signature !== signature) throw new UserError('请求编号已用于另一条控制指令')
      return prior
    }
    const body: Input = { requestId, expectedRevision: s.revision }
    let method = action
    switch (action) {
      case 'control.rebuildManager': {
        const room = this.#rooms.room(input.conversationId)
        if (!room.managerId || room.staleMemberIds?.length || !room.agentIds.includes(room.managerId) ||
            room.managerId !== input.expectedManagerId || (room.managerGeneration ?? 1) !== input.expectedManagerGeneration ||
            room.revision !== input.revision) throw new UserError(codes.CHAT_MANAGER_STALE)
        if (!await this.authorize(room.id, 'dispatch')) throw new UserError('请先核实本机项目调度资格')
        const checked = this.#states.get(projectId)
        if (!checked || !this.#usable(checked)) throw new UserError('请先核实本机项目调度资格')
        Object.assign(body, { conversationId: room.id, membershipId: room.membershipId, revision: room.revision,
          expectedManagerId: room.managerId, expectedManagerGeneration: room.managerGeneration ?? 1,
          confirmed: true, expectedRevision: checked.revision, fence: checked.fence })
        break
      }
      case 'control.takeover':
        if (input.confirmed !== true) throw new UserError('请先核对进度并确认接管')
        if ((input.expectedFence !== undefined && input.expectedFence !== s.fence) ||
          (input.headHash !== undefined && input.headHash !== (s.head?.hash ?? null))) {
          throw new UserError('项目进度已变化，请刷新清单后再确认接管')
        }
        if (this.#mine(s)) throw new UserError('项目已由本机调度')
        method = 'control.acquire'
        body.expectedFence = s.fence
        body.expectedHeadHash = s.head?.hash ?? null
        body.confirmed = true
        break
      case 'control.backup':
        method = 'control.setBackup'
        body.deviceId = input.deviceId === null ? null : id(input.deviceId)
        break
      case 'control.cancel':
        if (!s.transfer) throw new UserError('没有待移交的项目')
        method = 'control.cancelTransfer'
        body.transferId = s.transfer.id
        body.expectedFence = s.fence
        break
      case 'control.pause':
        break
      case 'control.withdraw': {
        const pause = s.pauseRequests.find(p => p.acceptedAt === undefined && p.by.deviceId === this.#device &&
          p.by.accountId === this.#rooms.accountId && (!input.pauseId || input.pauseId === p.id))
        if (!pause) throw new UserError('没有可撤回的本机暂停申请')
        method = 'control.withdrawPause'
        body.pauseId = pause.id
        break
      }
      case 'control.resume':
        if (!this.#mine(s)) throw new UserError('请在当前调度设备恢复项目')
        body.fence = s.fence
        break
      case 'control.transfer':
        throw new UserError('请在目标设备确认接管，当前设备完成同步后会自动移交')
      default:
        throw new UserError('不支持的项目控制操作')
    }
    const prepared = { action: method, body, signature }
    this.#db.transaction(() => {
      // A dropped acknowledgement cannot require a second confirmation on the
      // new holder. Only the exact next generation may use this user's intent.
      if (action === 'control.takeover') this.#db.set(confirmations, this.#confirmationKey(projectId), s.fence + 1)
      this.#db.set(requests, key, prepared)
    })
    return prepared
  }

  async #excerpt(projectId: string, current: OwnerStatus, input: Input, commit: boolean) {
    const fields = commit ? [...excerptFields, 'confirmed', 'token'] : excerptFields
    if (Object.keys(input).some(key => !fields.includes(key)) || commit && input.confirmed !== true) {
      throw new UserError('请先核对并明确确认移除这一条临时副本')
    }
    const target: RemovalTarget = {
      conversationId: id(input.conversationId), taskId: id(input.taskId), actorId: id(input.actorId),
      id: id(input.id), version: id(input.version),
    }
    const head = current.head
    if (!this.#usable(current) || !head || this.#suspended.has(projectId) || !this.#snapshots.matches(projectId, current)) {
      throw new UserError('请由在线群主在当前调度设备核对已同步的临时副本')
    }
    const selection = () => {
      const groups = this.#groups(projectId)
      const room = groups.find(group => group.id === target.conversationId)
      const actor = this.#rooms.state.agents.find(agent => agent.id === target.actorId)
      if (!room || !actor || actor.ownerId !== this.#rooms.accountId || actor.manager ||
          !room.agentIds.includes(target.actorId) || groups.some(group => group.staleMemberIds?.length)) {
        throw new UserError('请由在线群主在当前调度设备核对已同步的临时副本')
      }
      const basis = digest(JSON.stringify([target, room.membershipId, room.revision, current.revision,
        current.fence, head.hash, current.deletionSeq]))
      return { groups, basis }
    }
    const { groups, basis } = selection()
    const plan = commit ? this.#removals.get(projectId) : undefined
    this.#removals.delete(projectId)
    if (commit && (!plan || plan.token !== input.token || plan.basis !== basis || plan.expiresAt <= Date.now())) {
      throw new UserError('移除预览已失效或项目进度已变化，请重新核对')
    }
    if (await this.#pendingCount(projectId)) throw new UserError('请先核对项目未决操作，再移除临时副本')
    const { sourceId, from, to, submit } = await this.#snapshots.prepareRemoval(projectId, groups, current, target)
    if (!plan) {
      const token = randomUUID()
      this.#removals.set(projectId, { token, basis, expiresAt: Date.now() + 300_000 })
      return { token, id: target.id, version: target.version, sourceId, from, to }
    }
    const requestId = id(input.requestId)
    await this.#freeze(projectId, groups)
    const receipt = await submit(requestId, plan.expiresAt, () => {
      const fresh = selection()
      if (fresh.basis !== basis) throw new UserError('项目进度已变化，请重新核对')
      return fresh.groups
    })
    const latest = await this.#remote(projectId)
    if (!this.#usable(latest) || latest.fence !== current.fence || latest.revision !== receipt.controlRevision ||
        latest.head?.hash !== receipt.hash || latest.deletionSeq !== receipt.deletionSeq) {
      throw new UserError('移除记录或调度设备已变化，请重新同步核对')
    }
    await this.#process(projectId, latest)
    if (!this.status(projectId).canRun) throw new UserError('移除已提交，请同步核对本机进度')
    return { removed: true, id: target.id, version: target.version }
  }

  async command(action: string, input: Input): Promise<unknown> {
    const projectId = this.#project(id(input.conversationId))
    return this.#enqueue(projectId, async () => {
      const prior = this.#states.get(projectId)
      try {
        const current = await this.#remote(projectId)
        if (action === 'control.adoptProgress' || action === 'control.abandonTakeover') {
          return await this.#resolve(projectId, current, action, input)
        }
        if (action === 'control.savedProgress') return this.#snapshots.savedProgress(projectId, this.#groups(projectId))
        if (action === 'control.previewTemporaryRemoval' || action === 'control.removeTemporary') {
          return await this.#excerpt(projectId, current, input, action === 'control.removeTemporary')
        }
        if (action === 'control.preview') {
          const pending = await this.#pendingCount(projectId)
          const { tasks, schedules, review } = await this.#snapshots.preview(projectId, this.#groups(projectId), current)
          let conflict: TakeoverPreview['conflict']
          if (review) {
            const { localDigest, ...summary } = review
            const token = randomUUID()
            conflict = { token, ...summary }
            this.#reviews.set(projectId, { token, localDigest, canAdopt: review.canAdopt,
              basis: this.#basis(projectId, current, id(input.conversationId)), expiresAt: Date.now() + 300_000 })
          }
          return {
            expectedFence: current.fence, headHash: current.head?.hash ?? null,
            syncedAt: current.head?.committedAt, pending, tasks, schedules, ...(conflict && { conflict }),
          } satisfies TakeoverPreview
        }
        if (action === 'control.takeover' && prior && current.fence !== prior.fence && !this.#mine(current)) {
          throw new UserError('调度设备已变化，请核对后再确认')
        }
        const request = await this.#prepare(projectId, action, input, current)
        const result = await this.#remote(projectId, request.action, request.body)
        await this.#process(projectId, result)
        return this.status(projectId)
      } catch (error) {
        if (error instanceof UserError) throw error
        const reason = error instanceof Error ? codes[error.message] : undefined
        this.#unknown.set(projectId, reason ?? '控制请求待核实')
        throw new UserError(reason ?? '控制请求待核实，请核对当前调度设备和同步进度')
      }
    })
  }

  close() {
    this.#closed = true
    for (const pending of this.#checkpoints.values()) for (const cancel of pending) cancel()
    this.#checkpoints.clear()
    this.#states.clear()
    this.#unknown.clear()
    this.#suspended.clear()
    this.#dirty.clear()
    this.#pending.clear()
    this.#removals.clear()
    this.#reviews.clear()
  }
}
