import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import { check, digest, namespace, required, unique } from './common.ts'

/** A portable profile is a wish list, never a delegation or a credential. */
export interface AgentTemplate {
  name: string
  role: string
  description?: string
  capabilities?: string[]
}

export interface AgentSettings extends AgentTemplate {
  modelRef?: string
  promptRef?: string
  reasoning?: string
  status?: 'active' | 'disabled' | 'archived'
}

export interface AgentProfile extends AgentSettings {
  id: string
  ownerId: string
  revision: number
  status: NonNullable<AgentSettings['status']>
}

export interface AgentRoute {
  actorId: string
  channel: string
  spaceId: string
  purpose: string
}

export interface AgentLease {
  agentId: string
  generation: number
  deviceId: string
  released: boolean
}

export interface AgentWork extends AgentRoute {
  id: string
  requestId: string
  taskId?: string
  agentId: string
  configRevision: number
  routeRevision: number
  revision: number
  state: 'working' | 'waiting' | 'done' | 'cancelled'
  checkpointRef?: string
  modelOverride?: { modelRef: string; reasoning?: string; revision: number }
}

export interface AgentTicket {
  work: AgentWork
  configuration: AgentProfile
  lease: AgentLease
}

export interface AgentOptions {
  accountId: string
  deviceId: string
  /** Host rechecks scope, authority fence, stops and model permission at every use. */
  authorize?: (ticket: AgentTicket) => boolean
  /** A positive result must come from the current lease authority. */
  allowTakeover?: (previous: AgentLease, targetDeviceId: string, progressRef: string) => boolean
}

interface RouteBinding {
  revision: number
  agentId: string | null
}

function portable(profile: AgentTemplate): AgentTemplate {
  return {
    name: required(profile.name, 'name'),
    role: required(profile.role, 'role'),
    ...(profile.description !== undefined ? { description: String(profile.description) } : {}),
    capabilities: unique(profile.capabilities ?? [], 'capability'),
  }
}

function settings(input: AgentSettings): AgentSettings {
  const result: AgentSettings = portable(input)
  for (const key of ['modelRef', 'promptRef', 'reasoning'] as const) {
    if (input[key] !== undefined) result[key] = required(input[key], key)
  }
  return result
}

function routeOf(route: AgentRoute): AgentRoute {
  return {
    actorId: required(route.actorId, 'actor'),
    channel: required(route.channel, 'channel'),
    spaceId: required(route.spaceId, 'space'),
    purpose: required(route.purpose, 'purpose'),
  }
}

/** Runs inside an authenticated host. Only names and references are persisted here. */
class BuiltinAgentManager {
  readonly #store: Store
  readonly #options: AgentOptions

  constructor(store: Store, options: AgentOptions) {
    required(options.deviceId, 'device')
    required(options.accountId, 'account')
    this.#store = store
    this.#options = { ...options }
  }

  #bucket(kind: string) {
    return namespace(this.#options.accountId, 'agents', kind)
  }

  create(input: AgentSettings & { id?: string }): AgentProfile {
    const id = required(input.id ?? randomUUID(), 'agent')
    return this.#store.transaction(() => {
      check(!this.#store.get(this.#bucket('profiles'), id), 'Agent already exists')
      const profile = this.#save(id, 1, input)
      const lease: AgentLease = { agentId: id, generation: 1, deviceId: this.#options.deviceId, released: false }
      this.#store.set(this.#bucket('leases'), id, lease)
      return profile
    })
  }

