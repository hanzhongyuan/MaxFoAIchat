import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { Store } from '../../kernel/store/index.ts'
import { Workspace, digest, safePath, type Candidate } from '../workspace/index.ts'

export interface MaintenanceOptions {
  root: string
  ownerId: string
  /** Host-supplied, exact, repository-relative paths. Never populated by the model. */
  allowedPaths: readonly string[]
  maxFileBytes?: number
  maxEditBytes?: number
}

export interface SourceProposal {
  path: string
  sha256: string
  before: string
  after: string
}

export interface SourcePlan extends SourceProposal {
  id: string
  nextSha256: string
  summary: string
  diff: string
  digest: string
  rollbackOf?: string
}

/** Only the host can supply this second input, after checking the proposed change. */
export interface SourceApproval {
  actorId: string
  digest: string
  evidence: string
  confirmed: boolean
}

export interface SourceReceipt {
  id: string
  path: string
  digest: string
  previousVersion: string
  version: string
  deliveryId: string
  actorId: string
  evidence: string
}

interface Review {
  plan: SourcePlan
  candidateId: string
  original: string
  evidence?: string
  receipt?: SourceReceipt
}

function requireThat(test: unknown, reason: string): asserts test {
  if (!test) throw new Error(reason)
}

function fields(value: unknown, names: string[]): asserts value is Record<string, unknown> {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)), '仅接受 JSON 对象')
  const keys = Reflect.ownKeys(value)
  requireThat(keys.length === names.length && names.every(name => {
    const field = Object.getOwnPropertyDescriptor(value, name)
    return field?.enumerable && 'value' in field
  }), '请求字段与许可的结构不符')
}

function sourcePath(path: string) {
  requireThat(safePath(path) === path && /^(?:src|tests|ui|scripts\/review)\/.+\.(?:ts|vue)$/.test(path) &&
    !path.split('/').some(part => part.startsWith('.') || /^(?:node_modules|vendor|dist)$/i.test(part)),
  '只允许指定源码目录内的 TypeScript 或 Vue 文件')
  return path
}

function sourceText(input: unknown): asserts input is string {
  requireThat(typeof input === 'string' && !/[\0\ud800-\udfff]/u.test(input), '只允许有效的 UTF-8 文本')
}

