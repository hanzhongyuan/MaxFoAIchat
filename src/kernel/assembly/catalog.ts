import { createHash, verify } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import semver from 'semver'
import type { Store } from '../store/index.ts'
import type { Bundle, Manifest, Mode } from './types.ts'
import { validateBundle } from './plan.ts'
import { publicationReferences } from './publication.ts'
import { canonical, check, digest, fields, freeze, identifier, isObject, positive, version } from './validation.ts'

/**
 * Local signed imports use flat immutable entries. No installation scripts, archive
 * extraction, filesystem links, implicit version selection or network lookups.
 * The owner supplies an already approved publisher key and namespace policy.
 */
export interface PackageManifest extends Omit<Bundle, 'digest'> {
  format: 1
  validFrom: number
  expiresAt: number
  files: Record<string, {sha256: string, size: number}>
  entries: Record<string, Partial<Record<Mode, string>>>
}
export interface Publisher {
  key: KeyObject
  modes: readonly Mode[]
  minVersion?: string
  revoked?: readonly string[]
}
export interface PackageEnvelope {
  manifest: PackageManifest
  signature: Uint8Array
  files: Readonly<Record<string, Uint8Array>>
}
interface Stored {
  manifest: PackageManifest
  signature: string
  files: Record<string, string>
}
export interface PackageReference {
  kind: 'profile' | 'inbox' | 'effect' | 'migration' | 'checkpoint' | 'unclean' | 'rollback'
  id: string
}

const PACKAGES = 'kernel.assembly.packages'
const DIGESTS = 'kernel.assembly.packageDigests'
const REFS = 'kernel.assembly.packageRefs'

export function packageBytes(manifest: PackageManifest): Buffer {
  return Buffer.from(canonical(manifest, 'INVALID_MANIFEST', 32, 256 * 1024), 'utf8')
}
function filePath(name: string): void {
  const parts = name.split('/')
  check(name.length <= 240 && parts.length <= 16 && parts.every(part =>
    /^[A-Za-z0-9_@-][A-Za-z0-9_.@-]*$/.test(part) && !part.endsWith('.') &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)), 'INVALID_MANIFEST', 'file path')
}
function packageId(manifest: PackageManifest) {
  return JSON.stringify([manifest.publisher, manifest.bundle, manifest.version])
}

function project(manifest: PackageManifest): Bundle {
  const {publisher, bundle, version, plugins, engines} = manifest
  return {publisher, bundle, version, plugins, digest: digest(manifest), ...(engines === undefined ? {} : {engines})}
}

export class PackageCatalog {
  readonly #store: Store
  readonly #lookup: (publisher: string) => Publisher | undefined
  readonly #now: () => number
  readonly #kernel: string
  constructor(store: Store, lookup: (publisher: string) => Publisher | undefined, now = Date.now, kernel = '1.1.0') {
    this.#store = store
    this.#lookup = lookup
    this.#now = now
    this.#kernel = kernel
  }
  #verify(manifest: PackageManifest, signature: Uint8Array, files: Readonly<Record<string, Uint8Array>>) {
    fields(manifest, 'format validFrom expiresAt publisher bundle version engines plugins files entries')
    identifier(manifest.publisher)
    const publisher = this.#lookup(manifest.publisher)
    check(publisher?.key.type === 'public' && publisher.key.asymmetricKeyType === 'ed25519' &&
      signature instanceof Uint8Array && signature.length === 64 &&
      verify(null, packageBytes(manifest), publisher.key, signature), 'UNTRUSTED_PACKAGE')
    const now = this.#now()
    check(manifest.format === 1 && Number.isSafeInteger(manifest.validFrom) && manifest.validFrom <= now &&
      Number.isSafeInteger(manifest.expiresAt) && now < manifest.expiresAt, 'UNTRUSTED_PACKAGE', 'validity')
    const bundle = project(manifest)
    validateBundle(bundle, this.#kernel)
    check(!publisher.revoked?.includes(bundle.digest), 'UNTRUSTED_PACKAGE', 'revoked')
    if (publisher.minVersion) {
      version(publisher.minVersion)
      check(semver.gte(manifest.version, publisher.minVersion), 'UNTRUSTED_PACKAGE', 'version')
    }
    check(isObject(manifest.entries) && isObject(manifest.files) && isObject(files), 'INVALID_MANIFEST')
    check(Object.keys(manifest.entries).length === manifest.plugins.length, 'INVALID_MANIFEST', 'entries')
    const seen = new Set<string>()
    let total = 0
    const names = Object.keys(manifest.files)
    check(names.length && names.length <= 256 && Object.keys(files).length === names.length, 'INVALID_MANIFEST', 'file count')
    for (const name of names) {
      filePath(name)
      const lower = name.toLowerCase()
      check(!seen.has(lower), 'INVALID_MANIFEST', 'case collision')
      seen.add(lower)
      const file = manifest.files[name]
      fields(file, 'size sha256')
      positive(file.size, 1024 * 1024)
      total += file.size
      check(total <= 8 * 1024 * 1024 && Object.hasOwn(files, name)
        && files[name] instanceof Uint8Array && files[name].byteLength === file.size &&
        createHash('sha256').update(files[name]).digest('hex') === file.sha256, 'UNTRUSTED_PACKAGE', 'file')
    }
    for (const name of seen) {
      const parts = name.split('/')
      for (let i = 1; i < parts.length; i++) {
        check(!seen.has(parts.slice(0, i).join('/')), 'INVALID_MANIFEST', 'path collision')
      }
    }
    const plugins = new Set<string>()
    for (const plugin of manifest.plugins) {
      check(!plugins.has(plugin.id), 'INVALID_MANIFEST', 'duplicate plugin')
      plugins.add(plugin.id)
      const entries = manifest.entries[plugin.id]
      fields(entries, 'A B')
      check(Object.keys(entries).length === plugin.modes.length, 'INVALID_MANIFEST', 'entry mode')
      for (const mode of plugin.modes) {
        const name = entries[mode]
        check(name && Object.hasOwn(files, name), 'INVALID_MANIFEST', 'unlisted entry')
      }
    }
    return {bundle: freeze(bundle), publisher}
  }

