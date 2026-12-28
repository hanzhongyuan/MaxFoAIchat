import {open, seal} from '../app/sync/envelope.ts'
import {endpoint} from '../harness/model/codec.ts'
import type {Store} from '../kernel/store/index.ts'
import type {ModelSettings} from '../shared/api.ts'
import {digest, validateModelEndpoint, type Installation} from './config.ts'
import {UserError} from './http.ts'
import {codexCompletion} from './local-codex.ts'

const bindings = 'app.device.model-bindings'
const keyId = (install: Installation, accountId: string) => digest(JSON.stringify([accountId, install.deviceId]))

// One local slot per device/account. The authenticated scope also binds the
// service type and full API base path, including a provider's deployment prefix.
function context(install: Installation, accountId: string, model: ModelSettings) {
  const url = validateModelEndpoint(model.provider, model.endpoint)
  return ['maxfo.model-binding.1', accountId, install.deviceId, model.provider, url.href.replace(/\/+$/, '')]
}

function validKey(key: unknown): key is string {
  return typeof key === 'string' && /^[\x21-\x7e]{1,8192}$/.test(key)
}

function binding(store: Store, install: Installation, accountId: string, model: ModelSettings) {
  try {
    const value = store.get<string>(bindings, keyId(install, accountId))
    if (value) return open<unknown>(install.master, context(install, accountId, model), value)
  } catch { /* A missing, unreadable or mismatched binding requires setup again. */ }
  return undefined
}

export function hasModelBinding(store: Store, install: Installation, accountId: string, model: ModelSettings): boolean {
  if (typeof model?.model !== 'string' || !model.model.trim() ||
      !Array.isArray(model.roles) || !model.roles.includes('chat')) return false
  switch (model.provider) {
    case 'api': return validKey(binding(store, install, accountId, model))
    case 'codex': return binding(store, install, accountId, model) === true
    case 'local':
      try { validateModelEndpoint('local', model.endpoint); return true } catch { return false }
    default: return false
  }
}

/** Synchronous so the host can commit the public settings and this private record together. */
export function saveModelBinding(store: Store, install: Installation, accountId: string,
  model: ModelSettings, apiKey?: string): void {
  const id = keyId(install, accountId)
  const scope = context(install, accountId, model)
  let value: string | true | undefined
  if (model.provider === 'codex') value = true
  if (model.provider === 'api') {
    const supplied = apiKey === undefined || apiKey === '' ? binding(store, install, accountId, model) : apiKey
    if (!validKey(supplied)) throw new UserError('请填写当前服务的 API 密钥，密钥中不能包含空格或换行')
    value = supplied
  }
  try {
    if (value === undefined) store.delete(bindings, id)
    else store.set(bindings, id, seal(install.master, scope, value))
  } catch { throw new UserError('模型凭据未能保存在本机，请检查设备存储') }
}

/** Re-read the binding on dispatch. A queued request may outlive a key
 * rotation or a switch to another provider, even at the same URL. */
export function modelConnection(store: Store, install: Installation, accountId: string,
  current: () => ModelSettings): NonNullable<Installation['modelPort']> {
  const injected = install.modelPort
  function credential(ref: string) {
    const model = current()
    if (model.provider !== 'api' || ref !== 'api:' + digest(model.endpoint)) return
    const key = binding(store, install, accountId, model)
    if (validKey(key)) return key
  }
  return {
    ...injected,
    credential,
    async fetch(input, init) {
      init?.signal?.throwIfAborted()
      const model = current()
      const denied = () => new UserError('模型配置已变化，请核对当前服务与授权')
      if (model.provider === 'demo' || !(typeof input === 'string' || input instanceof URL)) throw denied()
      const address = String(input)
      const base = validateModelEndpoint(model.provider, model.endpoint)
      const config = {provider: 'openai-compatible' as const, model: model.model, baseURL: base.href}
      const chat = init?.method === 'POST' && address === endpoint(config, 'chat/completions')
      const vectors = init?.method === 'POST' && address === endpoint(config, 'embeddings')
      const probe = model.provider === 'local' && init?.method === 'GET' && address === endpoint(config, 'models')
      if (!chat && !vectors && !probe) throw denied()
      let headers: Headers
      try { headers = new Headers(init?.headers) } catch { throw denied() }
      const authorization = headers.get('authorization')
      if (model.provider === 'api') {
        const saved = binding(store, install, accountId, model)
        if (!validKey(saved) || authorization !== 'Bearer ' + saved) throw denied()
      } else if (authorization !== null) throw denied()
      const request = {...init, headers, redirect: 'error' as const, credentials: 'omit' as const}
      if (model.provider === 'codex') {
        if (!chat || binding(store, install, accountId, model) !== true) throw denied()
        return codexCompletion(request)
      }
      return (injected?.fetch ?? globalThis.fetch)(address, request)
    },
  }
}
