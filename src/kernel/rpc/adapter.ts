import type { Handler, HostOptions, ServiceFactory } from '../assembly/types.ts'
import { RpcError } from './policy.ts'
import type { BoundIdentity, Fault, RpcService } from './policy.ts'
import type { RpcHost, RpcSupervisor } from './supervisor.ts'

export interface WorkerPin {
  pluginId: string
  bundleDigest: string
  entry: string
  trust: 'trusted' | 'restricted'
}

/**
 * Bind a verified install to the exact plan and assembly activation. The renderer,
 * plugin config and incoming RPC messages cannot choose an entry or trust mode.
 * Complex per-instance lifecycle semantics require a separate wire contract.
 */
export function createRpcAdapter(pool: RpcSupervisor, pins: readonly WorkerPin[],
                                 onFault: (identity: BoundIdentity, fault: Fault) => unknown,
                                 now: () => number = Date.now): NonNullable<HostOptions['isolated']> {
  const installed = pins.map(pin => Object.freeze({ ...pin }))
  return (node, context, plan) => {
    const matches = installed.filter(pin => pin.pluginId === context.plugin && pin.bundleDigest === node.digest)
    if (matches.length !== 1 || node.mode !== 'B' || node.manifest.id !== context.plugin ||
        context.planDigest !== plan.digest || plan.nodes[context.plugin] !== node) {
      throw new RpcError('UNTRUSTED_PACKAGE')
    }
    const { entry, trust } = matches[0]
    const declarations: RpcService[] = []
    const services: Record<string, ServiceFactory> = Object.create(null)
    let host: RpcHost
    for (const provision of node.manifest.provides ?? []) {
      const provider = plan.providers[context.plugin + '#' + provision.name]
      if (provider.lifetime !== 'singleton') throw new RpcError('INCOMPATIBLE')
      const { version, methods } = plan.contracts[provider.contract]
      const handlers: Record<string, Handler> = Object.create(null)
      for (const [method, signature] of Object.entries(methods)) {
        declarations.push({ slot: provider.slot, method, version, effect: signature.effect ?? 'pure' })
        handlers[method] = (input, call) => {
          if (call.activationId !== context.activationId || context.signal.aborted ||
              call.partitionId !== context.partitionId || call.planRev !== context.planRev ||
              !host.status.ready) throw new RpcError('STALE_HANDLE')
          const timeoutMs = Math.min(30_000, Math.floor(call.deadline - now()))
          if (timeoutMs < 1) throw new RpcError('DEADLINE_EXCEEDED')
          return host.invoke(provider.slot, method, input, {
            operationId: call.operationId, attempt: call.attempt, signal: call.signal, timeoutMs
          })
        }
      }
      services[provision.name] = () => handlers
    }
    host = pool.bind({
      pluginId: context.plugin, profileId: plan.profileId, partitionId: context.partitionId,
      activationId: context.activationId, planDigest: plan.digest, services: declarations,
      entry, trust, onFault
    })
    context.defer(() => host.close())
    return {
      services,
      start: () => host.start(30_000, context.signal),
      ready: () => host.status.ready,
      pause: () => host.pause(),
      resume: () => host.resume(),
      stop: () => host.close()
    }
  }
}
