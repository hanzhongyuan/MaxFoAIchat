import { randomUUID } from 'node:crypto'
import type { Store } from '../kernel/store/index.ts'
import type { Input, ModelSettings, Settings } from '../shared/api.ts'
import { activeModelRole } from '../shared/model-catalog.ts'
import { choice, digest, efforts, id, string, type Installation } from './config.ts'
import { UserError } from './http.ts'
import { modelCatalog } from './model-catalog.ts'
import { hasModelBinding, modelConnection, singleConnectionVersion } from './model-connection.ts'
import { modelFor } from './prompts.ts'

type Selection = Pick<ModelSettings, 'model' | 'effort'> & {provider?:ModelSettings['provider']; profileId?:string}
interface Binding extends Selection {
  endpoint: string
  connectionId?: string
  singleVersion?: string | null
  /** Only an explicit choice from the saved list can use its own connection. */
  grant?: {id:string; deviceId:string}
}
const bucket = 'app.taskModels'
const pending = 'app.taskModels.confirm'
const fields = ['conversationId', 'taskId', 'requestId', 'confirmed', 'model', 'effort', 'clear', 'profileId', 'catalogRevision']
const changed = () => new UserError('本任务授权的模型服务已变化，请重新确认任务模型或清除单独设置')

/** Local to this account. The same plan step id is valid in multiple projects. */
export class TaskModels {
  readonly #db: Store
  readonly #account: string
  readonly #install?: Installation

  constructor(db: Store, account: string, install?: Installation) {
    this.#db = db
    this.#account = account
    this.#install = install
  }

