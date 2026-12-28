import { isDeepStrictEqual } from 'node:util'
import type { SyncClient } from '../app/sync/index.ts'
import { checkRelayText } from '../app/sync/relay.ts'
import { relayDigest, relayMessage, relayRoute, type RelayWire } from '../cloud/chat/relay-contract.ts'
import type { Collaboration } from '../cloud/chat/types.ts'
import type { Input, Settings } from '../shared/api.ts'
import { bool, digest, id, type Installation } from './config.ts'
import { UserError } from './http.ts'
import type { Delegation } from './partners.ts'
import { generateRelay, relayModel } from './relay-model.ts'
import type { Rooms } from './rooms.ts'

interface Marked { relay?: { version: 1; digest: string } }

export function attachRelayDisclosure(
  data: Marked, input: Input, terms: Delegation, ownerId: string, text: string,
) {
  if (input.relayDisclosure === undefined) return
  const { grantId, materialVersion, modelId, payerId } = terms
  if (ownerId === payerId || input.replyTo || input.attachment ||
      !isDeepStrictEqual(input.relayDisclosure, { grantId, materialVersion, modelId, payerId, text })) {
    throw new UserError('请重新确认付款方、模型、资料版本及本次要披露的完整摘录')
  }
  data.relay = { version: 1, digest: relayDigest(terms, text) }
  checkRelayDisclosure(data, terms, ownerId, text)
}

export function checkRelayDisclosure(data: Marked, terms: Delegation, ownerId: string, text: string) {
  // An older assignment can still be received. It conveys no relay permission.
  if (!Object.hasOwn(data, 'relay')) return
  if (ownerId === terms.payerId || !isDeepStrictEqual(data.relay, { version: 1, digest: relayDigest(terms, text) })) {
    throw new UserError('摘录或协作范围有变化，请重新确认披露')
  }
  try { checkRelayText(text) }
  catch { throw new UserError('请移除敏感字段后重新确认披露的摘录') }
}

interface RelayOptions {
  settings: () => Settings
  modelPort?: Installation['modelPort']
}

/** A payer does not join the task room or run the other person's agent.
 * Only a device that opted into this grant and local model can claim it. */
export class PayerRelays {
  readonly #client: SyncClient
  readonly #rooms: Rooms
  readonly #options: RelayOptions
  readonly #account: string
  readonly #device: string
  readonly #identity: number
  readonly #stop = new AbortController()

  constructor(client: SyncClient, rooms: Rooms, options: RelayOptions) {
    this.#client = client
    this.#rooms = rooms
    this.#options = options
    const session = client.session
    this.#account = session.accountId
    this.#device = session.deviceId
    this.#identity = session.identityVersion
  }

