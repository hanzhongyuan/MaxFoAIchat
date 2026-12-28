import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ModelManager } from '../harness/model/index.ts'
import { SqliteStore, type Store } from '../kernel/store/index.ts'
import type { Input, ModelSettings, Settings } from '../shared/api.ts'
import type { ModelCatalog, ModelProfile, ModelTest } from '../shared/model-catalog.ts'
import { id, settings, type Installation } from './config.ts'
import { UserError } from './http.ts'
import { modelCatalog } from './model-catalog.ts'
import { hasModelBinding, modelConnection } from './model-connection.ts'
import { reconnectCounts, reconnectText, type ReconnectObserver } from './model-progress.ts'
import { modelFor } from './prompts.ts'

type Outcome = Pick<ModelTest, 'status' | 'message'>
type Entry = { profile: ModelProfile; state: ModelTest; cancel?: () => void }
const failed = (message: string): Outcome => ({ status: 'failed', message })
const timeout = '等待模型回复超时，未自动重试'
const invalid = '未收到有效回复，请检查服务地址'
const budget = (model: ModelSettings, port: Installation['modelPort']) =>
  Math.min(model.provider === 'codex' ? 180_000 : 45_000, port?.timeoutMs ?? Infinity)

/** Use the regular completion codec, including streaming, with a disposable in-memory journal.
 * Only fixed local messages cross the window boundary, even if the provider echoes a secret. */
export async function probeModel(selected: Settings, port: NonNullable<Installation['modelPort']>,
  signal: AbortSignal, reconnect?: ReconnectObserver): Promise<Outcome> {
  const config = modelFor(selected, 'chat')
  const requestId = randomUUID()
  const journal = new SqliteStore()
  let http: number | undefined
  let transport: AbortSignal | null | undefined
  try {
    const models = new ModelManager(journal, {
      authorize: request => !signal.aborted && request.requestId === requestId && !request.tools?.length,
      credential: port.credential, timeoutMs: budget(selected.model, port),
      async fetch(url, init) {
        transport = init?.signal
        const response = await port.fetch(url, init, reconnect)
        http = response.status
        return response
      },
    })
    const result = await models.complete({
      requestId, workId: requestId, actorId: 'model-test', purpose: 'model.test', config, signal,
      messages: [{role: 'user', content: '请只回复 OK。'}],
      maxContinuations: 0, retryRejected: false, beforeAttempt: (_, kind) => kind === 'initial',
    })
    if (signal.aborted || transport?.aborted) return failed(timeout)
    const [call] = models.attempts(requestId)
    if (call?.issue === 'effort-rejected') return failed('模型不支持已保存的推理强度')
    if (call?.issue === 'model-not-found') return failed('未找到该模型，请核对模型名称和访问权限')
    if (selected.model.provider === 'codex' && http === 502) return failed('请检查本机 Codex 的登录状态、模型和网络')
    if (http === 401 || http === 403) return failed(selected.model.provider === 'local'
      ? '本机服务拒绝访问，请核对免密接口地址和权限' : '请核对 API 密钥和访问权限')
    if (http === 402 || http === 429) return failed('服务额度不足或请求过于频繁')
    if (http === 404) return failed('未找到接口或模型，请核对服务地址和模型名称')
    if (http && http >= 400) return failed('模型服务请求失败（HTTP ' + http + '）')
    if (!http) return failed('未收到响应，请检查网络和模型服务')
    if (call?.finishReason === 'length') return failed('模型回复被截断，未自动续写')
    if (result.kind !== 'answer' || result.callsMade !== 1 || !result.text.trim()) return failed(invalid)
    return {status: 'success', message: '模型已正常回复'}
  } finally { journal.close() }
}

/** Results belong to this desk, never to the shared settings or a conversation. */
export class ModelTests {
  readonly #entries = new Map<string, Entry>()

  start(store: Store, install: Installation, account: string, input: Input) {
    if (Object.keys(input).some(key => key !== 'profileId' && key !== 'revision')) {
      throw new UserError('只能测试已保存的模型，请先保存修改')
    }
    const profileId = id(input.profileId)
    const saved = settings(store, install, account)
    const catalog = modelCatalog(store, install, account, saved.model)
    const profile = catalog.profiles.find(item => item.id === profileId)
    if (!profile || input.revision !== catalog.revision) throw new UserError('模型列表已更新，请刷新后重新选择')
    this.#prune(catalog)
    if (this.#entries.get(profileId)?.state.status === 'running') return
    const waiting: ModelTest = {profileId, status: 'running', message: '正在等待模型回复'}
    const entry: Entry = {profile, state: waiting}
    this.#entries.set(profileId, entry)
    if (profile.provider === 'demo') {
      entry.state = {profileId, status: 'demo', message: '内置演示可用，无需联网', elapsedMs: 0}
      return
    }
    // A private one-profile route selects its own binding even when no role uses it.
    // Pre-catalog accounts still have a single credential slot until their first edit.
    const {provider, endpoint, model, effort, connectionId} = profile
    const selected: ModelSettings = {provider, endpoint, model, effort, roles: ['chat'],
      ...(saved.model.routes && {routes: {chat: {provider, endpoint, profileId, connectionId}}})}
    if (!hasModelBinding(store, install, account, selected)) {
      entry.state = {profileId, ...failed('缺少可用连接，请编辑并重新保存模型'), elapsedMs: 0}
      return
    }
    const controller = new AbortController()
    const port = modelConnection(store, install, account, () => {
      controller.signal.throwIfAborted()
      const latest = settings(store, install, account)
      if (modelCatalog(store, install, account, latest.model).revision !== catalog.revision) {
        throw new UserError('模型配置已变化，请重新测试')
      }
      return selected
    })
    const started = performance.now()
    const reconnect: ReconnectObserver = progress => {
      if (!entry.cancel || controller.signal.aborted) return
      if (progress === undefined) { entry.state = waiting; return }
      const reconnecting = reconnectCounts(progress)
      entry.state = {...waiting, reconnecting, message: reconnectText(reconnecting)}
    }
    const finish = (outcome: Outcome) => {
      if (!entry.cancel) return
      clearTimeout(timer)
      delete entry.cancel
      entry.state = {profileId, ...outcome, elapsedMs: Math.round(performance.now() - started)}
    }
    // Bound the visible wait even for an adapter which fails to settle after abort.
    const timer = setTimeout(() => { controller.abort(); finish(failed(timeout)) }, budget(selected, port)).unref()
    entry.cancel = () => { clearTimeout(timer); delete entry.cancel; controller.abort() }
    void probeModel({...saved, model: selected}, port, controller.signal, reconnect).then(finish, () => finish(failed(invalid)))
  }

  #prune(catalog: ModelCatalog) {
    for (const [profileId, entry] of this.#entries) {
      if (isDeepStrictEqual(entry.profile, catalog.profiles.find(item => item.id === profileId))) continue
      entry.cancel?.()
      this.#entries.delete(profileId)
    }
  }

  project(catalog: ModelCatalog): ModelCatalog {
    this.#prune(catalog)
    const tests = Array.from(this.#entries.values(), entry => structuredClone(entry.state))
    return tests.length ? {...catalog, tests} : catalog
  }

  clear() {
    for (const entry of this.#entries.values()) entry.cancel?.()
    this.#entries.clear()
  }
}
