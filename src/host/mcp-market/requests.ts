import { randomUUID } from 'node:crypto'
import { sanitizeText } from '../../harness/copies/index.ts'
import type { ApprovalWait } from '../../harness/runtime/approval-wait.ts'
import type { Store } from '../../kernel/store/index.ts'
import { validOption } from '../../shared/customization.ts'
import {
  mcpWaitMs, type McpInstalled, type McpOffer, type McpRequest, type McpSearch,
} from '../../shared/mcp-market.ts'
import { digest, string } from '../config.ts'
import { UserError } from '../http.ts'
import { providers } from './providers.ts'
import { remotes } from './remotes.ts'
import { skillOffers } from './skill-offers.ts'

type Input = Pick<McpRequest, 'conversationId' | 'actorId' | 'actorName' | 'taskId' | 'query'> & { runId: string }
type Install = (id: string, actorId: string, can: () => boolean, signal: AbortSignal, row: McpRequest) => Promise<McpInstalled>
type Terminal = Exclude<McpRequest['status'], 'searching' | 'pending' | 'installing'>
interface Options {
  now?: () => number
  waitMs?: number
  waitMinutes?: () => number
  always?: (conversationId: string) => boolean
  project?: (conversationId: string) => boolean
}
interface Saved { sequence: number; scope: string; row: McpRequest }
interface Job {
  saved: Saved
  can: () => boolean
  controller: AbortController
  signal: AbortSignal
  stop: () => void
  automatic: boolean
  done: PromiseWithResolvers<McpRequest>
  timer?: ReturnType<typeof setTimeout>
  endWait?: () => void
  onInstalled?: () => void
}

const limit = 100
const catalog = new Map([...providers, ...remotes, ...skillOffers].map(offer => [offer.id, offer]))
const stopped = '任务已结束、连接中断或权限已变化，已取消申请。'
const active = (r: McpRequest) => r.status === 'searching' || r.status === 'pending' || r.status === 'installing'
const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase()

function keyword(input: string) {
  const term = string(input, 80).trim()
  if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+/-]*$/u.test(term)
      || term.includes('//') || sanitizeText(term).status !== 'complete') {
    throw new UserError('请只填写不含凭据、网址和个人信息的公开关键词')
  }
  return term
}

// The market supplies public descriptions. Explicitly project the receipt so
// neither tool launch parameters nor extra fields from a transport are stored.
function publicOffer(offer: McpOffer): McpOffer {
  const { id, name, version, description, source, permission, kind, serverName, note } = offer
  const known = catalog.get(id)
  if (known && kind === known.kind && version === known.version && serverName === known.serverName) {
    const installable = known.installable && offer.installable === true
    // A capability-limited projection may omit sibling tools. It can never
    // add a tool to the trusted manifest or change its service identity.
    const subset = known.tools.filter(name => offer.tools.includes(name))
    return {
      ...structuredClone(known), ...(note && { note }), installable,
      ...(subset.length && { tools: subset }),
      automatic: installable && known.automatic && offer.automatic === true,
    }
  }
  return {
    id, name, version, description, source, permission, kind,
    tools: [...offer.tools], keywords: [...offer.keywords],
    installable: false, automatic: false,
    ...(serverName && { serverName }), ...(note && { note }),
  }
}

function approvalSnapshot(request: McpRequest) {
  const row = structuredClone(request)
  for (const offer of row.offers) {
    Object.freeze(offer.tools)
    Object.freeze(offer.keywords)
    Object.freeze(offer)
  }
  Object.freeze(row.offers)
  return Object.freeze(row)
}

export class McpRequests {
  readonly #store: Store
  readonly #bucket: string
  readonly #install: Install
  readonly #now: () => number
  readonly #wait: () => number
  readonly #always: Options['always']
  readonly #project: Options['project']
  readonly #history: Saved[]
  readonly #jobs = new Map<string, Job>()
  // A live run can outlast the visible history window. Keep its refusals
  // until its signal is released, without retaining the run or chat content.
  readonly #denials = new WeakMap<AbortSignal, Set<string>>()
  #automatic = true
  #closed = false
  #monitor?: ReturnType<typeof setInterval>