  close() { this.#stop.abort() }

  #grant(grantId: string) {
    if (this.#stop.signal.aborted) return
    const s = this.#client.session
    if (!s.trusted || s.locked || s.deviceId !== this.#device || s.accountId !== this.#account ||
        s.identityVersion !== this.#identity) return
    return this.#rooms.state.collaborations.find(g => g.id === grantId && g.status === 'active' &&
      g.payerId === this.#account && g.ownerId !== g.payerId && g.expiresAt > Date.now() &&
      g.approvals.payment === true && Object.values(g.approvals).every(Boolean))
  }

  #eligible(grantId: string, revision: string, generation?: number) {
    const grant = this.#grant(grantId)
    if (!grant) return
    const approval = this.#approval(grantId)
    if (approval.blocked || (generation !== undefined && approval.generation !== generation)) return
    try {
      if (relayModel(this.#options.settings(), grant.modelId).revision === revision &&
          this.#rooms.state.relayDevices?.some(row => row.grantId === grantId && row.modelRevision === revision)) {
        return grant
      }
    } catch { /* A missing or changed local chat model leaves work unclaimed. */ }
  }

  #approval(grantId: string) {
    const key = digest(JSON.stringify([this.#account, this.#identity, this.#device, grantId]))
    const { generation, blocked } = this.#client.store.get<{ generation: number; blocked: boolean }>(
      'app.relay.approval', key,
    ) ?? { generation: 0, blocked: false }
    return { key, generation, blocked }
  }

  enabled() {
    return (this.#rooms.state.relayDevices ?? []).filter(row => this.#eligible(row.grantId, row.modelRevision))
      .map(row => row.grantId)
  }

  async allow(input: Input) {
    const grantId = id(input.id)
    const allow = bool(input.allow)
    const grant = this.#grant(grantId)
    if (!grant || input.modelId !== grant.modelId || input.materialVersion !== grant.materialVersion) {
      throw new UserError('请核对本次付款授权、资料版本与约定模型')
    }
    // Never accept a device, model configuration or endpoint from the UI.
    const modelRevision = allow ? relayModel(this.#options.settings(), grant.modelId).revision : undefined
    const store = this.#client.store
    const generation = store.transaction(() => {
      const current = this.#approval(grantId)
      if (!allow) store.set('app.relay.approval', current.key, { generation: current.generation + 1, blocked: true })
      return current.generation
    })
    const receipt = await this.#client.call<{ enabled: boolean }>('chat.allowRelay', {
      grantId, allow, ...(modelRevision && { modelRevision }),
    })
    if (receipt.enabled !== allow) throw new UserError('请核对本机代发授权回执')
    if (allow) store.transaction(() => {
      const current = this.#approval(grantId)
      if (current.generation !== generation) throw new UserError('本机代发授权已变更，请重新确认')
      if (current.blocked) store.set('app.relay.approval', current.key, { generation, blocked: false })
    })
  }

  async refresh() {
    const available = (this.#rooms.state.relayDevices ?? []).filter(row => row.ready)
    for (let start = 0; start < available.length && !this.#stop.signal.aborted; start += 4) {
      await Promise.all(available.slice(start, start + 4).map(async row => {
        const grant = this.#eligible(row.grantId, row.modelRevision)
        if (grant) await this.#serve(grant, row.modelRevision)
      }))
    }
  }

  async #serve(grant: Collaboration, modelRevision: string) {
    const client = this.#client
    const command = { grantId: grant.id, modelRevision }
    const signal = this.#stop.signal
    const { generation, blocked } = this.#approval(grant.id)
    if (blocked) return
    const authorized = () => this.#eligible(grant.id, modelRevision, generation)?.modelId === grant.modelId
    // Persist before dispatch. A lost permission receipt never authorizes a
    // second claim, even after a restart. No text goes in this journal.
    const attempt = digest(JSON.stringify([this.#account, this.#identity, this.#device, grant.id]))
    const store = client.store
    const first = store.transaction(() => {
      if (store.get('app.relay.attempt', attempt)) return false
      store.set('app.relay.attempt', attempt, true)
      return true
    })
    if (!first) return
    try {
      const claimed = await client.call<{ claimed: boolean; request?: RelayWire }>('chat.claimRelay', command)
      if (claimed.claimed === false) {
        // An explicit refusal proves there was no release to this device.
        // A later fresh approval may cover the still-unclaimed operation.
        store.delete('app.relay.attempt', attempt)
        return
      }
      if (claimed.claimed !== true) throw new Error('RELAY_UNCONFIRMED')
      const request = claimed.request
      if (!authorized() || !request || !isDeepStrictEqual(request.route,
        relayRoute(grant, request.route.clientId, request.route.revision))) throw new Error('RELAY_STALE')
      const prompt = await client.openRelay(request, 'request')
      const check = await client.call<{ valid: boolean }>('chat.checkRelay', command)
      if (check.valid !== true || !authorized()) throw new Error('RELAY_STALE')
      const text = await generateRelay({
        ...this.#options, store, signal, authorized, prompt, revision: modelRevision, modelId: grant.modelId,
        requestId: relayMessage(request.route, 'request').id,
      })
      if (!authorized()) throw new Error('RELAY_STALE')
      const answer = await client.sealRelay(request.route, 'answer', text)
      if (!authorized()) throw new Error('RELAY_STALE')
      const receipt = await client.call<{ completed: boolean }>('chat.completeRelay', { ...command, answer })
      if (receipt.completed !== true) throw new Error('RELAY_UNCONFIRMED')
    } catch {
      // This cannot replace a committed answer. If the network is gone the
      // durable claim itself keeps the original operation pending review.
      await client.call('chat.failRelay', command).catch(() => undefined)
    }
  }
}
