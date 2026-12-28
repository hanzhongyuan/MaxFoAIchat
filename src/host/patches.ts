import { randomUUID } from 'node:crypto'
import { Workspace, WorkspaceError, digest, patchText, safePath, type Candidate, type FileIdentity } from '../app/workspace/index.ts'
import { capture, descriptor, locate, sameFile } from '../app/workspace/paths.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Input } from '../shared/api.ts'
import type { PatchReview, PatchSelection, PatchSummary, TextPatch } from '../shared/patches.ts'
import { id, integer, record, string } from './config.ts'
import { UserError } from './http.ts'
import { coversPatch, patchGrant, preauthorizePatch, revokePatch, type PatchContext } from './patch-grants.ts'

interface Options {
  accountId: string
  workspace: () => string
  authorize: (conversationId: string) => Promise<boolean>
  canRun: (conversationId: string) => boolean
}
interface Context extends PatchContext {
  projectId: string
  allowed: () => boolean
}
interface Selection {
  bucket: string
  path: string
  bindingId: string
  parentIdentity: string
  baseline: FileIdentity
}
interface Entry extends Pick<PatchSummary, 'id' | 'version' | 'path' | 'createdAt'> {
  variants?: string[]
}
type Details = Pick<PatchReview, 'patches' | 'baseText' | 'baseVersion'>

const limit = 512 * 1024
const changed = '原件、目录或工作区已变化，已暂停写入。请重新读取原件、核对修改并验收。'
const fields: Record<string, string[]> = {
  'patch.grant': [],
  'patch.preauthorize': ['workspace', 'directory', 'type', 'operation', 'confirmed'],
  'patch.revoke': ['grantId'],
  'patch.read': ['path'],
  'patch.merge': ['selectionId', 'version', 'patches'],
  'patch.latest': [],
  'patch.list': [],
  'patch.get': ['id', 'version'],
  'patch.accept': ['id', 'version', 'evidence', 'grantId'],
  'patch.approve': ['id', 'version'],
  'patch.commit': ['id', 'version'],
  'patch.reconcile': ['id', 'version'],
}

function decode(content: Buffer) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
    if (!text.includes('\0')) return text
  } catch { /* Do not let a lossy decode change patch offsets. */ }
  throw new UserError('请选择 UTF-8 编码的纯文本文件')
}

function edits(raw: unknown): TextPatch[] {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 8) throw new UserError('请提供 2 至 8 项修改')
  return raw.map(item => {
    const row = record(item)
    const before = string(row.before, limit, true)
    const replacement = string(row.replacement, limit, true)
    if (before === replacement) throw new UserError('每项修改都应与原文不同')
    return { start: integer(row.start), end: integer(row.end), before, replacement }
  })
}

function status(entry: Entry, candidate: Candidate, pending: boolean): PatchSummary['status'] {
  if (entry.variants) return 'conflict'
  if (candidate.deliveryId) return 'delivered'
  if (pending) return 'pending'
  if (candidate.issues.length || candidate.supersededBy) return 'stale'
  if (candidate.approval) return 'approved'
  return candidate.acceptance ? 'accepted' : 'review'
}

/** Local, owner-initiated commands only. The model receives neither selections nor write capabilities. */
export class HostPatches {
  readonly #db: Store
  readonly #options: Options
  readonly #selections = new Map<string, Selection>()

  constructor(db: Store, options: Options) {
    this.#db = db
    this.#options = options
  }

