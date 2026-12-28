import { randomUUID } from 'node:crypto'
import { sanitizeText } from '../harness/copies/index.ts'
import { ProviderActionGateway } from '../harness/model/gateway.ts'
import {
  ToolManager, intentDigest, type ToolArgs, type ToolCall, type ToolContext,
  type ToolEvidence, type ToolExecutionContext, type ToolResponse, type ToolResult,
} from '../harness/tools/index.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Input } from '../shared/api.ts'
import { bool, choice, digest, id, logEvent, string } from './config.ts'
import { UserError } from './http.ts'

type Sender = 'A' | 'B'
interface Binding { sender: Sender, revision: string }
interface Draft {
  recipient: string
  title: string
  version: string
  text: string
  mode: 'dynamic' | 'fixed' | 'suggest' | 'notify'
  interrupt: boolean
  filter: 'allow' | 'change' | 'edit' | 'deny'
}
interface Envelope extends Binding {
  id: string
  draft: Draft
  createdAt: number
  approvedUntil?: number
  blocked?: string
}
interface Delivery extends ToolEvidence {
  sender: Sender
  parentId: string
  recipient: string
  title: string
  version: string
  text: string
  at: number
}
export interface OutboundItem extends Draft {
  id: string
  digest: string
  sender: Sender
  createdAt: number
  approvedUntil?: number
  status: 'approval' | 'approved' | 'cancelled' | 'blocked' | 'unknown' | 'succeeded' | 'suggested'
  reason?: string
  receipt?: string
  attempts: number | null
}
export interface OutboundView { simulated: true, sender: Sender, items: OutboundItem[] }

const bindings = 'app.outbound.bindings.v1'
const deliveries = 'app.outbound.deliveries.v1'
const senders = ['A', 'B'] as const
const modes = ['dynamic', 'fixed', 'suggest', 'notify'] as const
const filters = ['allow', 'change', 'edit', 'deny'] as const
const changed = '发件账号已切换，原批准无法继续使用。请新建草稿。'
const unknown = '尚未取得与原操作匹配的模拟回执，请核对回执。不会自动重发。'
const receiptFor = (effect: string, intent: string) => 'SIM-' + digest(JSON.stringify([effect, intent])).slice(0, 32)

function fields(input: Input, allowed: string[]) {
  if (Object.keys(input).some(k => !allowed.includes(k) && k !== 'requestId')) {
    throw new UserError('不支持附加参数。修改收件人、版本或内容时，请新建草稿。')
  }
}

function requestId(value: unknown) {
  const key = string(value, 128)
  if (!/^[a-zA-Z0-9_-]+$/.test(key) || sanitizeText(key).status !== 'complete') throw new UserError('模拟发件编号无效')
  return key
}

function parse(input: Input): Draft {
  fields(input, ['sender', 'recipient', 'title', 'version', 'text', 'mode', 'interrupt', 'filter'])
  const line = (v: unknown, max: number) => {
    const text = string(v, max).trim()
    if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)) throw new UserError('收件人、标题和版本须为单行可见文字')
    return text
  }
  const recipient = line(input.recipient, 120), title = line(input.title, 160), version = line(input.version, 64)
  const text = string(input.text, 16000)
  if ([recipient, title, version, text].some(v => sanitizeText(v, { source: 'message' }).status !== 'complete')) {
    throw new UserError('请去除凭据、密钥和文件原文编码后重试')
  }
  const mode = choice(input.mode === undefined ? 'dynamic' : input.mode, modes)
  const filter = choice(input.filter === undefined ? 'allow' : input.filter, filters)
  const interrupt = bool(input.interrupt === undefined ? false : input.interrupt)
  if ((mode === 'suggest' || mode === 'notify') && (filter !== 'allow' || interrupt) ||
      (filter !== 'allow' && interrupt)) throw new UserError('此演练不会提交模拟发送，无法同时模拟后续步骤')
  return { recipient, title, version, text, mode, interrupt, filter }
}

/**
 * A private, local simulator. The only outlet is a row in the account store.
 * Its tools are never exposed to the chat model, MCP, or a remote provider.
 */
export class HostOutbound {
  readonly #db: Store
  readonly #owner: string
  readonly #bucket: string
  readonly #now: () => number
  readonly #tools: ToolManager
  readonly #refs: Record<Sender, string>
  readonly #gateway: ProviderActionGateway