  install(envelope: PackageEnvelope): Bundle {
    const manifest = JSON.parse(packageBytes(envelope.manifest).toString('utf8')) as PackageManifest
    const {bundle} = this.#verify(manifest, envelope.signature, envelope.files)
    const stored: Stored = {
      manifest, signature: Buffer.from(envelope.signature).toString('base64'),
      files: Object.fromEntries(Object.entries(envelope.files).map(([file, bytes]) =>
        [file, Buffer.from(bytes).toString('base64')]))
    }
    this.#store.transaction(() => {
      const prior = this.#store.get<string>(DIGESTS, packageId(manifest))
      check(!prior || prior === bundle.digest, 'PACKAGE_CONFLICT', bundle.bundle)
      this.#store.set(DIGESTS, packageId(manifest), bundle.digest)
      this.#store.set(PACKAGES, bundle.digest, stored)
    })
    return bundle
  }

  #read(hash: string) {
    const row = this.#store.get<Stored>(PACKAGES, hash)
    check(row && this.#store.get<string>(DIGESTS, packageId(row.manifest)) === hash,
      'UNTRUSTED_PACKAGE', 'not installed')
    const files = Object.fromEntries(Object.entries(row.files).map(([file, body]) => [file, Buffer.from(body, 'base64')]))
    const verified = this.#verify(row.manifest, Buffer.from(row.signature, 'base64'), files)
    check(verified.bundle.digest === hash, 'UNTRUSTED_PACKAGE')
    return {...verified, entries: row.manifest.entries, files}
  }

  trust = (bundle: Bundle, plugin: Manifest, mode: Mode): boolean => {
    const current = this.#read(bundle.digest)
    return canonical(bundle) === canonical(current.bundle) && current.publisher.modes.includes(mode)
      && current.bundle.plugins.some(item => canonical(item) === canonical(plugin) && item.modes.includes(mode))
  }
  entry(hash: string, pluginId: string, mode: Mode): Uint8Array {
    const {entries, files, publisher} = this.#read(hash)
    const name = entries[pluginId]?.[mode]
    check(publisher.modes.includes(mode) && name && Object.hasOwn(files, name), 'DENIED')
    return files[name]
  }
  /** Update this from the owning profile/inbox transaction, including non-running references. */
  pin(hash: string, ref: PackageReference, present = true): void {
    fields(ref, 'kind id')
    check(['profile','inbox','effect','migration','checkpoint','unclean','rollback'].includes(ref.kind) &&
      typeof ref.id === 'string' && ref.id.length, 'INVALID_ARGUMENT')
    this.#store.transaction(() => {
      check(this.#store.get(PACKAGES, hash), 'NO_TARGETS')
      const existing = this.#store.get<PackageReference[]>(REFS, hash) ?? []
      const refs = existing.filter(x => x.kind !== ref.kind || x.id !== ref.id)
      if (present) refs.push(ref)
      this.#store.set(REFS, hash, refs)
    })
  }
  references(hash: string): PackageReference[] {
    return [...this.#store.get<PackageReference[]>(REFS, hash) ?? [], ...publicationReferences(this.#store, hash)]
  }
  remove(hash: string): boolean {
    return this.#store.transaction(() => {
      check(this.references(hash).length === 0, 'MIGRATION_BLOCKED', 'package in use')
      // Keep the immutable publisher/version digest even after an uninstall.
      return this.#store.delete(PACKAGES, hash)
    })
  }
}