  #save(id: string, revision: number, input: AgentSettings) {
    const status = input.status ?? 'active'
    check(['active', 'disabled', 'archived'].includes(status), 'Unknown agent state')
    const profile: AgentProfile = {
      ...settings(input), id, ownerId: this.#options.accountId, revision, status,
    }
    this.#store.set(this.#bucket('history'), JSON.stringify([id, revision]), profile)
    this.#store.set(this.#bucket('profiles'), id, profile)
    return profile
  }

  get(id: string, revision?: number): AgentProfile {
    const profile = revision === undefined
      ? this.#store.get<AgentProfile>(this.#bucket('profiles'), id)
      : this.#store.get<AgentProfile>(this.#bucket('history'), JSON.stringify([id, revision]))
    check(profile, 'Agent unavailable')
    return profile
  }

  list(): AgentProfile[] {
    return this.#store.list<AgentProfile>(this.#bucket('profiles'))
  }

  edit(id: string, expectedRevision: number, changes: Partial<AgentSettings>): AgentProfile {
    return this.#store.transaction(() => {
      const profile = this.get(id)
      check(profile.revision === expectedRevision, 'Agent version changed')
      return this.#save(id, expectedRevision + 1, { ...profile, ...changes })
    })
  }

  template(id: string): AgentTemplate {
    return portable(this.get(id))
  }

  copy(input: AgentTemplate): AgentProfile {
    // Explicit fields prevent arbitrary runtime properties travelling with a copy.
    return this.create({ ...portable(input), status: 'disabled' })
  }

  bind(route: AgentRoute, agentId: string | null, expectedRevision = 0): RouteBinding {
    const key = digest(routeOf(route))
    return this.#store.transaction(() => {
      if (agentId !== null) this.get(agentId)
      const current = this.#store.get<RouteBinding>(this.#bucket('routes'), key)
      check((current?.revision ?? 0) === expectedRevision, 'Stale route')
      const binding = { agentId, revision: expectedRevision + 1 }
      this.#store.set(this.#bucket('routes'), key, binding)
      return binding
    })
  }

  lease(agentId: string) {
    const lease = this.#store.get<AgentLease>(this.#bucket('leases'), agentId)
    check(lease, 'Missing agent lease')
    return lease
  }

  /** No implicit routing by display name. The request keeps its original route revision. */
  wake(input: AgentRoute & { requestId: string; routeRevision: number; taskId?: string }): AgentTicket {
    return this.#store.transaction(() => {
      const route = routeOf(input)
      const binding = this.#store.get<RouteBinding>(this.#bucket('routes'), digest(route))
      check(binding?.agentId && binding.revision === input.routeRevision, 'Stale route')
      const requestId = required(input.requestId, 'request')
      if (input.taskId !== undefined) required(input.taskId, 'task')
      const id = digest([route, requestId])
      const prior = this.#store.get<AgentWork>(this.#bucket('work'), id)
      if (prior) {
        check(prior.taskId === input.taskId && prior.routeRevision === binding.revision, 'Request changed')
        return this.ticket(id)
      }
      const agent = this.get(binding.agentId)
      const work: AgentWork = {
        ...route, id, requestId, taskId: input.taskId, agentId: agent.id, configRevision: agent.revision,
        routeRevision: binding.revision, revision: 1, state: 'working',
      }
      this.#store.set(this.#bucket('work'), id, work)
      return this.ticket(id)
    })
  }

  #modelScope(work: AgentWork) {
    // Work without a task must not share an empty task id with unrelated conversations.
    return work.taskId ? digest([work.agentId, routeOf(work), work.taskId]) : work.id
  }

  ticket(workId: string): AgentTicket {
    const work = this.#store.get<AgentWork>(this.#bucket('work'), workId)
    check(work, 'Work unavailable')
    const route = this.#store.get<RouteBinding>(this.#bucket('routes'), digest(routeOf(work)))
    check(route?.agentId === work.agentId && route.revision === work.routeRevision, 'Stale route')
    check(this.get(work.agentId).status === 'active', 'Agent disabled')
    const lease = this.lease(work.agentId)
    check(!lease.released && lease.deviceId === this.#options.deviceId, 'Stale device')
    const configuration = this.get(work.agentId, work.configRevision)
    work.modelOverride = this.#store.get(this.#bucket('models'), this.#modelScope(work))
    if (work.modelOverride) {
      configuration.modelRef = work.modelOverride.modelRef
      configuration.reasoning = work.modelOverride.reasoning
    }
    const ticket = { work, lease, configuration }
    const authorized = this.#options.authorize?.(structuredClone(ticket)) ?? false
    check(this.#options.authorize ? authorized === true : work.actorId === configuration.ownerId, 'Agent authorization unavailable')
    return ticket
  }

  /** Atomic ownership check and checkpoint. The caller keeps task outcome in the scheduler. */
  advance(ticket: AgentTicket, state: AgentWork['state'], checkpointRef?: string): AgentTicket {
    return this.#store.transaction(() => {
      const current = this.#active(ticket)
      check(['working', 'waiting', 'done', 'cancelled'].includes(state), 'Invalid work state')
      const next = { ...current, revision: current.revision + 1, state }
      if (checkpointRef !== undefined) next.checkpointRef = required(checkpointRef, 'checkpoint')
      this.#store.set(this.#bucket('work'), current.id, next)
      return this.ticket(current.id)
    })
  }

  #active(ticket: AgentTicket) {
    const actual = this.ticket(ticket.work.id)
    check(actual.lease.generation === ticket.lease.generation && actual.work.revision === ticket.work.revision &&
      actual.lease.deviceId === ticket.lease.deviceId &&
      actual.work.modelOverride?.revision === ticket.work.modelOverride?.revision, 'Expired agent ticket')
    check(actual.work.state === 'working' || actual.work.state === 'waiting', 'Work already ended')
    return actual.work
  }

  changeModel(ticket: AgentTicket, modelRef: string, reasoning?: string) {
    return this.#store.transaction(() => {
      const work = this.#active(ticket)
      work.modelOverride = {
        modelRef: required(modelRef, 'model'), revision: (work.modelOverride?.revision ?? 0) + 1,
        ...(reasoning !== undefined ? { reasoning: required(reasoning, 'reasoning') } : {}),
      }
      const key = this.#modelScope(work)
      this.#store.set(this.#bucket('models'), key, work.modelOverride)
      this.#store.set(this.#bucket('modelHistory'), JSON.stringify([key, work.modelOverride.revision]), work.modelOverride)
      work.revision++
      this.#store.set(this.#bucket('work'), work.id, work)
      return this.ticket(work.id)
    })
  }

  pending(agentId: string) {
    this.get(agentId)
    return this.#store.list<AgentWork>(this.#bucket('work')).filter(work =>
      work.agentId === agentId && (work.state === 'waiting' || work.state === 'working'))
      .map(work => {
        work.modelOverride = this.#store.get(this.#bucket('models'), this.#modelScope(work))
        return work
      })
  }

  release(agentId: string, generation: number): AgentLease {
    return this.#store.transaction(() => {
      const lease = this.lease(agentId)
      check(lease.generation === generation && lease.deviceId === this.#options.deviceId, 'Stale device')
      lease.released = true
      this.#store.set(this.#bucket('leases'), agentId, lease)
      return lease
    })
  }

  /** Mirrors a confirmed handoff in the local store. Login or seeing history never calls this. */
  takeover(agentId: string, expectedGeneration: number, progressRef: string) {
    return this.#store.transaction(() => {
      const previous = this.lease(agentId)
      required(progressRef, 'verified progress')
      const deviceId = this.#options.deviceId
      check(previous.generation === expectedGeneration &&
        this.#options.allowTakeover?.(structuredClone(previous), deviceId, progressRef) === true, 'Takeover not authorized')
      const lease: AgentLease = { agentId, deviceId, generation: previous.generation + 1, released: false }
      this.#store.set(this.#bucket('leases'), agentId, lease)
      return { lease, pending: this.pending(agentId) }
    })
  }
}

export type AgentManager = BuiltinAgentManager
export const AgentManager = harnessClass('AgentManager', BuiltinAgentManager, import.meta.url)