  key(scopeId: string, taskId: string, shared = true) {
    return digest(JSON.stringify(['task', this.#account, scopeId, taskId, shared]))
  }

  get(scopeId: string, taskId: string): Selection | undefined {
    const key = this.key(scopeId, taskId)
    const row = this.#db.get<Binding>(bucket, key)
    if (row?.grant && (row.grant.deviceId !== this.#install?.deviceId || this.#db.get<boolean>(pending, key))) return
    if (row) return { model: row.model, effort: row.effort,
      ...(row.grant && {profileId:row.profileId, provider:row.provider}) }
  }

  /** Clear a former assignee's override. A pending handoff stays locked until the user chooses. */
  clearAssignment(scopeId: string, taskId: string) {
    const key = this.key(scopeId, taskId)
    if (this.#db.get<Binding>(bucket, key)?.grant) this.#db.set(pending, key, true)
    this.#db.delete(bucket, key)
  }

  inheritAssignment(scopeId: string, previousTaskId: string, nextTaskId: string) {
    const from = this.key(scopeId, previousTaskId)
    const to = this.key(scopeId, nextTaskId)
    if (from === to) return
    const row = this.#db.get<Binding>(bucket, from)
    this.clearAssignment(scopeId, nextTaskId)
    // A new task cannot inherit permission to spend a separately selected connection.
    if (row && !row.grant) this.#db.set(bucket, to, row)
    if (row?.grant || this.#db.get<boolean>(pending, from)) this.#db.set(pending, to, true)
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

  #catalog(settings: Settings) {
    if (!this.#install) throw changed()
    const current = this.#db.get<Settings>('app.settings','current')?.model ?? settings.model
    if (current.provider === 'demo' || !activeModelRole(current, 'chat')) throw changed()
    const catalog = modelCatalog(this.#db, this.#install, this.#account, current)
    return { current, catalog }
  }

  #singleVersion() {
    return this.#install ? singleConnectionVersion(this.#db, this.#install, this.#account) ?? null : undefined
  }

  // Resolve the exact device-local profile again for each use. Do not grant this
  // connection to every role, even temporarily, or borrow a key at the same URL.
  #saved(settings: Settings, row: Binding): ModelSettings {
    if (!this.#install || row.grant?.deviceId !== this.#install.deviceId ||
        settings.model.provider === 'demo' || !activeModelRole(settings.model, 'chat')) throw changed()
    const { current, catalog } = this.#catalog(settings)
    const profile = catalog.profiles.find(p => p.id === row.profileId)
    if (row.singleVersion !== undefined && this.#singleVersion() !== row.singleVersion ||
        !profile || profile.provider === 'demo' || profile.provider !== row.provider ||
        profile.endpoint !== row.endpoint || profile.connectionId !== row.connectionId || profile.model !== row.model) {
      throw changed()
    }
    const { provider, endpoint, model, connectionId } = profile
    // Legacy catalogs retain one key slot until their first explicit edit.
    const selected: ModelSettings = { provider, endpoint, model, effort:row.effort, roles:['chat'],
      ...(current.routes && { routes:{chat:{provider, endpoint, profileId:profile.id, ...(connectionId && {connectionId})}} }) }
    if (!hasModelBinding(this.#db, this.#install, this.#account, selected)) throw changed()
    return selected
  }

  /** A captured port must stop working on revocation, even when the new choice is identical. */
  access(settings: () => Settings, key: string) {
    const grant = this.#db.get<Binding>(bucket, key)?.grant
    if (!grant) return
    if (!this.#install) throw changed()
    const current = () => {
      const row = this.#db.get<Binding>(bucket, key)
      if (!row || row.grant?.id !== grant.id || this.#db.get<boolean>(pending, key)) throw changed()
      return this.#saved(settings(), row)
    }
    return {model:current(), port:modelConnection(this.#db, this.#install, this.#account, current)}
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
    const catalog = input.catalogRevision !== undefined || input.profileId !== undefined || this.#db.get<Binding>(bucket,key)?.grant
      ? this.#catalog(settings).catalog : undefined
    if (catalog && input.catalogRevision !== catalog.revision) {
      throw new UserError('模型列表或岗位已更新，请重新核对本任务的服务、模型和推理强度')
    }
    if (input.clear === true && input.model === undefined && input.effort === undefined && input.profileId === undefined) {
      if (this.#db.get<boolean>(pending, key)) throw new UserError('接管后请明确选择本任务的模型与推理强度')
      // Unlike reassigning a task, this is explicit consent to resume on chat.
      this.#db.delete(bucket, key)
      return
    }
    if (input.clear !== undefined) throw new UserError('请单独选择清除或更换任务模型')
    const model = string(input.model).trim()
    const effort = choice(input.effort, efforts)
    if (input.profileId !== undefined) {
      const profileId = id(input.profileId)
      const profile = catalog?.profiles.find(p => p.id === profileId)
      if (!this.#install || !profile || profile.provider === 'demo' || profile.model !== model) throw changed()
      const { provider, endpoint, connectionId } = profile
      const row: Binding = { model, effort, provider, endpoint, profileId, ...(connectionId && {connectionId}),
        ...(!settings.model.routes && {singleVersion:this.#singleVersion()}),
        grant:{id:randomUUID(), deviceId:this.#install.deviceId} }
      this.#saved(settings, row)
      this.#db.set(bucket, key, row)
      this.#db.delete(pending, key)
      return
    }
    if (settings.model.provider === 'codex' && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(model)) {
      throw new UserError('Codex 模型名称格式不正确，请重新核对')
    }
    const {profileId,connectionId}=settings.model.routes?.chat??{}
    this.#db.set<Binding>(bucket, key, { model, effort, provider: settings.model.provider, endpoint: settings.model.endpoint,
      ...(!profileId && this.#install && {singleVersion:this.#singleVersion()}),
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
    if (row.grant) {
      const config = modelFor({...settings, model:this.#saved(settings, row)}, 'chat')
      // A transfer carries only a digest. Matching the same model or default role
      // on another device is not enough to reuse this task's billing consent.
      return {...config, revision:digest(JSON.stringify([config.revision, key, row.grant.id]))}
    }
    const current = settings.model
    // Bindings created before multiple providers were supported were always local.
    const profileId=current.routes?.chat?.profileId
    if (this.#install && row.profileId === undefined && (row.singleVersion ?? null) !== this.#singleVersion() ||
        current.provider !== (row.provider ?? 'local') || current.endpoint !== row.endpoint ||
        row.connectionId!==current.routes?.chat?.connectionId ||
        (row.profileId!==profileId && (row.profileId!==undefined||!profileId?.startsWith('legacy-')))) {
      throw changed()
    }
    const chat = { model: row.model, effort: row.effort }
    return modelFor({ ...settings, model: { ...current, overrides: { ...current.overrides, chat } } }, 'chat')
  }
}
