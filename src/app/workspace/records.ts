import type { Store } from '../../kernel/store/index.ts'
import { capture, digest, locate, verifyRoot } from './paths.ts'
import { ensure, type Binding, type Candidate, type Delivery, type WorkspaceOptions,
  type WorkspaceRequest, type WriteIntent } from './types.ts'

type Action = Omit<WorkspaceRequest, 'ownerId' | 'projectId'>

export function required(id: string): string {
  ensure(typeof id === 'string' && id.trim(), 'invalid', '操作缺少必要标识或依据')
  return id
}

export class Records {
  readonly store: Store
  readonly options: Readonly<WorkspaceOptions>
  readonly now: () => number
  readonly limit: number
  readonly #prefix: string

  constructor(store: Store, options: WorkspaceOptions) {
    this.store = store
    this.options = Object.freeze({ ...options })
    this.now = options.now ?? Date.now
    this.limit = options.maxBytes ?? 32 * 1024 * 1024
    ensure(Number.isSafeInteger(this.limit) && this.limit > 0, 'limit', '文件上限无效')
    this.#prefix = 'app.workspace.' + digest(JSON.stringify([required(options.ownerId), required(options.projectId)])) + '.'
  }

  get<T>(bucket: string, id: string) { return this.store.get<T>(this.#prefix + bucket, id) }
  set<T>(bucket: string, id: string, data: T) { this.store.set(this.#prefix + bucket, id, data) }
  remove(bucket: string, id: string) { return this.store.delete(this.#prefix + bucket, id) }
  list<T>(bucket: string) { return this.store.list<T>(this.#prefix + bucket) }

  guard(request: Action, ownerOnly = false) {
    const { projectId, ownerId, authorize } = this.options
    const owner = required(request.actorId) === ownerId
    ensure((owner || !ownerOnly) && (authorize ? authorize({ ...request, projectId, ownerId }) === true : owner),
      'access', '当前操作未获授权或已暂停')
  }

  outsideTransaction() {
    ensure(!this.store.inTransaction, 'transaction', '文件提交必须在外层事务提交后执行')
  }

  root(id?: string) {
    const binding = this.get<Binding>('settings', 'root')
    ensure(binding && (!id || binding.id === id), 'binding', '需先核实原工作区绑定')
    verifyRoot(binding)
    return binding
  }

  candidate(id: string) {
    const value = this.get<Candidate>('candidate', id)
    ensure(value, 'candidate', '未找到候选版本')
    return value
  }

  /** Compare snapshots inside the transaction that will update them. */
  assertCurrent(c: Candidate, intent?: WriteIntent) {
    ensure(JSON.stringify(this.get('intent', c.id)) === JSON.stringify(intent),
      'pending', '待核对的写入已变化，请核对原操作')
    ensure(JSON.stringify(this.candidate(c.id)) === JSON.stringify(c),
      'stale', '候选、验收或审批已变化')
  }

  delivery(id: string) {
    const value = this.get<Delivery>('delivery', id)
    ensure(value, 'delivery', '未找到正式交付')
    return value
  }

  bytes(c: Candidate): Buffer {
    ensure(c.operation !== 'delete', 'deleted', '本任务已标记删除')
    const data = this.get<string>('content', c.id)
    ensure(typeof data === 'string', 'content', '请补回所选版本')
    const bytes = Buffer.from(data, 'base64')
    ensure(bytes.length === c.bytes && digest(bytes) === c.version, 'content', '版本校验失败')
    return bytes
  }

  authorized(c: Candidate, actorId: string, action: Action['action'], ownerOnly = false) {
    this.guard({ action, actorId, taskId: c.taskId, path: c.path, version: c.version,
      operation: c.operation, candidateId: c.id }, ownerOnly)
  }

  verifySources(c: Candidate) {
    const binding = this.root(c.bindingId)
    for (const source of c.sources) {
      this.guard({ actorId: c.authorId, action: 'read', path: source.path, taskId: c.taskId, version: source.version })
      const current = capture(locate(binding, source.path).full, this.limit)
      ensure(current?.version === source.version, 'source', '来源已更改，请重新核对并验收')
    }
  }

  check(c: Candidate) {
    ensure(!c.supersededBy && !c.deliveryId, 'stale', '候选已替换或已交付')
    ensure(!c.issues.length, 'dispute', '仍有专业分歧，需裁定并重新验收')
    const failures = this.options.check?.(structuredClone(c), c.operation === 'delete' ? null : this.bytes(c))
    ensure(failures === undefined || failures.length === 0, 'checks', '尚有验收条件未满足')
  }
}
