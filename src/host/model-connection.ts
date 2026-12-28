import {randomUUID} from 'node:crypto'
import {open, seal} from '../app/sync/envelope.ts'
import {endpoint} from '../harness/model/codec.ts'
import type {Store} from '../kernel/store/index.ts'
import type {ModelSettings} from '../shared/api.ts'
import {activeModelRole, modelSelection, type ModelSelection} from '../shared/model-catalog.ts'
import {digest, validateModelEndpoint, type Installation} from './config.ts'
import {UserError} from './http.ts'
import {codexCompletion} from './local-codex.ts'

const bindings = 'app.device.model-bindings'
const versions = 'app.device.single-model-versions'
const keyId = (install: Installation, accountId: string, profileId?: string) =>
  digest(JSON.stringify([accountId, install.deviceId, ...(profileId ? [profileId] : [])]))

/** Single-service installations have no profile connectionId. The version is
 * random, independent of the credential, and survives migration to a catalog. */
export function singleConnectionVersion(store:Store, install:Installation, accountId:string) {
  return store.get<string>(versions, keyId(install,accountId))
}

// Keep the original slot readable until a user first modifies their list.
// Even two profiles with the same URL can bill different accounts.
function context(install: Installation, accountId: string, model: ModelSelection) {
  const url = validateModelEndpoint(model.provider, model.endpoint)
  return ['maxfo.model-binding.1', accountId, install.deviceId, model.provider, url.href.replace(/\/+$/, ''),
    ...(model.profileId ? [model.profileId] : []), ...(model.connectionId ? [model.connectionId] : [])]
}

export function credentialRef(model:ModelSelection) {
  return 'api:' + digest(model.profileId ? JSON.stringify([model.endpoint,model.profileId,model.connectionId]) : model.endpoint)
}

function validKey(key: unknown): key is string {
  return typeof key === 'string' && /^[\x21-\x7e]{1,8192}$/.test(key)
}

function binding(store: Store, install: Installation, accountId: string, model: ModelSelection) {
  try {
    const value = store.get<string>(bindings, keyId(install, accountId, model.profileId))
    if (value) return open<unknown>(install.master, context(install, accountId, model), value)
  } catch { /* A missing, unreadable or mismatched binding requires setup again. */ }
  return undefined
}

export function hasModelBinding(store: Store, install: Installation, accountId: string, model: ModelSettings): boolean {
  if (typeof model?.model !== 'string' || !model.model.trim() ||
      !Array.isArray(model.roles) || !activeModelRole(model,'chat')) return false
  return hasSelectionBinding(store, install, accountId, modelSelection(model,'chat'))
}

export function hasSelectionBinding(store:Store, install:Installation, accountId:string, model:ModelSelection) {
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
  model: ModelSelection, apiKey?: string): void {
  const id = keyId(install, accountId, model.profileId)
  const scope = context(install, accountId, model)
  let value: string | true | undefined
  if (model.provider === 'codex') value = true
  if (model.provider === 'api') {
    const supplied = apiKey === undefined || apiKey === '' ? binding(store, install, accountId, model) : apiKey
    if (!validKey(supplied)) throw new UserError('请填写当前服务的 API 密钥，密钥中不能包含空格或换行')
    value = supplied
  }
  try {
    store.transaction(() => {
      if (value === undefined) store.delete(bindings, id)
      else store.set(bindings, id, seal(install.master, scope, value))
      if (!model.profileId) store.set(versions, id, randomUUID())
    })
  } catch { throw new UserError('模型凭据未能保存在本机，请检查设备存储') }
}

export function forgetBinding(store:Store, install:Installation, accountId:string, profileId?:string) {
  store.delete(bindings,keyId(install,accountId,profileId))
}

/** Re-seal an existing credential inside the host, without exposing it to the catalog. */
export function migrateBinding(store:Store, install:Installation, accountId:string, model:ModelSelection) {
  if(!model.profileId || !['api','codex'].includes(model.provider))return
  const old=binding(store,install,accountId,{...model,profileId:undefined})
  if(model.provider==='api' ? !validKey(old) : old!==true)throw new UserError('请重新配置原有的模型连接')
  saveModelBinding(store,install,accountId,model,typeof old==='string'?old:undefined)
}

/** Re-read the binding on dispatch. A queued request may outlive a key
 * rotation or a switch to another provider, even at the same URL. */
export function modelConnection(store: Store, install: Installation, accountId: string,
  current: () => ModelSettings): NonNullable<Installation['modelPort']> {
  const injected = install.modelPort
  function active() {
    const model = current()
    const seen = new Set<string>()
    return model.roles.filter(role => activeModelRole(model,role)).map(role => modelSelection(model,role)).filter(selection => {
      const id=selection.profileId ?? ''
      if(seen.has(id)||selection.provider==='demo')return false
      seen.add(id)
      return true
    })
  }
  function credential(ref: string) {
    const model = active().find(item=>item.provider==='api'&&credentialRef(item)===ref)
    if (!model) return
    const key = binding(store, install, accountId, model)
    if (validKey(key)) return key
  }
  return {
    ...injected,
    credential,
    async fetch(input, init, reconnect) {
      init?.signal?.throwIfAborted()
      const denied = () => new UserError('模型配置已变化，请核对当前服务与授权')
      if (!(typeof input === 'string' || input instanceof URL)) throw denied()
      const address = String(input)
      let headers: Headers
      try { headers = new Headers(init?.headers) } catch { throw denied() }
      const authorization = headers.get('authorization')
      const request = {...init, headers, redirect: 'error' as const, credentials: 'omit' as const}
      for (const model of active()) {
        const base = validateModelEndpoint(model.provider, model.endpoint)
        const config = {provider: 'openai-compatible' as const, model: model.model, baseURL: base.href}
        const chat = init?.method === 'POST' && address === endpoint(config, 'chat/completions')
        const vectors = init?.method === 'POST' && address === endpoint(config, 'embeddings')
        const probe = model.provider === 'local' && init?.method === 'GET' && address === endpoint(config, 'models')
        if (!chat && !vectors && !probe) continue
        if (model.provider === 'api') {
          const saved = binding(store, install, accountId, model)
          if (!validKey(saved) || authorization !== 'Bearer ' + saved) continue
        } else if (authorization !== null) continue
        if (model.provider === 'codex') {
          if (!chat || binding(store, install, accountId, model) !== true) continue
          return (injected?.codexCompletion ?? codexCompletion)(request, reconnect)
        }
        if (injected) return injected.fetch(address, request, reconnect)
        return globalThis.fetch(address, request)
      }
      throw denied()
    },
  }
}
