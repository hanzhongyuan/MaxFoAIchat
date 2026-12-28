import type { Store } from '../kernel/store/index.ts'
import type { Input, ModelSettings, Settings } from '../shared/api.ts'
import { choice, digest, string } from './config.ts'
import { UserError } from './http.ts'
import { modelFor } from './prompts.ts'

type Selection = Pick<ModelSettings, 'model' | 'effort'>
interface Binding extends Selection { endpoint: string; provider?: ModelSettings['provider']; profileId?: string; connectionId?:string }
const bucket = 'app.taskModels'
const pending = 'app.taskModels.confirm'
const fields = ['conversationId', 'taskId', 'requestId', 'confirmed', 'model', 'effort', 'clear']

/** Local to this account. The same plan step id is valid in multiple projects. */
export class TaskModels {
  readonly #db: Store
  readonly #account: string

  constructor(db: Store, account: string) {
    this.#db = db
    this.#account = account
  }

  key(scopeId: string, taskId: string, shared = true) {
    return digest(JSON.stringify(['task', this.#account, scopeId, taskId, shared]))
  }

  get(scopeId: string, taskId: string): Selection | undefined {
    const row = this.#db.get<Binding>(bucket, this.key(scopeId, taskId))
    if (row) return { model: row.model, effort: row.effort }
  }

  /** Clear a former assignee's override. A pending handoff stays locked until the user chooses. */
  clearAssignment(scopeId: string, taskId: string) {
    this.#db.delete(bucket, this.key(scopeId, taskId))
  }

  inheritAssignment(scopeId: string, previousTaskId: string, nextTaskId: string) {
    const from = this.key(scopeId, previousTaskId)
    const to = this.key(scopeId, nextTaskId)
    if (from === to) return
    const row = this.#db.get<Binding>(bucket, from)
    this.clearAssignment(scopeId, nextTaskId)
    if (row) this.#db.set(bucket, to, row)
    if (this.#db.get<boolean>(pending, from)) this.#db.set(pending, to, true)
  }

  revision(scopeId: string, taskId: string, settings: Settings): string | undefined {
    try {
      return this.resolve(settings, this.key(scopeId, taskId)).revision
    } catch (error) {
      if (error instanceof UserError) return undefined
      throw error
    }
  }

  /** A handoff never conveys a model name, endpoint or consent to fall back. */
  restore(scopeId: string, taskId: string, expected: string | undefined, reassigned: boolean, settings: Settings) {
    if (reassigned) this.clearAssignment(scopeId, taskId)
    if (!expected || this.revision(scopeId, taskId, settings) !== expected) {
      this.#db.set(pending, this.key(scopeId, taskId), true)
    }
  }

  needsSelection(scopeId: string, taskId: string, settings: Settings) {
    const key = this.key(scopeId, taskId)
    return !!this.#db.get<boolean>(pending, key) ||
      (!!this.#db.get<Binding>(bucket, key) && !this.revision(scopeId, taskId, settings))
  }

  set(scopeId: string, taskId: string, input: Input, settings: Settings) {
    if (string(input.conversationId, 192) !== scopeId || string(input.taskId, 192) !== taskId ||
        Object.keys(input).some(field => !fields.includes(field))) {
      throw new UserError('请核对当前项目和任务，只选择本任务的模型与推理强度')
    }
    if (input.confirmed !== true) throw new UserError('请确认用所选模型与推理强度处理本任务的材料')
    if (settings.model.provider === 'demo' || !settings.model.roles.includes('chat')) {
      throw new UserError('请先在设置中启用 API、本机模型或 Codex 并授权日常对话岗位')
    }
    const key = this.key(scopeId, taskId)
    if (input.clear === true && input.model === undefined && input.effort === undefined) {
      if (this.#db.get<boolean>(pending, key)) throw new UserError('接管后请明确选择本任务的模型与推理强度')
      this.clearAssignment(scopeId, taskId)
      return
    }
    if (input.clear !== undefined) throw new UserError('请单独选择清除或更换任务模型')
    const model = string(input.model).trim()
    const effort = choice(input.effort, ['default', 'low', 'medium', 'high'] as const)
    const {profileId,connectionId}=settings.model.routes?.chat??{}
    this.#db.set<Binding>(bucket, key, { model, effort, provider: settings.model.provider, endpoint: settings.model.endpoint,
      ...(profileId && {profileId}),...(connectionId&&{connectionId}) })
    this.#db.delete(pending, key)
  }

  /** Used both to prepare a run and to recheck its authority before transmission. */
  resolve(settings: Settings, key?: string) {
    if (key && this.#db.get<boolean>(pending, key)) {
      throw new UserError('接管后请明确选择本任务的模型与推理强度')
    }
    const row = key && this.#db.get<Binding>(bucket, key)
    if (!row) return modelFor(settings, 'chat')
    const current = settings.model
    // Bindings created before multiple providers were supported were always local.
    const profileId=current.routes?.chat?.profileId
    if (current.provider !== (row.provider ?? 'local') || current.endpoint !== row.endpoint ||
        row.connectionId!==current.routes?.chat?.connectionId ||
        (row.profileId!==profileId && (row.profileId!==undefined||!profileId?.startsWith('legacy-')))) {
      throw new UserError('本任务授权的模型服务已变化，请重新确认任务模型或清除单独设置')
    }
    const chat = { model: row.model, effort: row.effort }
    return modelFor({ ...settings, model: { ...current, overrides: { ...current.overrides, chat } } }, 'chat')
  }
}
