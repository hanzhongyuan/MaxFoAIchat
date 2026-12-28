import type { Store } from '../../kernel/store/index.ts'
import type { ProjectService } from './index.ts'
import { fingerprint, requireThat } from './rules.ts'

export interface RemoteRequest {
  id: string
  groupId: string
  taskId: string
  actorId: string
  attempt: number
  capability: string
  version: string
  /** Opaque material/version references resolved only in the owner's workspace. */
  inputs: string[]
  fields: string[]
}

type Value = string | number | boolean | null
export interface RemoteResult {
  id: string
  status: 'waiting' | 'enable-or-reassign' | 'checking' | 'completed'
  output?: Record<string, Value>
}

export interface WorkspaceCapability {
  name: string
  version: string
  fields: string[]
  /** The owner must allow the exact combination of work, materials and returned fields. */
  allows: (request: Readonly<RemoteRequest>) => boolean
  /** Independently installed owner-side implementation. Never obtained from the request. */
  run: (request: Readonly<RemoteRequest>) => Promise<Record<string, Value>> | Record<string, Value>
}

interface RemoteRecord {
  request: RemoteRequest
  result: RemoteResult
}

const bucket = 'app.projects.workspace.requests'

function validate(req: RemoteRequest) {
  const keys = ['id', 'groupId', 'taskId', 'actorId', 'attempt', 'capability', 'version', 'inputs', 'fields']
  requireThat(Object.keys(req).every(key => keys.includes(key)), '仅允许固定字段')
  requireThat(Array.isArray(req.fields) && req.fields.length && Array.isArray(req.inputs) && req.inputs.length,
    '缺少输入引用或返回字段')
  requireThat(Number.isSafeInteger(req.attempt) && req.attempt > 0, '执行代次无效')
  for (const ref of [req.id, req.capability, req.version, ...req.inputs, ...req.fields]) {
    requireThat(typeof ref === 'string' && /^[\p{L}\p{N}_@.#:-]{1,256}$/u.test(ref)
      && !['.', '..', '__proto__', 'prototype', 'constructor'].includes(ref), '需使用允许的能力和材料编号')
  }
  for (const id of [req.groupId, req.actorId, req.taskId]) requireThat(typeof id === 'string' && id, '请求未绑定任务')
}

function select(request: RemoteRequest, output: Record<string, Value>) {
  return Object.fromEntries(request.fields.map(key => {
    const value = output[key]
    requireThat(Object.hasOwn(output, key) && (typeof value === 'string' || typeof value === 'boolean'
      || value === null || (typeof value === 'number' && Number.isFinite(value))), '缺少可返回字段')
    return [key, value]
  }))
}

/** This service sits at the owner's application boundary, after sender authentication. */
export class RemoteWorkspace {
  readonly #store: Store
  readonly #projects: ProjectService
  readonly #online: () => boolean
  readonly #lookup: (name: string, version: string) => WorkspaceCapability | undefined

  constructor(store: Store, projects: ProjectService, options: {
    online: () => boolean
    lookup: (name: string, version: string) => WorkspaceCapability | undefined
  }) {
    this.#store = store
    this.#projects = projects
    this.#online = options.online
    this.#lookup = options.lookup
  }

  #check(request: RemoteRequest) {
    const permit = this.#projects.workPermit(request.groupId, request.taskId, request.actorId, request.attempt)
    requireThat(request.inputs.every(id => permit.materials.includes(id)), '资料超出任务范围')
    const capability = this.#lookup(request.capability, request.version)
    if (!capability || capability.name !== request.capability || capability.version !== request.version) return
    requireThat(request.fields.every(k => capability.fields.includes(k))
      && capability.allows(request) === true, '本次操作或返回字段未授权')
    return capability
  }

  async request(input: RemoteRequest): Promise<RemoteResult> {
    const request = structuredClone(input)
    validate(request)
    const { id } = request
    const claim = this.#store.transaction(() => {
      const previous = this.#store.get<RemoteRecord>(bucket, id)
      requireThat(!previous || fingerprint(previous.request) === fingerprint(request), '操作号绑定的请求已变化')
      const capability = this.#check(request)
      if (previous && ['checking', 'completed'].includes(previous.result.status)) {
        requireThat(capability, '能力已停用，不得发放旧结果')
        return { result: previous.result }
      }
      const result: RemoteResult = { id, status: !this.#online() ? 'waiting' : !capability ? 'enable-or-reassign' : 'checking' }
      this.#store.set(bucket, id, { request, result })
      return { result, run: result.status === 'checking' ? capability : undefined }
    })
    if (!claim.run) return claim.result
    let output: Record<string, Value>
    try {
      output = await claim.run.run(structuredClone(request))
    } catch {
      // An accepted operation may already have taken effect. Do not repeat it on timeout.
      return { id, status: 'checking' }
    }
    return this.reconcile(id, output)
  }

  /** Called by an authenticated workspace receipt handler, including after a restart. */
  reconcile(id: string, output: Record<string, Value>): RemoteResult {
    this.#store.transaction(() => {
      const previous = this.#store.get<RemoteRecord>(bucket, id)
      requireThat(previous && ['checking', 'completed'].includes(previous.result.status), '无已受理的原操作')
      const result: RemoteResult = { id, status: 'completed', output: select(previous.request, output) }
      if (previous.result.status === 'completed') {
        requireThat(fingerprint(result) === fingerprint(previous.result), '回执不一致')
      }
      this.#store.set(bucket, id, { ...previous, result })
    })
    return this.#release(id)
  }

  #release(id: string): RemoteResult {
    const record = this.#store.get<RemoteRecord>(bucket, id)
    requireThat(record && this.#check(record.request), '能力或授权已失效')
    return record.result
  }
}