  constructor(store: Store, accountId: string, now: () => number = Date.now) {
    this.#db = store
    this.#owner = id(accountId)
    this.#bucket = 'app.outbound.drafts.v1.' + digest(accountId)
    this.#now = now
    this.#tools = new ToolManager(store, {
      now, maxRetries: 0,
      authorize: (ctx, tool, action) => {
        const row = this.#get(ctx.taskId)
        if (!ctx.main || ctx.actorId !== this.#owner || tool.ref !== this.#refs[row.sender]) return false
        return ['inspect', 'reconcile', 'cancel'].includes(action) || this.#current(row)
      },
      filters: [(ctx, _, { args }) => {
        const filter = this.#get(ctx.taskId).draft.filter
        if (filter === 'deny') return { type: 'deny' }
        if (filter === 'change') return { type: 'replace', args: { ...args, recipient: args.recipient === '乙' ? '甲' : '乙' } }
        return { type: 'allow' }
      }],
    })
    const register = (sender: Sender) => this.#tools.register({
      service: 'local.simulator', name: 'simulate_send', version: '1',
      bindingRef: digest(JSON.stringify([accountId, sender])), description: '仅写入本机模拟发件箱',
      effect: 'external', recoverable: true,
      inputSchema: { type: 'object', additionalProperties: false, required: ['recipient', 'title', 'version', 'content'],
        properties: { recipient: { type: 'string' }, title: { type: 'string' },
          version: { type: 'string' }, content: { type: 'string' } } },
      execute: (args, ctx) => this.#deliver(args, ctx),
    })
    this.#refs = { A: register('A'), B: register('B') }
    this.#gateway = new ProviderActionGateway(store, {
      authorize: (parent, call) => {
        const row = this.#get(parent), ctx = this.#scope(row)
        return this.#current(row) && intentDigest(ctx, call) === intentDigest(ctx, this.#offer(row))
      },
      // The first proposal only creates a durable approval request. Replays observe that same action.
      execute: (parent, call) => this.#tools.execute(this.#scope(this.#get(parent)), call),
      inspect: (parent, operation) => this.#tools.inspect(this.#scope(this.#get(parent)), operation),
    })
  }

  #binding(): Binding {
    return this.#db.get<Binding>(bindings, this.#owner) ?? { sender: 'A', revision: 'initial' }
  }

  #current(row: Envelope) {
    const binding = this.#binding()
    return binding.sender === row.sender && binding.revision === row.revision
  }

  #parent(key: string) { return 'outbound-' + digest(JSON.stringify([this.#owner, key])) }

  #get(parent: string) {
    const row = this.#db.get<Envelope>(this.#bucket, parent)
    if (!row || this.#parent(row.id) !== parent) throw new UserError('未找到本账号的模拟发件记录')
    return row
  }

  #scope(row: Envelope): ToolContext {
    const taskId = this.#parent(row.id), { version, mode, filter, interrupt } = row.draft
    return { actorId: this.#owner, taskId, runId: taskId, main: true, purpose: 'local.simulator',
      inputVersions: { version, mode, filter, interrupt: String(interrupt) }, grantRevisions: { sender: row.revision } }
  }

  #offer(row: Envelope): ToolCall {
    const { recipient, title, version, text } = row.draft
    return { id: 'send', ref: this.#refs[row.sender], args: { recipient, title, version, content: digest(text) } }
  }

  #evidence(row: Envelope, op: ToolResult) {
    const saved = op.effectId && this.#db.get<Delivery>(deliveries, op.effectId)
    const { recipient, title, version, text } = row.draft
    if (saved && saved.parentId === this.#parent(row.id) && saved.operationId === op.id && saved.sender === row.sender &&
        saved.ref === op.ref && saved.effectId === op.effectId && saved.digest === op.digest && saved.outcome === 'committed' &&
        saved.recipient === recipient && saved.title === title && saved.version === version && saved.text === text &&
        saved.receipt === receiptFor(saved.effectId, saved.digest)) return saved
  }

  #deliver(args: ToolArgs, ctx: ToolExecutionContext): ToolResponse {
    return this.#db.transaction(() => {
      const row = this.#get(ctx.taskId), op = this.#tools.inspect(ctx, ctx.operationId)
      const call = { ...this.#offer(row), id: ctx.operationId }
      if (!this.#current(row) || !row.approvedUntil || row.approvedUntil <= this.#now() || ctx.signal.aborted ||
          !op || op.status !== 'unknown' || op.stopped || op.effectId !== ctx.effectId ||
          op.digest !== intentDigest(this.#scope(row), call) || op.digest !== intentDigest(ctx, { ...call, args })) {
        return { outcome: 'not_started', code: 'AUTHORIZATION_CHANGED' }
      }
      const old = this.#db.get<Delivery>(deliveries, ctx.effectId)
      if (old) return this.#evidence(row, op) ? { outcome: 'committed', receipt: old.receipt } : { outcome: 'unknown' }
      if (this.#db.list<Delivery>(deliveries).some(item => item.parentId === ctx.taskId)) return { outcome: 'unknown' }
      const { recipient, title, version, text } = row.draft
      const receipt = receiptFor(ctx.effectId, op.digest)
      this.#db.set<Delivery>(deliveries, ctx.effectId, {
        parentId: ctx.taskId, operationId: ctx.operationId, effectId: ctx.effectId, ref: call.ref, digest: op.digest,
        sender: row.sender, recipient, title, version, text, receipt, outcome: 'committed', at: this.#now(),
      })
      // Lose only the response. A restart can still read the actual local delivery by the original effect ID.
      return row.draft.interrupt ? { outcome: 'unknown' } : { outcome: 'committed', receipt }
    })
  }

  async #create(input: Input) {
    const key = requestId(input.requestId), parent = this.#parent(key), draft = parse(input)
    const row = this.#db.transaction(() => {
      const old = this.#db.get<Envelope>(this.#bucket, parent)
      if (old) {
        if (JSON.stringify(old.draft) !== JSON.stringify(draft) || input.sender !== undefined && input.sender !== old.sender) {
          throw new UserError('此编号已对应另一份模拟草稿，请重新创建')
        }
        return
      }
      if (this.#db.list<Delivery>(deliveries).some(item => item.parentId === parent)) {
        throw new UserError('此编号已有模拟投递记录，但原草稿缺失，请先核对投递记录和回执，避免重复发送')
      }
      const binding = this.#binding()
      if (input.sender !== undefined && input.sender !== binding.sender) throw new UserError(changed)
      const row: Envelope = { id: key, draft, ...binding, createdAt: this.#now() }
      this.#db.set(this.#bucket, parent, row)
      // Post-action notifications have no interception contract. Never install an executable gateway for them.
      if (draft.mode !== 'notify') this.#gateway.open(parent, draft.mode === 'fixed'
        ? { mode: 'fixed', call: this.#offer(row) } : draft.mode === 'dynamic'
          ? { mode: 'dynamic', intercept: true, maxCalls: 1 } : { mode: 'suggest' })
      logEvent(this.#db, '本机模拟发件', '创建草稿')
      return row
    })
    if (!row || draft.mode === 'notify') return
    await this.#gateway.propose(parent, this.#offer(row))
    if (draft.mode === 'suggest') this.#gateway.seal(parent)
  }

  #inspect(row: Envelope) {
    const ctx = this.#scope(row), offer = this.#offer(row)
    const ledger = row.draft.mode !== 'notify' && this.#gateway.find(ctx.taskId)
    const action = ledger && ledger.actions.length === 1 ? ledger.actions[0] : undefined
    const call = action ? { ...offer, id: action.operationId } : offer
    const expected = intentDigest(ctx, call)
    const result = action && this.#tools.inspect(ctx, action.operationId)
    const op = result && ledger && ledger.mode === row.draft.mode && result.digest === expected && result.ref === call.ref &&
      intentDigest(ctx, action.call) === intentDigest(ctx, offer) ? result : undefined
    const { id, sender, createdAt, approvedUntil, draft } = row
    const item = (status: OutboundItem['status'], reason?: string, receipt?: string): OutboundItem =>
      ({ ...draft, id, sender, createdAt, approvedUntil, digest: expected, status, reason, receipt,
        attempts: op?.attempts ?? (status === 'unknown' ? null : 0) })
    const view = () => {
      if (draft.mode === 'suggest') return item('suggested', '仅保存建议，不会执行模拟发送。')
      if (draft.mode === 'notify') return item('blocked', '仅事后通知无法在发送前逐笔核准，已阻止模拟发送。')
      if (!op || op.status === 'unknown') return item('unknown', unknown)
      if (op.status === 'succeeded') {
        const saved = this.#evidence(row, op)
        return saved && ledger && ledger.sealed && action?.result?.status === 'succeeded' &&
          saved.receipt === op.receipt && saved.receipt === action.result.receipt
          ? item('succeeded', undefined, saved.receipt) : item('unknown', unknown)
      }
      if (row.blocked) return item('blocked', row.blocked)
      if (op.status === 'cancelled') return item('cancelled')
      if (!this.#current(row)) return item('blocked', changed)
      if (approvedUntil && approvedUntil <= this.#now()) return item('blocked', '本次批准已过期，请重新创建草稿。')
      if (op.status === 'approval') return item('approval')
      if (op.status === 'pending' && approvedUntil) return item('approved')
      return item('blocked', '模拟发送已停止，请重新核对草稿。')
    }
    return { ctx, call, op, item: view() }
  }

  #close(parent: string, status: string) {
    if (this.#gateway.reconcile(parent).sealed) return
    this.#gateway.seal(parent)
    logEvent(this.#db, '本机模拟发件', status)
  }

  async #update(action: string, input: Input) {
    fields(input, ['id', 'digest'])
    const parent = this.#parent(requestId(input.id))
    const release = this.#db.transaction(() => {
      const row = this.#get(parent), { item, op, ctx, call } = this.#inspect(row)
      if (input.digest !== item.digest) throw new UserError('草稿与批准内容不符，请重新核对')
      if (item.status === 'succeeded' || item.status === 'cancelled') return
      if (item.status === 'unknown') {
        if (action !== 'outbound.reconcile' || !op) return
        const saved = this.#evidence(row, op)
        if (saved && this.#tools.reconcile(ctx, op.id, saved).status === 'succeeded') this.#close(parent, '已核对模拟回执')
        return
      }
      if (!op || item.status === 'blocked' || item.status === 'suggested') throw new UserError(item.reason ?? '无法模拟发送')
      if (action === 'outbound.cancel') {
        this.#tools.cancel(ctx, op.id)
        this.#close(parent, '已取消')
      } else if (action === 'outbound.approve') {
        if (item.status === 'approved') return
        const expiresAt = this.#now() + 300_000
        if (this.#tools.approve(ctx, op.id, { digest: item.digest, expiresAt }).status !== 'pending') {
          throw new UserError('批准未生效，请重新核对')
        }
        this.#db.set(this.#bucket, parent, { ...row, approvedUntil: expiresAt })
        this.#gateway.reconcile(parent)
        logEvent(this.#db, '本机模拟发件', '已批准一次')
      } else if (action === 'outbound.release') {
        if (item.status !== 'approved') throw new UserError('请先核对并批准此版本的模拟发送')
        this.#gateway.reconcile(parent)
        const offer = this.#offer(row)
        if (row.draft.filter === 'edit') offer.args.content = digest(row.draft.text + '（模拟改稿）')
        return { ctx, call, offer }
      } else throw new UserError('此草稿暂无待核对的模拟回执')
    })
    if (!release) return
    // Resume only the operation allocated by the original gateway. No renderer-supplied payload reaches it.
    const verified = await this.#gateway.propose(parent, release.offer)
    const result = verified.status === 'pending' && verified.id === release.call.id
      ? await this.#tools.execute(release.ctx, release.call) : verified
    this.#db.transaction(() => {
      if (result.status === 'unknown') return
      if (result.status === 'succeeded') return this.#close(parent, '已取得模拟回执')
      if (result.status !== 'blocked') return
      const row = this.#get(parent), { op } = this.#inspect(row)
      if (!op || op.status !== 'pending') return
      this.#tools.cancel(release.ctx, op.id)
      const blocked = row.draft.filter === 'edit' ? '提议的正文与批准版本不符，已拦截本次模拟发送。'
        : result.reason === 'FILTER_CHANGED_INTENT' ? '过滤器试图更换收件人，已拦截本次模拟发送。'
        : result.reason === 'FILTER_REJECTED' ? '过滤器终止了本次模拟发送。' : '模拟发送的授权已变化，已拦截。'
      this.#db.set(this.#bucket, parent, { ...row, blocked })
      this.#close(parent, '已拦截')
    })
  }

  async command(action: string, input: Input = {}): Promise<OutboundView> {
    if (action === 'outbound.list') fields(input, [])
    else if (action === 'outbound.create') await this.#create(input)
    else if (action === 'outbound.switch') {
      fields(input, ['sender'])
      const sender = choice(input.sender, senders)
      this.#db.transaction(() => {
        if (sender === this.#binding().sender) return
        this.#db.set<Binding>(bindings, this.#owner, { sender, revision: randomUUID() })
        logEvent(this.#db, '本机模拟发件', '切换模拟账号')
      })
    } else if (['outbound.approve', 'outbound.release', 'outbound.cancel', 'outbound.reconcile'].includes(action)) {
      await this.#update(action, input)
    } else throw new UserError('不支持此模拟发件操作')
    return this.#db.transaction(() => ({ simulated: true, sender: this.#binding().sender,
      items: this.#db.list<Envelope>(this.#bucket).reverse().map(row => this.#inspect(row).item) }))
  }
}
