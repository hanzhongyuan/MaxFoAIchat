import { AssemblyHost } from './host.ts'
import { check, digest } from './validation.ts'
import type { AssemblySpec, Builtin, Bundle, Contract, Handler, HostOptions, Loader, Manifest,
  Method, Selection } from './types.ts'

export type * from './types.ts'
export { AssemblyError } from './validation.ts'
export { preflight, affectedBy } from './plan.ts'
export { AssemblyHost } from './host.ts'
export type { ServiceHandle } from './host.ts'
export { watchHost, answerHostHeartbeat } from './watchdog.ts'
export type { HostFence, WatchOptions, HostWatch } from './watchdog.ts'
export { PackageCatalog, packageBytes } from './catalog.ts'
export type { PackageManifest, PackageEnvelope, PackageReference, Publisher } from './catalog.ts'
export { Publication, verifyExamples } from './publication.ts'
export type { Pointer, Proposal, Phase, Migration, SwitchOptions } from './publication.ts'

export interface BuiltinOptions extends HostOptions {
  profileId?: string
  planRev?: number
  scopes?: AssemblySpec['scopes']
}

/** Convenience adapter only for implementations shipped inside the trusted host.
 * An external plugin must instead pass the catalog verification and trust checks. */
export function createAssembly(items: readonly Builtin[], options: BuiltinOptions = {}): AssemblyHost {
  const contracts: Contract[] = []
  const bundles: Bundle[] = []
  const plugins: Record<string, Selection> = Object.create(null)
  const loaders: Record<string, Loader> = Object.create(null)
  for (const item of items) {
    const id = item.id
    const version = item.version ?? '1.0.0'
    check(!loaders[id], 'PACKAGE_CONFLICT', id)
    const handlers: Record<string, Handler> = Object.create(null)
    const methods: Record<string, Method> = Object.create(null)
    for (const [name, definition] of Object.entries(item.methods)) {
      const {handle, ...method} = definition
      check(typeof handle === 'function', 'INVALID_MANIFEST')
      methods[name] = method
      handlers[name] = handle
    }
    const contract: Contract = {id, version, kind: 'single', methods}
    contracts.push(contract)
    const manifest: Manifest = {
      id, version, modes: ['A'], requires: item.requires ?? [], permissions: item.permissions ?? [],
      provides: [{name: 'main', contract: id + '@' + version, lifetime: item.lifetime ?? 'singleton', exportToChildren: true}]
    }
    // This is a dependency lock digest for a built-in. It does not prove package provenance.
    bundles.push({bundle: id, publisher: id, version, digest: digest({contract, manifest}), plugins: [manifest]})
    plugins[id] = {enabled: true, mode: 'A', start: item.start ?? 'auto', phase: 2}
    const { initialize, ready, dispose } = item
    loaders[id] = context => ({
      services: { main: () => handlers },
      initialize: () => initialize?.(context), ready, dispose
    })
  }
  const spec: AssemblySpec = {profileId: options.profileId ?? 'local', planRev: options.planRev ?? 1,
    bundles, contracts, plugins, scopes: options.scopes ?? {}}
  return new AssemblyHost(spec, loaders, {
    ...options, trust: options.trust ?? ((_, plugin, mode) => mode === 'A' && Object.hasOwn(loaders, plugin.id))
  })
}