  constructor(store: Store, partition: string, install: Install, options: Options = {}) {
    this.#store = store
    this.#bucket = 'app.device.mcp.requests.' + digest(string(partition, 1024))
    this.#install = install
    this.#now = options.now ?? Date.now
    const { waitMs, waitMinutes } = options
    this.#wait = () => {
      if (waitMs !== undefined) return waitMs
      const minutes = waitMinutes?.()
      return minutes !== undefined && validOption('mcpWaitMinutes', minutes) ? minutes * 60_000 : mcpWaitMs
    }
    this.#always = options.always
    this.#project = options.project
    this.#history = store.transaction(() => {
      const rows = store.list<Saved>(this.#bucket).sort((a, b) => b.sequence - a.sequence)
      for (const saved of rows) {
        if (active(saved.row)) this.#save(saved, { status: 'cancelled', autoInstall: false, message: '上次会话已中断，请重新申请。' })
      }
      return rows
    })
  }

  #save(saved: Saved, patch: Partial<McpRequest>) {
    const row = { ...saved.row, ...patch, updatedAt: this.#now() }
    this.#store.set(this.#bucket, row.id, { ...saved, row })
    saved.row = row
  }

  #add(saved: Saved) {
    const index = this.#history.length >= limit ? this.#history.findLastIndex(item => !active(item.row)) : -1
    if (index < 0 && this.#history.length >= limit) throw new UserError('等待中的安装申请过多，请先处理已有申请')
    this.#store.transaction(() => {
      if (index >= 0) this.#store.delete(this.#bucket, this.#history[index].row.id)
      this.#store.set(this.#bucket, saved.row.id, saved)
    })
    if (index >= 0) this.#history.splice(index, 1)
    this.#history.unshift(saved)
  }

  list(): McpRequest[] {
    this.recheck()
    return structuredClone(this.#history.map(item => item.row))
  }

  /** Pure read for the scheduler. Never re-enter its authorization checks. */
  activeOrRecent(conversationId:string, taskId:string, actorId:string) {
    return this.#history.some(({row})=>row.conversationId===conversationId&&row.taskId===taskId&&
      row.actorId===actorId&&(active(row)||this.#now()-row.updatedAt<180_000))
  }

  configure(automatic: boolean) {
    if (typeof automatic !== 'boolean') throw new UserError('请确认是否允许自动安装')
    this.#automatic = automatic
    if (!automatic) {
      for (const job of this.#jobs.values()) {
        job.automatic = false
        if (job.saved.row.decision === 'timeout') this.#finish(job, 'cancelled', '已关闭自动安装。')
        else if (job.saved.row.autoInstall) this.#save(job.saved, { autoInstall: false })
      }
    }
  }

  #hasGrant(job: Job) {
    try { return this.#always?.(job.saved.row.conversationId) === true } catch { return false }
  }

  // A project with automatic use must not wait ten minutes for approval
  // of a tool that the reviewer could not recommend. Return control now so
  // the worker can choose a different source or explain what is missing.
  #noRecommendation(job: Job) {
    if (!this.#project?.(job.saved.row.conversationId)) return false
    this.#finish(job, 'unavailable', '工具管理员未核实到适用的可自动安装工具，未安装。请尝试其他数据来源。')
    return true
  }

  // A personal grant can release other pending jobs in this conversation,
  // independently of the default waiting period. It never picks a fallback.
  applyPolicy() {
    for (const job of this.#jobs.values()) {
      if (!this.#allowed(job)) { job.stop(); continue }
      const { row } = job.saved
      if (row.status !== 'pending' || !this.#hasGrant(job)) continue
      const suggested = row.offers.find(offer => offer.id === row.recommended)
      if (suggested?.automatic && !this.#refused(job, suggested)) void this.#start(job, suggested, 'scope')
      else this.#noRecommendation(job)
    }
  }

  #allowed(job: Job) {
    if (this.#closed || job.signal.aborted || job.controller.signal.aborted || !this.#jobs.has(job.saved.row.id)) return false
    try {
      // A replacement session may have interrupted the persistent request
      // while an earlier session still has a timer or provider call in flight.
      const current = this.#store.get<Saved>(this.#bucket, job.saved.row.id)
      return !!current && active(current.row) && job.can() === true && !job.signal.aborted && !job.controller.signal.aborted
        && (job.saved.row.decision !== 'scope' || this.#hasGrant(job))
    } catch { return false }
  }

  recheck() {
    for (const job of this.#jobs.values()) {
      if (!this.#allowed(job)) job.stop()
    }
  }

  #finish(job: Job, status: Terminal, message: string) {
    if (!this.#jobs.delete(job.saved.row.id)) return
    job.endWait?.()
    clearTimeout(job.timer)
    if (!this.#jobs.size) {
      clearInterval(this.#monitor)
      this.#monitor = undefined
    }
    job.signal.removeEventListener('abort', job.stop)
    try {
      const current = this.#store.get<Saved>(this.#bucket, job.saved.row.id)
      if (current && !active(current.row)) job.saved.row = current.row
      else if (current) this.#save(job.saved, { status, autoInstall: false, message })
      else job.saved.row = { ...job.saved.row, status: 'cancelled', message: stopped }
      // Complete a successful manual grant before returning the tool to
      // the waiting worker. Otherwise the first read races the new grant.
      if (status === 'installed' && job.saved.row.status === 'installed' &&
          job.saved.row.decision === 'manual') job.onInstalled?.()
      job.done.resolve(structuredClone(job.saved.row))
    } catch (error) { job.done.reject(error) }
    finally { job.controller.abort() }
  }

  async request(input: Input, search: (signal: AbortSignal) => Promise<McpSearch>, can: () => boolean, signal: AbortSignal,
    approvalWait?: ApprovalWait) {
    if (this.#closed) throw new UserError('当前会话已结束')
    const { runId, conversationId, actorId, actorName, taskId } = input
    const query = keyword(input.query)
    const scope = digest(JSON.stringify([runId, conversationId, actorId, taskId]))
    const prior = this.#history.find(item => item.scope === scope && normalize(item.row.query) === normalize(query))
    if (prior) return this.#jobs.get(prior.row.id)?.done.promise ?? structuredClone(prior.row)
    const at = this.#now()
    const row: McpRequest = {
      id: randomUUID(), conversationId, actorId, actorName, ...(taskId && { taskId }),
      query, offers: [], reason: '', createdAt: at, updatedAt: at, status: 'searching',
    }
    const saved = { sequence: (this.#history[0]?.sequence ?? 0) + 1, scope, row }
    this.#add(saved)
    const job: Job = {
      saved, signal, can, controller: new AbortController(), automatic: this.#automatic,
      done: Promise.withResolvers<McpRequest>(), stop: () => this.#finish(job, 'cancelled', stopped),
    }
    this.#jobs.set(row.id, job)
    signal.addEventListener('abort', job.stop, { once: true })
    // Some authority changes (for example an offline device) do not carry an
    // AbortSignal. Stop those jobs even when the provider never settles.
    this.#monitor ??= setInterval(() => this.recheck(), 1000).unref()
    if (this.#allowed(job)) void this.#search(job, search, approvalWait)
    else job.stop()
    return job.done.promise
  }

  #refused(job: Job, candidate: McpOffer) {
    if (this.#denials.get(job.signal)?.has(job.saved.scope + candidate.id)) return true
    return this.#history.some(other => other.scope === job.saved.scope && other.row.status === 'rejected'
      && other.row.decision === 'manual' && other.row.offers.some(offer => offer.installable && offer.id === candidate.id))
  }

  async #search(job: Job, search: (signal: AbortSignal) => Promise<McpSearch>, approvalWait?: ApprovalWait) {
    try {
      const result = await search(job.controller.signal)
      if (!this.#allowed(job)) return job.stop()
      const { reason, notice, keyword: term } = result
      const offers = result.offers.map(publicOffer)
      if (new Set(offers.map(offer => offer.id)).size !== offers.length) throw new Error('Duplicate MCP offer')
      const available = offers.filter(offer => offer.installable)
      const suggested = available.find(offer => offer.id === result.recommended)
      const recommended = suggested?.id
      this.#save(job.saved, {
        offers, reason, ...(notice && { notice }), ...(term && { keyword: keyword(term) }), ...(recommended && { recommended }),
      })
      if (!available.length) return this.#finish(job, 'unavailable', '未找到可以安装的服务或技能。')
      if ((suggested && this.#refused(job, suggested)) || available.every(offer => this.#refused(job, offer))) {
        return this.#finish(job, 'rejected', '本轮已拒绝安装，不会重复申请。')
      }
      if (suggested && [...this.#jobs.values()].some(other => other !== job && other.saved.scope === job.saved.scope
        && other.saved.row.recommended === recommended)) {
        return this.#finish(job, 'cancelled', '本轮已有相同的安装申请。')
      }
      if (this.#hasGrant(job)) {
        if (suggested?.automatic) return void this.#start(job, suggested, 'scope')
        if (this.#noRecommendation(job)) return
      }
      // Snapshot the user's preference only once when comparison finishes.
      // The displayed deadline and the host timer must use the same interval.
      const wait = this.#wait()
      const deadline = this.#now() + wait
      this.#save(job.saved, {
        status: 'pending', deadline,
        autoInstall: job.automatic && this.#automatic && suggested?.automatic === true,
      })
      job.endWait = approvalWait?.begin(deadline)
      job.timer = setTimeout(() => {
        if (!this.#allowed(job)) return job.stop()
        if (!job.automatic || !this.#automatic || !suggested?.automatic) {
          return this.#finish(job, 'cancelled', '等待确认已超时，未自动安装。')
        }
        void this.#start(job, suggested, 'timeout')
      }, wait)
    } catch {
      if (!this.#allowed(job)) return job.stop()
      this.#finish(job, 'failed', '搜索服务或技能失败，请稍后重试。')
    }
  }

  async respond(id: string, accept: boolean, offerId?: string, onInstalled?: () => void): Promise<McpRequest> {
    if (typeof accept !== 'boolean') throw new UserError('请确认是否接受该申请')
    const job = this.#jobs.get(id)
    if (!job) throw new UserError('该申请已结束或不存在，请刷新列表')
    const { row } = job.saved
    if (!this.#allowed(job)) job.stop()
    else if (row.status === 'installing') return job.done.promise
    else if (row.status !== 'pending') throw new UserError('请等待搜索完成')
    else if (!accept) {
      const denied = this.#denials.get(job.signal) ?? new Set<string>()
      for (const offer of row.offers) if (offer.installable) denied.add(job.saved.scope + offer.id)
      this.#denials.set(job.signal, denied)
      this.#save(job.saved, { decision: 'manual' })
      this.#finish(job, 'rejected', '已拒绝安装。')
    } else {
      const offer = row.offers.find(item => item.id === (offerId ?? row.recommended))
      if (!offer?.installable || this.#refused(job, offer)) throw new UserError('请选择本次申请中可安装的服务或技能')
      job.onInstalled = onInstalled
      void this.#start(job, offer, 'manual')
    }
    return job.done.promise
  }

  async #start(job: Job, offer: McpOffer, decision: NonNullable<McpRequest['decision']>) {
    const { status } = job.saved.row
    if (status !== 'pending' && !(status === 'searching' && decision === 'scope')) return
    job.endWait?.()
    job.endWait = undefined
    clearTimeout(job.timer)
    const skill = offer.kind === 'skill'
    const failure = skill ? '技能安装或试跑失败，请检查技能库中的草稿和试跑模型设置。' : '服务安装或验证失败，请重试。'
    const allowed = () => this.#allowed(job) && !this.#refused(job, offer)
      && (decision === 'manual' || offer.automatic && (decision === 'scope' ? this.#hasGrant(job) : job.automatic && this.#automatic))
    try {
      if (!allowed()) return job.stop()
      this.#save(job.saved, { status: 'installing', autoInstall: false, selected: offer.id, decision })
      const snapshot = approvalSnapshot(job.saved.row)
      const { actorId } = snapshot
      const installed = await this.#install(offer.id, actorId, allowed, job.controller.signal, snapshot)
      if (!allowed()) return job.stop()
      if (installed.actorId !== actorId || installed.offer.id !== offer.id || installed.offer.version !== offer.version
        || installed.offer.serverName !== offer.serverName || installed.offer.kind !== offer.kind
        || installed.enabled !== true || !Number.isFinite(installed.verifiedAt) || !Number.isFinite(installed.installedAt)
        || installed.verifiedAt < installed.installedAt) {
        return this.#finish(job, 'failed', failure)
      }
      this.#finish(job, 'installed', skill ? '技能已安装并通过试跑。' : '服务已安装并通过验证。')
    } catch {
      if (!allowed()) return job.stop()
      this.#finish(job, 'failed', failure)
    }
  }

  close() {
    this.#closed = true
    for (const job of this.#jobs.values()) this.#finish(job, 'cancelled', '会话已关闭，申请已取消。')
  }
}
