import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { Store } from '../../kernel/store/index.ts'
import { abandonCreate } from './abandon.ts'
import { patchText } from './merge.ts'
import { capture, descriptor, digest, locate, locateRoot, safePath, sameFile } from './paths.ts'
import { previewOriginal, publish, publishBatch, recover, restoreOriginal, validateBase } from './publish.ts'
import { prepare } from './view.ts'
import { Records, required } from './records.ts'
import { backup, restore, send } from './transfer.ts'
import {
  ensure, type AbandonedCreate, type BackupPort, type Binding, type Candidate, type CommitOptions, type Delivery,
  type FileContent, type Grant, type InputManifest, type OriginalRestoration, type Proposal, type RestoreItem, type SendIntent, type Snapshot,
  type TextPatch, type Transfer, type WorkspaceOptions, type WriteIntent,
} from './types.ts'

export * from './types.ts'
export { digest, safePath } from './paths.ts'
export { patchText } from './merge.ts'

function grantDirectory(root: Binding, directory: string) {
  return locate(root, directory === '.' ? 'scope' : directory + '/scope').parentIdentity
}

/** Owner-side service. Keep this object and all raw filesystem paths out of the renderer. */
export class Workspace {
  readonly #r: Records
  readonly #owner: string

  constructor(store: Store, options: WorkspaceOptions) {
    this.#r = new Records(store, options)
    this.#owner = options.ownerId
  }