  async command(action: string, input: Input) {
    input = { ...input }
    if (!Object.hasOwn(fields, action) || Object.keys(input).some(key =>
      !['conversationId', 'requestId', ...fields[action]].includes(key))) throw new UserError('请核对文本合并操作及参数')
    const projectId = id(input.conversationId)
    const options = this.#options
    const owner = options.accountId
    const directory = options.workspace()
    const allowed = () => options.workspace() === directory && options.canRun(projectId) === true
    // Desk checks the human owner even for local inspection and revocation.
    const local = action === 'patch.grant' || action === 'patch.revoke'
    if (!local && (!directory || await options.authorize(projectId) !== true || !allowed())) {
      throw new UserError('请先核对本机项目调度资格、交付授权和工作区')
    }
    const ws = new Workspace(this.#db, { ownerId: owner, projectId, maxBytes: limit,
      authorize: request => request.actorId === owner && (local ? request.action === 'approve' : allowed()),
      // A manual commit can never inherit any directory permission.
      check: candidate => action === 'patch.commit' && candidate.approval?.actorId !== owner ? ['approval'] : [] })
    const bucket = 'host.patches.' + digest(JSON.stringify([owner, projectId]))
    const context = { ws, owner, directory, bucket, projectId, allowed }
    try {
      if (action === 'patch.grant') return patchGrant(this.#db, context)
      if (action === 'patch.preauthorize') return preauthorizePatch(this.#db, context, input)
      if (action === 'patch.revoke') return revokePatch(this.#db, context, input)
      if (action === 'patch.read') return this.#read(context, input)
      if (action === 'patch.merge') return await this.#merge(context, input)
      if (action === 'patch.latest' || action === 'patch.list') {
        const entries = this.#db.list<Entry>(bucket).reverse()
        if (action === 'patch.latest') return entries.length ? await this.#review(context, entries[0]) : null
        const pending = new Set(ws.pending().map(item => item.candidateId))
        const bindingId = ws.binding()?.id
        return entries.map(entry => {
          const { id, path, version, createdAt } = entry
          const candidate = ws.candidate(entry.variants?.[0] ?? id)
          const state = status(entry, candidate, pending.has(id))
          const detached = candidate.bindingId !== bindingId && ['review', 'accepted', 'approved'].includes(state)
          return { id, path, version, createdAt, status: detached ? 'stale' : state } satisfies PatchSummary
        })
      }
      const entry = this.#db.get<Entry>(bucket, id(input.id))
      if (!entry || entry.version !== input.version) throw new UserError('请重新选择本项目的合并候选和版本')
      return await this.#review(context, entry, action, input)
    } catch (error) {
      if (error instanceof WorkspaceError) throw new UserError(error.message)
      throw error
    }
  }

  #read({ ws, owner, directory, bucket }: Context, input: Input): PatchSelection {
    const path = safePath(string(input.path, 4096))
    if (!/\.(md|txt)$/i.test(path)) throw new UserError('只支持工作区内已有的 .md 或 .txt 文件')
    const root = ws.bind(directory, owner)
    const snapshot = ws.snapshot(path)
    // A digest alone cannot distinguish two successive objects containing the same text.
    const target = locate(root, path)
    const baseline = descriptor(capture(target.full, limit))
    if (!baseline || baseline.version !== snapshot.version) throw new UserError(changed)
    const text = decode(snapshot.content)
    const selectionId = randomUUID()
    if (this.#selections.size >= 32) this.#selections.delete(this.#selections.keys().next().value!)
    this.#selections.set(selectionId, { path, bucket, bindingId: root.id, parentIdentity: target.parentIdentity, baseline })
    return { path, selectionId, version: baseline.version, text }
  }

  #merge(context: Context, input: Input) {
    const { ws, owner, directory, bucket } = context
    const selectionId = id(input.selectionId)
    const selected = this.#selections.get(selectionId)
    if (!selected || selected.bucket !== bucket || selected.baseline.version !== input.version) {
      throw new UserError('请选择当前项目的原件并核对版本')
    }
    const patches = edits(input.patches)
    const key = digest(JSON.stringify([selectionId, patches]))
    const entry = this.#db.transaction(() => {
      const prior = this.#db.get<string>(bucket + '.merge', key)
      if (prior) return this.#db.get<Entry>(bucket, prior)!
      const { path, baseline, bindingId, parentIdentity } = selected
      if (ws.bind(directory, owner).id !== bindingId) throw new UserError(changed)
      const base = ws.snapshot(path)
      if (base.version !== baseline.version) throw new UserError(changed)
      const taskId = 'local-patch-' + randomUUID()
      const ids = patches.map((patch, i) => {
        const part = ws.patch({ taskId: taskId + '-' + i, authorId: owner, path,
          expectedVersion: base.version, patches: [patch] })
        if (part.bindingId !== bindingId || part.parentIdentity !== parentIdentity ||
          !sameFile(part.baseline, baseline)) throw new UserError(changed)
        return part.id
      })
      let result: Entry
      try {
        const { id, version, createdAt } = ws.merge(ids, owner, taskId)
        if (version === base.version) throw new UserError('合并后内容未改变，请核对修改')
        result = { id, version, path, createdAt }
      } catch (error) {
        if (!(error instanceof WorkspaceError && error.code === 'overlap')) throw error
        // No publication target exists for a conflict. Keep every independent preview.
        result = { id: randomUUID(), version: key, path, createdAt: Date.now(), variants: ids }
      }
      this.#db.set(bucket + '.details', result.id, { patches, baseText: decode(base.content), baseVersion: base.version })
      this.#db.set(bucket, result.id, result)
      this.#db.set(bucket + '.merge', key, result.id)
      return result
    })
    return this.#review(context, entry)
  }

  async #review(context: Context, entry: Entry, action = 'patch.get', input: Input = {}): Promise<PatchReview> {
    const { ws, owner, bucket } = context
    const { id, path, version, createdAt } = entry
    const details = this.#db.get<Details>(bucket + '.details', id)
    if (!details || digest(details.baseText) !== details.baseVersion) throw new UserError('原件记录待核对')
    const summary = { id, path, version, createdAt, ...details }
    if (entry.variants) {
      if (action !== 'patch.get') throw new UserError('修改范围冲突，请重新核对后再合并')
      const variants = entry.variants.map(part => ({
        id: part, version: ws.candidate(part).version, text: decode(ws.preview(part)),
      }))
      return { ...summary, status: 'conflict', text: '', variants, message: '修改范围重叠或插入顺序不明，已分别保留候选，原件未改动。' }
    }
    const candidate = ws.candidate(id)
    if (candidate.id !== id || candidate.projectId !== context.projectId || candidate.path !== path ||
      candidate.authorId !== owner || candidate.operation !== 'replace' || candidate.parents.length < 2 ||
      candidate.version !== version || candidate.baseline?.version !== details.baseVersion ||
      candidate.parents.length !== details.patches.length) throw new UserError('候选与原操作不匹配')
    const bytes = ws.preview(id)
    if (!bytes.equals(patchText(path, Buffer.from(details.baseText), details.patches))) {
      throw new UserError('修改记录与合并结果不一致，请重新核对')
    }
    const pending = () => ws.pending().find(item => item.candidateId === id)
    const before = status(entry, candidate, !!pending())
    const granted = action === 'patch.accept' && Object.hasOwn(input, 'grantId')
    let message: string | undefined
    if (!['pending', 'delivered', 'stale'].includes(before) && !this.#current(context, candidate)) {
      ws.dispute(id, owner, changed)
    } else if (action !== 'patch.get') {
      try {
        if (granted) message = await this.#acceptAndReplace(context, candidate, before, input)
        else this.#advance(context, candidate, before, action, input)
      } catch (error) {
        if (!(error instanceof WorkspaceError)) throw error
        if (['baseline', 'binding', 'directory', 'root-changed'].includes(error.code) && !pending()) ws.dispute(id, owner, changed)
        else if (error.code !== 'pending' || !pending()) throw error
      }
    }
    const live = ws.candidate(id)
    const intent = pending()
    const state = status(entry, live, !!intent)
    let grantId = intent?.grantId
    if (live.deliveryId) {
      const receipt = ws.delivery(live.deliveryId)
      if (receipt.id !== live.deliveryId || receipt.projectId !== context.projectId || receipt.taskId !== live.taskId ||
        receipt.acceptedBy !== owner || receipt.approvedBy !== owner || receipt.evidence !== live.acceptance?.evidence ||
        receipt.operation !== 'replace' || receipt.candidateId !== id || receipt.version !== version || receipt.priorVersion !== details.baseVersion ||
        receipt.path !== path || receipt.receipt.operationId !== live.deliveryId) throw new UserError('交付回执与合并候选不匹配')
      grantId = receipt.grantId
    }
    if (granted && (intent || live.deliveryId) && grantId !== input.grantId) {
      throw new UserError('原操作使用了不同的审批，请核对回执')
    }
    return { ...summary, text: decode(bytes), status: state, evidence: live.acceptance?.evidence, deliveryId: live.deliveryId,
      ...(grantId && { grantId }),
      message: state === 'stale' ? changed : state === 'pending' ? '写入结果待核对，请勿重复提交。' : message }
  }

  async #acceptAndReplace(context: Context, candidate: Candidate, before: PatchSummary['status'], input: Input) {
    const { ws, owner, projectId, allowed } = context
    const grantId = id(input.grantId)
    const evidence = string(input.evidence, 2000).trim()
    // A lost response can recover the original record, but never start a second write.
    if (before === 'pending' || before === 'delivered') {
      if (candidate.acceptance?.evidence !== evidence) throw new UserError('原验收依据已变化，请核对回执')
      return
    }
    if (before === 'stale') throw new UserError(changed)
    if (before !== 'review') throw new UserError('合并稿已验收，请核对当前验收和审批记录')
    const covered = () => coversPatch(this.#db, context, candidate, grantId)
    const accepted = this.#db.transaction(() => {
      if (!covered()) throw new UserError('请核对本群的文本替换授权、直属目录和文件类型')
      if (JSON.stringify(ws.candidate(candidate.id)) !== JSON.stringify(candidate)) throw new UserError('验收或审批已变化')
      return ws.accept(candidate.id, owner, evidence)
    })
    // Acceptance is durable. Recheck the live delivery permission and pin the exact
    // decision across this wait and every workspace publication check.
    if (await this.#options.authorize(projectId) !== true || !allowed()) {
      throw new UserError('已保留验收，交付授权已变化，请重新核对')
    }
    const matches = (row: Candidate) => JSON.stringify(row) === JSON.stringify(accepted)
    if (!matches(ws.candidate(candidate.id))) throw new UserError('验收或审批已变化，请重新核对')
    if (!this.#current(context, accepted)) {
      ws.dispute(candidate.id, owner, changed)
      return
    }
    const stopped = '已保留验收，未替换原件。请核对授权和文件状态后手动批准。'
    if (!covered()) return stopped
    const publisher = new Workspace(this.#db, { ownerId: owner, projectId, maxBytes: limit,
      authorize: request => request.actorId === owner && request.candidateId === candidate.id &&
        request.operation === 'replace' && allowed() && covered(),
      check: row => matches(row) ? [] : ['approval'] })
    try {
      publisher.commit(candidate.id, owner, { requestId: 'local-patch-' + candidate.id, grantId })
    } catch (error) {
      if (error instanceof WorkspaceError && ['approval', 'access', 'write'].includes(error.code) &&
        allowed() && matches(ws.candidate(candidate.id)) && !ws.pending().some(row => row.candidateId === candidate.id)) {
        // A directory swap may first surface as an unavailable grant. Invalidate
        // the acceptance too if the physical baseline is no longer the same.
        if (!this.#current(context, accepted)) ws.dispute(candidate.id, owner, changed)
        return stopped
      }
      throw error
    }
  }

  #advance({ ws, owner, directory }: Context, candidate: Candidate, before: PatchSummary['status'], action: string, input: Input) {
    const { id } = candidate
    if (before === 'stale') throw new UserError(changed)
    if (before === 'pending' && action !== 'patch.reconcile') throw new UserError('请先核对原操作回执')
    if (before === 'delivered') {
      if (action === 'patch.commit' || action === 'patch.reconcile') return
      throw new UserError('该版本已交付')
    }
    switch (action) {
      case 'patch.accept': return ws.accept(id, owner, string(input.evidence, 2000).trim())
      case 'patch.approve': return ws.approve(id, owner)
      case 'patch.commit':
        if (candidate.acceptance?.actorId !== owner) throw new UserError('请先验收合并后的版本')
        if (candidate.approval?.actorId !== owner) throw new UserError('请群主批准覆盖当前原件')
        return ws.commit(id, owner, { requestId: 'local-patch-' + id })
      case 'patch.reconcile':
        if (before !== 'pending') throw new UserError('没有需要核对的写入')
        ws.bind(directory, owner)
        return ws.reconcile(id, owner)
    }
  }

  #current({ ws, owner, directory }: Context, candidate: Candidate) {
    try {
      if (ws.binding()?.id !== candidate.bindingId) return false
      const target = locate(ws.bind(directory, owner), candidate.path)
      return candidate.parentIdentity === target.parentIdentity && sameFile(candidate.baseline, capture(target.full, limit))
    } catch (error) {
      if (error instanceof WorkspaceError && error.code !== 'access') return false
      throw error
    }
  }
}