/** A line-oriented unified hunk, preserving CRLF, BOM and the final-newline distinction. */
function difference(path: string, original: string, updated: string) {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const a = lines(original)
  const b = lines(updated)
  let first = 0
  let suffix = 0
  while (first < a.length && first < b.length && a[first] === b[first]) first++
  while (suffix < Math.min(a.length, b.length) - first && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  const start = Math.max(0, first - 2)
  const end = Math.max(0, suffix - 2)
  const display = (prefix: string, rows: string[]) => rows.map(row =>
    prefix + row + (row.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('')
  return '--- a/' + path + '\n+++ b/' + path + '\n@@ -' + (start + 1) + ',' + (a.length - start - end) +
    ' +' + (start + 1) + ',' + (b.length - start - end) + ' @@\n' +
    display(' ', a.slice(start, first)) + display('-', a.slice(first, a.length - suffix)) +
    display('+', b.slice(first, b.length - suffix)) + display(' ', b.slice(b.length - suffix, b.length - end))
}

function bindDigest(project: string, plan: Omit<SourcePlan, 'digest'>, candidate: Candidate) {
  return digest(JSON.stringify(['source-review/v1', project, plan.id, plan.path, plan.sha256,
    plan.nextSha256, plan.before, plan.after, plan.summary, plan.diff, plan.rollbackOf,
    candidate.id, candidate.bindingId, candidate.parentIdentity, candidate.baseline]))
}

/** No command execution or general-purpose filesystem endpoint. Only expose read and prepare to a delegated reviewer. */
export class SourceMaintenance {
  readonly #store: Store
  readonly #root: string
  readonly #owner: string
  readonly #project: string
  readonly #allowed: Set<string>
  readonly #maxFile: number
  readonly #maxEdit: number
  readonly #workspace: Workspace

  constructor(store: Store, options: MaintenanceOptions) {
    this.#store = store
    requireThat(typeof options.ownerId === 'string' && options.ownerId.trim(), '缺少源码负责人')
    requireThat(isAbsolute(options.root) && !/^[/\\]{2}/.test(options.root), '请明确选择本地源码根目录')
    this.#root = resolve(options.root)
    this.#owner = options.ownerId
    this.#maxFile = options.maxFileBytes ?? 1024 * 1024
    this.#maxEdit = options.maxEditBytes ?? 64 * 1024
    requireThat([this.#maxFile, this.#maxEdit].every(n => Number.isSafeInteger(n) && n > 0 && n <= 8 * 1024 * 1024),
      '请核对文件与替换范围的字节上限')
    requireThat(Array.isArray(options.allowedPaths) && options.allowedPaths.length, '需要宿主提供文件白名单')
    this.#allowed = new Set(options.allowedPaths.map(sourcePath))
    this.#project = 'maintenance.' + digest(JSON.stringify([this.#owner, this.#root]))
    this.#workspace = this.#open()
  }

  #open(approved?: string) {
    const ws = new Workspace(this.#store, {
      projectId: this.#project, ownerId: this.#owner, maxBytes: this.#maxFile,
      authorize: req => {
        if (req.actorId !== this.#owner) return false
        if (req.action === 'bind') return true
        if (!this.#allowed.has(req.path)) return false
        if (req.action === 'read' || req.action === 'preview' || req.action === 'propose') return true
        return !!approved && req.candidateId === approved && req.operation === 'replace' &&
          ['accept', 'approve', 'commit', 'review'].includes(req.action)
      },
    })
    ws.bind(this.#root, this.#owner)
    return ws
  }

  #allow(path: string) {
    requireThat(this.#allowed.has(path), '文件不在宿主授权白名单内')
    // Resolve the root again on every privileged entry. Never follow a newly redirected root.
    const root = this.#workspace.binding()!
    requireThat(lstatSync(this.#root).isDirectory() && relative(realpathSync.native(this.#root), root.root) === '',
      '源码根目录已改变')
  }

  read(path: string) {
    this.#allow(path)
    const data = this.#workspace.snapshot(path)
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.content)
    sourceText(text)
    requireThat(digest(text) === data.version, '文件编码或内容不一致')
    return { path, sha256: data.version, text }
  }

  prepare(value: unknown): SourcePlan {
    fields(value, ['path', 'sha256', 'before', 'after'])
    const { path, sha256, before, after } = value
    requireThat(typeof path === 'string' && typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256),
      '需提供原文件路径和 SHA-256')
    sourceText(before)
    sourceText(after)
    requireThat(before.length && before !== after, '需提供非空前像并产生实际修改')
    requireThat(Buffer.byteLength(before) <= this.#maxEdit && Buffer.byteLength(after) <= this.#maxEdit,
      '替换范围超过字节上限')
    const source = this.read(path)
    requireThat(source.sha256 === sha256, '文件版本不符，请重新读取')
    const at = source.text.indexOf(before)
    requireThat(at !== -1 && source.text.indexOf(before, at + 1) === -1, '前像必须在原文件中恰好出现一次')
    const updated = source.text.slice(0, at) + after + source.text.slice(at + before.length)
    return this.#stage({ path, sha256, before, after }, source.text, updated)
  }

  #stage(change: SourceProposal, original: string, updated: string, rollback?: SourceReceipt) {
    requireThat((rollback || updated.trim()) && Buffer.byteLength(updated) <= this.#maxFile, '结果为空或超过文件体积上限')
    const id = randomUUID()
    const line = original.slice(0, original.indexOf(change.before)).split('\n').length
    const summary = (rollback ? '恢复原版 ' : '修改 ') + change.path + ' 第 ' + line + ' 行起，' +
      Buffer.byteLength(original) + ' 字节变为 ' + Buffer.byteLength(updated) + ' 字节'
    const proposal = { id, ...change, nextSha256: digest(updated), summary,
      diff: difference(change.path, original, updated), ...(rollback && { rollbackOf: rollback.id }) }
    return this.#store.transaction(() => {
      const candidate = this.#workspace.propose({
        taskId: id, path: change.path, authorId: this.#owner, content: updated,
        expectedVersion: change.sha256, revisionOf: rollback?.deliveryId, reason: summary,
      })
      requireThat(candidate.operation === 'replace' && candidate.version === proposal.nextSha256, '仅允许修改现有源码')
      const plan = { ...proposal, digest: bindDigest(this.#project, proposal, candidate) }
      // Retain the exact preimage independently of both the current file and the proposed replacement.
      this.#store.set<Review>(this.#project, id, { plan, original, candidateId: candidate.id })
      return plan
    })
  }

  #review(id: string) {
    const record = this.#store.get<Review>(this.#project, id)
    requireThat(record && record.plan.id === id, '未找到该审查记录')
    const { candidateId, plan, original } = record
    this.#allow(plan.path)
    requireThat(Buffer.byteLength(original) <= this.#maxFile && (plan.rollbackOf ||
      (Buffer.byteLength(plan.before) <= this.#maxEdit && Buffer.byteLength(plan.after) <= this.#maxEdit)),
    '此提案超出当前审查范围')
    const candidate = this.#workspace.candidate(candidateId)
    requireThat(plan.digest === bindDigest(this.#project, plan, candidate) &&
      candidate.taskId === id && candidate.path === plan.path && candidate.operation === 'replace' &&
      candidate.baseline?.version === plan.sha256 && digest(original) === plan.sha256 &&
      candidate.version === plan.nextSha256 && candidate.bytes <= this.#maxFile, '审查内容发生变化')
    return record
  }

  plan(id: string) { return this.#review(id).plan }

  /** Return inert source bytes for the host to validate in its separately isolated build. */
  preview(id: string) {
    const record = this.#review(id)
    return this.#workspace.preview(record.candidateId).toString('utf8')
  }

  commit(id: string, approval: SourceApproval): SourceReceipt {
    requireThat(!this.#store.inTransaction, '请在事务外提交已核验的源码')
    fields(approval, ['actorId', 'digest', 'evidence', 'confirmed'])
    requireThat(approval.actorId === this.#owner && approval.confirmed === true &&
      typeof approval.evidence === 'string' && approval.evidence.trim() &&
      Buffer.byteLength(approval.evidence) <= 4096, '需由源码负责人独立确认并提供验证依据')
    const record = this.#review(id)
    const { plan, candidateId } = record
    requireThat(approval.digest === plan.digest, '审批摘要不匹配')
    requireThat(!record.evidence || record.evidence === approval.evidence, '请沿用原审批依据核对提交')
    if (record.receipt) return record.receipt
    // The proposal workspace has no authority to approve or install any file.
    const reviewer = this.#open(candidateId)
    if (!record.evidence) {
      this.#store.transaction(() => {
        reviewer.accept(candidateId, this.#owner, approval.evidence)
        reviewer.approve(candidateId, this.#owner)
        record.evidence = approval.evidence
        this.#store.set(this.#project, id, record)
      })
    }
    const delivery = reviewer.commit(candidateId, this.#owner, { requestId: id })
    requireThat(delivery.version === plan.nextSha256 && delivery.priorVersion === plan.sha256 &&
      delivery.path === plan.path, '提交回执与批准版本不符')
    record.receipt = { id, path: plan.path, digest: plan.digest, previousVersion: plan.sha256,
      version: delivery.version, deliveryId: delivery.id, actorId: this.#owner, evidence: approval.evidence }
    this.#store.set(this.#project, id, record)
    return record.receipt
  }

  /** Restoration is itself another visible change, requiring a fresh independent approval. */
  rollbackPlan(id: string) {
    const { plan, receipt, original, candidateId } = this.#review(id)
    requireThat(receipt, '待审提案没有可回退的正式提交')
    const source = this.read(plan.path)
    const delivery = this.#workspace.delivery(receipt.deliveryId)
    const info = lstatSync(join(this.#workspace.binding()!.root, plan.path), { bigint: true })
    requireThat(source.sha256 === plan.nextSha256 && delivery.candidateId === candidateId &&
      delivery.receipt.object === [info.dev, info.ino, info.birthtimeNs].join('/'), '当前文件已变化，不能直接恢复')
    // The replacement text may occur many times, or be empty. Bind the entire verified postimage.
    return this.#stage({ path: plan.path, sha256: source.sha256, before: source.text, after: original },
      source.text, original, receipt)
  }
}