  binding() { return this.#r.get<Binding>('settings', 'root') }

  bind(directory: string, actorId: string): Binding {
    this.#r.guard({ actorId, action: 'bind', path: '' }, true)
    const existing = this.binding()
    const root = locateRoot(directory)
    if (existing) {
      ensure(existing.root === root.root && existing.identity === root.identity,
        'root-changed', '原工作区或介质已变化，请明确选择重新绑定')
      return existing
    }
    this.#r.set('settings', 'root', root)
    return root
  }

  rebind(directory: string, actorId: string) {
    this.#r.guard({ actorId, action: 'bind', path: '' }, true)
    ensure(!this.pending().length, 'pending', '请先核对未决写入')
    const binding = locateRoot(directory)
    this.#r.set('settings', 'root', binding)
    return binding
  }

  candidate(id: string) { return this.#r.candidate(id) }
  candidates() { return this.#r.list<Candidate>('candidate') }
  delivery(id: string) { return this.#r.delivery(id) }
  deliveries() { return this.#r.list<Delivery>('delivery') }
  pending() { return this.#r.list<WriteIntent>('intent') }

  snapshot(input: string, taskId?: string, actorId = this.#owner): Snapshot {
    const path = safePath(input)
    this.#r.guard({ actorId, action: 'read', taskId, path })
    const root = this.#r.root()
    const local = taskId && this.#r.get<string>('view', JSON.stringify([root.id, taskId, path]))
    if (local) {
      const c = this.candidate(local)
      if (!c.deliveryId) {
        validateBase(this.#r, c)
        return { content: this.preview(local, actorId), version: c.version }
      }
    }
    const original = capture(locate(root, path).full, this.#r.limit)
    ensure(original, 'missing', '未找到原文件')
    this.#r.guard({ actorId, action: 'read', taskId, path, version: original.version })
    return { content: original.content, version: original.version }
  }

  read(path: string, taskId?: string, actorId = this.#owner) {
    return this.snapshot(path, taskId, actorId).content
  }

  prepareInputs(manifest: InputManifest) {
    return prepare(this.#r, this, manifest)
  }

  preview(id: string, actorId = this.#owner) {
    const c = this.candidate(id)
    this.#r.authorized(c, actorId, 'preview')
    return this.#r.bytes(c)
  }

  history(deliveryId: string, actorId = this.#owner) {
    return this.preview(this.delivery(deliveryId).candidateId, actorId)
  }

  propose(input: Proposal) {
    return this.#propose(input)
  }

  #propose(input: Proposal, parents: Candidate[] = [], patches?: TextPatch[]): Candidate {
    const r = this.#r
    const path = safePath(input.path)
    const taskId = required(input.taskId)
    const actorId = required(input.authorId)
    r.guard({ actorId, path, taskId, action: 'propose' })
    const root = r.root()
    const data = input.content
    ensure(data === null || typeof data === 'string' || data instanceof Uint8Array,
      'content', '请提供文本、文件字节或明确的删除标记')
    const bytes = data === null ? null : typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
    ensure(!bytes || bytes.length <= r.limit, 'limit', '候选超过单文件上限')
    const version = bytes === null ? 'deleted' : digest(bytes)
    const type = required(input.type ?? (posix.extname(path).slice(1).toLowerCase() || 'file'))
    const sources = (input.sources ?? []).map(s => ({ path: safePath(s.path), version: required(s.version) }))
    const fingerprint = digest(JSON.stringify([root.id, taskId, actorId, path, version, type,
      input.revisionOf, input.reason, input.expectedVersion === undefined ? '*' : input.expectedVersion,
      sources, parents.map(c => c.id), patches]))
    if (input.requestId !== undefined) {
      const known = r.get<{ fingerprint: string, id: string }>('proposal-request', required(input.requestId))
      if (known) {
        ensure(known.fingerprint === fingerprint, 'request', '操作号已用于另一份候选')
        return r.candidate(known.id)
      }
    }
    const target = locate(root, path)
    const base = capture(target.full, r.limit)
    const baseline = descriptor(base)
    const operation = bytes === null ? 'delete' : base ? 'replace' : 'create'
    ensure(bytes !== null || base, 'missing', '不能删除不存在的文件')
    ensure(input.expectedVersion === undefined || input.expectedVersion === (base?.version ?? null),
      'baseline', '原件版本已变化')
    if (input.revisionOf) {
      const previous = r.delivery(input.revisionOf)
      required(input.reason ?? '')
      if (previous.path === path) {
        ensure(base?.version === previous.version, 'baseline', '待修订文件已被更换')
      }
    }
    for (const parent of parents) {
      ensure(!r.get('intent', parent.id) && !parent.supersededBy && !parent.deliveryId &&
        root.id === parent.bindingId && parent.path === path && parent.parentIdentity === target.parentIdentity &&
        sameFile(parent.baseline, baseline), 'baseline', '原件或待修改的候选已变化')
    }
    const c: Candidate = {
      id: randomUUID(), projectId: r.options.projectId, taskId, authorId: actorId, path, version,
      operation, bytes: bytes?.length ?? 0, bindingId: root.id, parentIdentity: target.parentIdentity,
      type, baseline, sources, revisionOf: input.revisionOf, reason: input.reason,
      parents: parents.map(p => p.id), createdAt: r.now(), issues: [],
    }
    r.authorized(c, actorId, 'propose')
    r.verifySources(c)
    r.store.transaction(() => {
      for (const parent of parents) r.assertCurrent(parent)
      r.set('candidate', c.id, c)
      if (bytes) r.set('content', c.id, bytes.toString('base64'))
      if (patches) r.set('patch', c.id, patches)
      if (input.requestId) r.set('proposal-request', input.requestId, { fingerprint, id: c.id })
      for (const parent of parents) {
        r.set('candidate', parent.id, { ...parent, supersededBy: c.id })
      }
      r.set('view', JSON.stringify([root.id, taskId, path]), c.id)
    })
    return c
  }

  edit(id: string, actorId: string, content: FileContent | null) {
    const old = this.candidate(id)
    ensure(!old.issues.length, 'dispute', '请先由群主裁定分歧')
    return this.#replace(old, actorId, content, old.reason)
  }

  #replace(old: Candidate, authorId: string, content: FileContent | null, reason?: string) {
    const { taskId, path, revisionOf, type, sources } = old
    return this.#propose({ taskId, path, content, authorId, revisionOf, reason, type, sources }, [old])
  }

  patch(input: Omit<Proposal, 'content'> & { patches: TextPatch[] }) {
    const path = safePath(input.path)
    const base = this.snapshot(path, undefined, input.authorId)
    ensure(input.expectedVersion === undefined || input.expectedVersion === base.version,
      'baseline', '补丁不适用于当前版本')
    const content = patchText(path, base.content, input.patches)
    return this.#propose({ ...input, content, expectedVersion: base.version }, [], input.patches)
  }

  merge(ids: string[], actorId: string, taskId?: string) {
    ensure(ids.length > 1 && new Set(ids).size === ids.length, 'merge', '请选择至少两份不同的候选')
    const parents = ids.map(id => this.candidate(id))
    const first = parents[0]
    const patches = parents.flatMap(c => {
      this.#r.authorized(c, actorId, 'preview')
      const edits = this.#r.get<TextPatch[]>('patch', c.id)
      ensure(edits && !c.issues.length && c.path === first.path && c.type === first.type &&
        c.revisionOf === first.revisionOf && sameFile(c.baseline, first.baseline),
      'merge', '缺少同一基线的编辑证据，保留各自候选')
      return edits
    })
    const file = this.snapshot(first.path, undefined, actorId)
    const content = patchText(first.path, file.content, patches)
    return this.#propose({ taskId: taskId ?? first.taskId, path: first.path, type: first.type,
      content, authorId: actorId, revisionOf: first.revisionOf, reason: first.reason,
      expectedVersion: file.version, sources: parents.flatMap(c => c.sources) }, parents, patches)
  }

  dispute(id: string, actorId: string, reason: string) {
    const c = this.candidate(id)
    this.#r.authorized(c, actorId, 'review')
    ensure(!c.deliveryId && !this.#r.get('intent', id) && !c.supersededBy, 'stale', '请核对现有交付状态')
    const issue = { raisedBy: actorId, reason: required(reason), at: this.#r.now() }
    this.#r.store.transaction(() => {
      this.#r.assertCurrent(c)
      c.issues.push(issue)
      delete c.acceptance
      delete c.approval
      this.#r.set('candidate', id, c)
    })
    return c
  }

  resolve(id: string, actorId: string, reason: string, revised: FileContent) {
    const c = this.candidate(id)
    this.#r.authorized(c, actorId, 'review', true)
    ensure(c.issues.length, 'dispute', '没有未决分歧')
    return this.#replace(c, actorId, revised, required(reason))
  }

  accept(id: string, actorId: string, evidence: string) {
    const c = this.candidate(id)
    this.#r.authorized(c, actorId, 'accept')
    ensure(!this.#r.get('intent', id), 'pending', '原提交待核对')
    this.#r.check(c)
    this.#r.verifySources(c)
    validateBase(this.#r, c)
    if (c.acceptance?.actorId === actorId && c.acceptance.evidence === evidence) return c
    const acceptance = { actorId, evidence: required(evidence), at: this.#r.now() }
    this.#r.store.transaction(() => {
      this.#r.assertCurrent(c)
      c.acceptance = acceptance
      delete c.approval
      this.#r.set('candidate', id, c)
    })
    return c
  }

  approve(id: string, actorId: string) {
    const c = this.candidate(id)
    this.#r.authorized(c, actorId, 'approve', true)
    ensure(c.acceptance && !this.#r.get('intent', id), 'acceptance', '需先完成验收并核对提交状态')
    this.#r.check(c)
    validateBase(this.#r, c)
    const approval = c.approval ?? { actorId, at: this.#r.now() }
    this.#r.store.transaction(() => {
      this.#r.assertCurrent(c)
      c.approval = approval
      this.#r.set('candidate', id, c)
    })
    return c
  }

  /** Inspection must never create a binding. When supplied, the configured
   * workspace must still resolve to the same physical directory. */
  grants(actorId: string, workspace?: string) {
    this.#r.guard({ actorId, action: 'approve', path: '' }, true)
    let root = this.binding()
    if (root && workspace !== undefined) {
      try {
        const configured = locateRoot(workspace)
        if (root.root !== configured.root || root.identity !== configured.identity) root = undefined
      } catch { root = undefined }
    }
    return this.#r.list<Grant>('grant').map(grant => {
      let available = false
      if (root && root.id === grant.bindingId) {
        try { available = grantDirectory(root, grant.directory) === grant.directoryIdentity }
        catch { /* Keep an offline grant visible so the owner can revoke it. */ }
      }
      return { ...grant, available }
    })
  }

  preauthorize(input: Pick<Grant, 'directory' | 'type' | 'operation' | 'requireGrantId'>, actorId: string) {
    const directory = input.directory === '' || input.directory === '.' ? '.' : safePath(input.directory)
    this.#r.guard({ actorId, action: 'approve', path: directory, operation: input.operation }, true)
    ensure(input.operation === 'create' || input.operation === 'replace', 'approval', '不能预批准删除')
    const root = this.#r.root()
    const grant: Grant = { id: randomUUID(), type: required(input.type), directory, operation: input.operation,
      directoryIdentity: grantDirectory(root, directory), bindingId: root.id, createdAt: this.#r.now(),
      ...(input.requireGrantId && { requireGrantId: true }) }
    this.#r.set('grant', grant.id, grant)
    return grant
  }

  revoke(id: string, actorId: string) {
    this.#r.guard({ actorId, action: 'approve', path: '' }, true)
    return this.#r.remove('grant', id)
  }

  commit(id: string, actorId: string, options: CommitOptions = {}) {
    return publish(this.#r, id, actorId, options)
  }

  commitBatch(batchId: string, ids: string[], actorId: string, options: { backup?: boolean } = {}) {
    return publishBatch(this.#r, batchId, ids, actorId, options.backup === true)
  }

  reconcile(id: string, actorId: string) {
    return recover(this.#r, id, actorId)
  }

  abandonCreate(id: string, operationId: string, actorId: string, evidence: string) {
    return abandonCreate(this.#r, id, operationId, actorId, evidence)
  }

  abandonedCreate(operationId: string, actorId = this.#owner) {
    const record = this.#r.get<AbandonedCreate>('abandoned-create', required(operationId))
    if (record) this.#r.authorized(this.candidate(record.candidateId), actorId, 'review', true)
    return record
  }

  abandonedRequest(requestId: string, actorId = this.#owner) {
    const operationId = this.#r.get<string>('abandoned-request', required(requestId))
    return operationId ? this.abandonedCreate(operationId, actorId) : undefined
  }

  previewOriginal(id: string, operationId: string, actorId: string, requestId: string) {
    return previewOriginal(this.#r, id, operationId, actorId, requestId)
  }

  originalRestoration(requestId: string, actorId: string) {
    const record = this.#r.get<OriginalRestoration>('restored-original', required(requestId))
    if (!record) return
    const c = this.candidate(record.candidateId)
    this.#r.authorized(c, actorId, 'review', true)
    ensure(record.requestId === requestId && this.#r.get('commit-request', requestId) === c.id &&
      this.#r.get('compensated', record.operationId) === c.id && !c.deliveryId && !this.#r.get('intent', c.id) &&
      record.actorId === actorId && record.bindingId === c.bindingId && this.binding()?.id === c.bindingId &&
      record.projectId === c.projectId && record.path === c.path && record.version === c.version &&
      record.baseVersion === c.baseline?.version,
    'pending', '恢复记录与原操作不一致')
    return record
  }

  restoreOriginal(id: string, operationId: string, actorId: string, requestId?: string) {
    return restoreOriginal(this.#r, id, operationId, actorId, requestId)
  }

  requestBackup(id: string, actorId: string) {
    const d = this.delivery(id)
    this.#r.authorized(this.candidate(d.candidateId), actorId, 'backup', true)
    ensure(d.operation !== 'delete', 'deleted', '没有可备份的版本')
    if (d.backup === 'local') {
      d.backup = 'queued'
      this.#r.set('delivery', id, d)
    }
    return d
  }

  backup(id: string, actorId: string, remote: BackupPort) {
    return backup(this.#r, id, actorId, remote)
  }

  restore(items: RestoreItem[], actorId: string, load: (item: RestoreItem) => Uint8Array | undefined) {
    return restore(this.#r, items, actorId, load)
  }

  approveSend(deliveryId: string, actorId: string, recipient: string, requestId?: string) {
    const d = this.delivery(deliveryId)
    this.#r.guard({ actorId, action: 'send', path: d.path, taskId: d.taskId,
      version: d.version, recipient: required(recipient) }, true)
    ensure(d.operation !== 'delete', 'deleted', '没有可发送的版本')
    const key = requestId === undefined ? JSON.stringify([deliveryId, recipient]) : JSON.stringify([required(requestId)])
    return this.#r.store.transaction(() => {
      const priorId = this.#r.get<string>('send-request', key)
      if (priorId) {
        const prior = this.#r.get<SendIntent>('send', priorId)
        ensure(prior && prior.deliveryId === deliveryId && prior.recipient === recipient &&
          prior.version === d.version, 'send', '外发批准已绑定其他版本或收件人')
        return prior
      }
      const approval: SendIntent = { id: randomUUID(), deliveryId, recipient, version: d.version, status: 'approved' }
      this.#r.set('send', approval.id, approval)
      this.#r.set('send-request', key, approval.id)
      return approval
    })
  }

  send(id: string, actorId: string,
    dispatch: (item: Transfer & { recipient: string, operationId: string }, content: Buffer) => Promise<string>) {
    return send(this.#r, id, actorId, dispatch)
  }

  recordReceipt(id: string, actorId: string, receipt: string) {
    const s = this.#r.get<SendIntent>('send', id)
    ensure(s && s.status !== 'approved', 'send', '没有相关的已发操作')
    const d = this.delivery(s.deliveryId)
    this.#r.guard({ actorId, action: 'review', path: d.path, taskId: d.taskId,
      version: d.version, recipient: s.recipient }, true)
    ensure(!s.receipt || s.receipt === receipt, 'receipt', '回执不符合原操作')
    s.receipt = required(receipt)
    s.status = 'sent'
    this.#r.set('send', id, s)
    return s
  }
}
