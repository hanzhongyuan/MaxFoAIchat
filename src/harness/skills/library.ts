import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import { allowed, check, digest, key, ownerKey, positive, ranked, required, type Actor, type Action } from './common.ts'
import type {
  DraftBasis, LoadedSkill, Reception, SkillDocument, SkillOptions, SkillPacket, SkillRef,
  SkillStatus, SkillSummary,
} from './types.ts'

export const tables = {
  heads: 'harness.skills.headers', bodies: 'harness.skills.bodies', scripts: 'harness.skills.scripts',
  grants: 'harness.skills.grants', bindings: 'harness.skills.bindings', dependencies: 'harness.skills.pins',
  sources: 'harness.skills.receptions', trials: 'harness.skills.trials', runs: 'harness.skills.runs',
  environments: 'harness.skills.environments',
}

export interface Header extends SkillSummary {
  owner: Actor
  status: SkillStatus
  dependencies: SkillRef[]
  sourceRefs: string[]
  fingerprint: string
  basis?: DraftBasis
  copiedFrom?: SkillRef
  imported?: boolean
  scripted: boolean
  defect?: string
}

export interface Binding { actor: Actor; current: SkillRef; previous?: SkillRef; parent?: SkillRef }
interface Grant {
  owner: Actor; actor: Actor; ref: SkillRef
  copy: boolean; forward: boolean; validated: boolean; generation: string
}
export interface FrozenGraph { root: SkillRef; pins: Record<string, SkillRef[]> }

export const refId = (ref: SkillRef) => key(ref.skillId, ref.revision)
export const toRef = ({skillId, revision}: SkillRef): SkillRef => ({skillId, revision})
export const bindingId = (actor: Actor, id: string) => key(ownerKey(actor), id)
export const edgeId = (actor: Actor, ref: SkillRef, childId: string) => key(ownerKey(actor), refId(ref), childId)
const grantId = (actor: Actor, ref: SkillRef) => key(ownerKey(actor), refId(ref))
export const summary = ({ skillId, revision, name, summary, identity, creatorAgentId }: SkillSummary): SkillSummary =>
  ({ skillId, revision, name, summary, identity, creatorAgentId })

function validate(document: SkillDocument) {
  required(document.name, document.summary, document.instructions, ...(document.tools ?? []),
    ...(document.sourceRefs ?? []), ...(document.resourceRefs ?? []))
  const children = new Set<string>()
  for (const dep of document.dependencies ?? []) {
    required(dep.skillId)
    positive(dep.revision)
    check(!children.has(dep.skillId), 'Duplicate child binding')
    children.add(dep.skillId)
  }
  for (const [name, body] of Object.entries(document.scripts ?? {})) required(name, body)
  const seen = new Set<string>()
  for (const step of document.steps ?? []) {
    required(step.id, step.instructions)
    check(!seen.has(step.id), 'Duplicate step')
    check([step.tool, step.childId, step.script].filter(x => x !== undefined).length <= 1, 'Ambiguous step')
    if (step.childId !== undefined) check(children.has(step.childId), 'Unknown child binding')
    if (step.tool !== undefined) check(document.tools?.includes(step.tool), 'Undeclared tool')
    if (step.script !== undefined) check(Object.hasOwn(document.scripts ?? {}, step.script), 'Unknown script')
    for (const input of [...(step.reads ?? []), ...(step.when ?? [])]) check(seen.has(input), 'Unknown step input')
    if (step.guard) check(seen.has(step.guard.stepId) && step.guard.equals !== undefined, 'Invalid branch guard')
    seen.add(step.id)
  }
}

function fingerprint(document: SkillDocument, identities: Map<string, string>) {
  const identity = (id: string) => identities.get(id) ?? id
  // Local numbers can differ across libraries. Verified origin and pinned versions cannot.
  return digest({
    name: document.name, summary: document.summary, instructions: document.instructions,
    tools: document.tools ?? [], scripts: document.scripts ?? {},
    sourceRefs: document.sourceRefs ?? [], resourceRefs: document.resourceRefs ?? [],
    dependencies: (document.dependencies ?? []).map(ref => ({ identity: identity(ref.skillId), revision: ref.revision })),
    steps: (document.steps ?? []).map(s => s.childId ? { ...s, childId: identity(s.childId) } : s),
  })
}

class BuiltinSkillLibrary {
  protected readonly store: Store
  protected readonly options: SkillOptions
  protected readonly maxDepth: number

  constructor(store: Store, options: SkillOptions = {}) {
    this.store = store
    this.options = options
    this.maxDepth = positive(options.maxSkillDepth ?? 8)
  }

  protected allowed(actor: Actor, row: Header, action: Action, recipient?: Actor) {
    const request = { kind: 'skill' as const, actor, owner: row.owner, id: row.skillId, revision: row.revision, recipient }
    const own = ownerKey(actor) === ownerKey(row.owner)
    if (!own) {
      const grant = this.store.get<Grant>(tables.grants, grantId(actor, row))
      if (!grant || (action === 'copy' && !grant.copy) || !['use', 'read', 'copy', 'share'].includes(action)) return false
      if (action === 'share' && !grant.forward) return false
      if (action === 'use' && !grant.validated) return false
    }
    if (action === 'use' && row.scripted) {
      const expected = this.store.get<string>(tables.environments, grantId(actor, row))
      if (!expected || expected !== this.options.environment?.(actor)) return false
    }
    return allowed(this.options, { ...request, action })
      && row.sourceRefs.every(sourceRef => allowed(this.options, { ...request, action: 'source', sourceRef }))
  }

  protected getHeader(actor: Actor, ref: SkillRef, action: Action = 'use', draft = false) {
    const row = this.store.get<Header>(tables.heads, refId(ref))
    check(row && row.status !== 'removed' && this.allowed(actor, row, action), 'Skill unavailable')
    check(draft || row.status === 'ready', 'Skill not ready')
    return row
  }

  protected getBinding(actor: Actor, id: string) {
    return this.store.get<Binding>(tables.bindings, bindingId(actor, id))
  }

  protected bind(actor: Actor, ref: SkillRef) {
    this.getHeader(actor, ref)
    const old = this.getBinding(actor, ref.skillId)
    if (old && refId(old.current) === refId(ref)) return
    let previous: SkillRef | undefined
    for (const prior of [old?.current, old?.previous]) {
      if (prior && refId(prior) !== refId(ref)) {
        const row = this.store.get<Header>(tables.heads, refId(prior))
        if (row?.status === 'ready' && this.allowed(actor, row, 'use')) {
          previous = prior
          break
        }
      }
    }
    this.store.set<Binding>(tables.bindings, bindingId(actor, ref.skillId), { actor, current: toRef(ref), previous })
  }

  current(actor: Actor, skillId: string): SkillRef | undefined {
    const ref = this.getBinding(actor, skillId)?.current
    const row = ref && this.store.get<Header>(tables.heads, refId(ref))
    return row?.status === 'ready' && this.allowed(actor, row, 'use') ? ref : undefined
  }

  search(actor: Actor, query: string, limit = 8): SkillSummary[] {
    const items = this.store.list<Binding>(tables.bindings).filter(b => ownerKey(b.actor) === ownerKey(actor)).flatMap(b => {
      const row = this.store.get<Header>(tables.heads, refId(b.current))
      if (row?.status !== 'ready' || !this.allowed(actor, row, 'use')) return []
      return [{ id: refId(row), text: row.name + ' ' + row.summary, info: summary(row) }]
    })
    return ranked(items, query, this.options, positive(limit)).map(hit => hit.info)
  }

  history(actor: Actor, skillId: string) {
    return this.store.list<Header>(tables.heads)
      .filter(row => row.skillId === skillId && this.allowed(actor, row, 'read'))
      .map(row => ({ ...summary(row), status: row.status, copiedFrom: row.copiedFrom, defect: row.defect }))
  }

  protected details(row: Header, dependencies = row.dependencies): LoadedSkill {
    const body = this.store.get<Omit<LoadedSkill, keyof SkillSummary | 'dependencies'>>(tables.bodies, refId(row))
    check(body, 'Skill content unavailable')
    return { ...summary(row), ...body, dependencies: dependencies.map(toRef) }
  }

  load(actor: Actor, ref: SkillRef) {
    const row = this.getHeader(actor, ref)
    const active = this.current(actor, ref.skillId)
    check(active && active.revision === ref.revision, 'Selection has changed')
    return this.details(row, this.boundChildren(actor, row))
  }

  protected script(row: Header, name: string) {
    const script = this.store.get<string>(tables.scripts, key(refId(row), name))
    check(script !== undefined, 'Script unavailable')
    return script
  }

  protected document(row: Header): SkillDocument {
    const { name, summary, instructions, steps, tools, resourceRefs, scriptNames } = this.details(row)
    return {
      name, summary, instructions, steps, tools, resourceRefs, sourceRefs: row.sourceRefs,
      dependencies: row.dependencies,
      scripts: Object.fromEntries(scriptNames.map(name => [name, this.script(row, name)])),
    }
  }

  protected save(row: Header, document: SkillDocument) {
    validate(document)
    const id = refId(row)
    check(!this.store.get(tables.heads, id), 'Revision already exists')
    const scripts = Object.entries(document.scripts ?? {})
    for (const [name, script] of scripts) this.store.set(tables.scripts, key(id, name), script)
    this.store.set(tables.bodies, id, {
      instructions: document.instructions, steps: document.steps ?? [], tools: document.tools ?? [],
      resourceRefs: document.resourceRefs ?? [], scriptNames: scripts.map(([name]) => name),
    })
    this.store.set(tables.heads, id, row)
    return toRef(row)
  }

  protected create(actor: Actor, document: SkillDocument, opt: {
    revise?: SkillRef; basis?: DraftBasis; copiedFrom?: SkillRef
  } = {}): SkillRef {
    validate(document)
    const prior = opt.revise && this.getHeader(actor, opt.revise, 'draft', true)
    check(!prior?.imported, 'Copy an imported skill before editing')
    const skillId = prior?.skillId ?? randomUUID()
    const revision = prior ? 1 + Math.max(...this.store.list<Header>(tables.heads)
      .filter(h => h.skillId === skillId).map(h => h.revision)) : 1
    const dependencies = (document.dependencies ?? []).map(toRef)
    const origins = new Map(dependencies.map(dep => [dep.skillId,
      this.store.get<Header>(tables.heads, refId(dep))?.identity ?? dep.skillId]))
    const row: Header = {
      skillId, revision, owner: actor, identity: prior?.identity ?? randomUUID(), creatorAgentId: actor.agentId,
      name: document.name, summary: document.summary, dependencies, status: 'draft',
      fingerprint: fingerprint(document, origins), sourceRefs: document.sourceRefs ?? [],
      copiedFrom: opt.copiedFrom, basis: opt.basis, scripted: !!Object.keys(document.scripts ?? {}).length,
    }
    check(this.allowed(actor, row, 'draft'), 'Cannot create skill')
    return this.save(row, document)
  }

  draft(actor: Actor, document: SkillDocument, revise?: SkillRef) {
    return this.store.transaction(() => this.create(actor, document, { revise }))
  }

  copy(actor: Actor, ref: SkillRef) {
    return this.store.transaction(() => {
      const row = this.getHeader(actor, ref, 'copy')
      // Copy the actually verified combination. Missing children keep their
      // original revision references and block trial rather than being swapped.
      return this.create(actor, { ...this.document(row), dependencies: this.boundChildren(actor, row) },
        { copiedFrom: toRef(ref) })
    })
  }

  share(actor: Actor, ref: SkillRef, recipient: Actor, copy = false, forward = false) {
    this.store.transaction(() => {
      const row = this.getHeader(actor, ref)
      check(ownerKey(actor) === ownerKey(row.owner) && ownerKey(actor) !== ownerKey(recipient), 'Invalid sharing scope')
      check(this.allowed(actor, row, 'share', recipient), 'Sharing denied')
      const current = this.getBinding(recipient, ref.skillId)
      const existing = this.store.get<Grant>(tables.grants, grantId(recipient, ref))
      const validated = existing?.validated ?? (!row.scripted && !current)
      this.store.set<Grant>(tables.grants, grantId(recipient, ref), {
        owner: actor, actor: recipient, ref: toRef(ref), copy, forward, validated, generation: randomUUID(),
      })
      // Scripts and upgrades need local tests. Never silently switch a recipient.
      if (validated && !current) {
        this.freeze(recipient, ref)
        this.bind(recipient, ref)
      }
    })
  }

  protected shareGeneration(actor: Actor, ref: SkillRef) {
    return this.store.get<Grant>(tables.grants, grantId(actor, ref))?.generation
  }

  protected verifyEnvironment(actor: Actor, ref: SkillRef, environment?: string) {
    check(environment && environment === this.options.environment?.(actor), 'Script environment changed')
    this.store.set(tables.environments, grantId(actor, ref), environment)
  }

  protected validateShare(actor: Actor, ref: SkillRef, generation: string) {
    const id = grantId(actor, ref)
    const grant = this.store.get<Grant>(tables.grants, id)
    check(grant?.generation === generation, 'Sharing scope changed')
    this.store.set<Grant>(tables.grants, id, { ...grant, validated: true })
    this.bind(actor, ref)
  }

  revoke(actor: Actor, ref: SkillRef, recipient: Actor) {
    this.store.transaction(() => {
      const grant = this.store.get<Grant>(tables.grants, grantId(recipient, ref))
      check(grant && ownerKey(grant.owner) === ownerKey(actor), 'Grant unavailable')
      this.store.delete(tables.grants, grantId(recipient, ref))
      const binding = this.getBinding(recipient, ref.skillId)
      if (binding?.current.revision === ref.revision) this.store.delete(tables.bindings, bindingId(recipient, ref.skillId))
      else if (binding?.previous?.revision === ref.revision) {
        delete binding.previous
        this.store.set(tables.bindings, bindingId(recipient, ref.skillId), binding)
      }
    })
  }

  protected boundChildren(actor: Actor, row: Header) {
    return row.dependencies.map(child =>
      this.store.get<Binding>(tables.dependencies, edgeId(actor, row, child.skillId))?.current ?? child)
  }

  protected checkPath(path: SkillSummary[], next: SkillSummary) {
    const chain = [...path, next].map(s => s.name).join(' → ')
    check(!path.some(s => s.identity === next.identity), 'Recursive skill path: ' + chain)
    check(path.length + 1 <= this.maxDepth, 'Skill depth limit ' + this.maxDepth + ': ' + chain)
  }

  protected freeze(actor: Actor, root: SkillRef, draft = false, replacement?: SkillRef, path: SkillSummary[] = []) {
    const graph: FrozenGraph = { root: toRef(root), pins: {} }
    const visit = (ref: SkillRef, stack: SkillSummary[], first: boolean) => {
      const row = this.getHeader(actor, ref, first && draft ? 'read' : 'use', first && draft)
      this.checkPath(stack, row)
      const children = this.boundChildren(actor, row).map(dep =>
        first && dep.skillId === replacement?.skillId ? toRef(replacement) : dep)
      graph.pins[refId(row)] = children
      for (const dep of children) visit(dep, [...stack, summary(row)], false)
    }
    visit(root, path, true)
    return graph
  }

  protected fromGraph(actor: Actor, graph: FrozenGraph, ref: SkillRef, trial = false) {
    const children = graph.pins[refId(ref)]
    check(children, 'Revision not pinned in this run')
    const root = trial && refId(graph.root) === refId(ref)
    return this.details(this.getHeader(actor, ref, root ? 'read' : 'use', root), children)
  }

  /** Host must validate the transport, disclosure scope and each pinned origin. */
  forward(actor: Actor, ref: SkillRef, recipient: Actor): SkillPacket {
    const graph = this.freeze(actor, ref)
    const send = (pinned: SkillRef): SkillPacket => {
      const row = this.getHeader(actor, pinned)
      check(this.allowed(actor, row, 'share', recipient), 'Forwarding denied')
      const dependencies = graph.pins[refId(row)]
      return {
        ...toRef(row), identity: row.identity, creatorAgentId: row.creatorAgentId,
        document: { ...this.document(row), dependencies }, children: dependencies.map(send),
      }
    }
    return send(ref)
  }

  receive(actor: Actor, forwardedBy: string, packet: SkillPacket) {
    required(forwardedBy)
    const visit = (data: SkillPacket, ancestors: string[]): SkillRef => {
      required(data.identity, data.creatorAgentId, data.skillId)
      positive(data.revision)
      check(!ancestors.includes(data.identity) && ancestors.length < this.maxDepth, 'Invalid packet path')
      check(this.options.verifyOrigin?.(structuredClone(data), forwardedBy) === true, 'Unverified skill identity')
      validate(data.document)
      const deps = data.document.dependencies ?? []
      check(deps.length === data.children.length
        && deps.every((dep, i) => refId(dep) === refId(data.children[i])), 'Unresolved packet dependency')
      const children = data.children.map(p => visit(p, [...ancestors, data.identity]))
      const fingerprintValue = fingerprint(data.document, new Map(data.children.map(p => [p.skillId, p.identity])))
      const source = key(ownerKey(actor), forwardedBy, data.skillId, data.revision)
      const seen = this.store.get<Reception>(tables.sources, source)
      const sameIdentity = this.store.list<Header>(tables.heads).filter(h => h.identity === data.identity)
      const existing = sameIdentity.find(h => h.revision === data.revision)
      const skillId = sameIdentity[0]?.skillId ?? randomUUID()
      check(!seen || (seen.fingerprint === fingerprintValue && seen.local.skillId === skillId), 'Conflicting forwarding record')
      check(!sameIdentity.length || sameIdentity[0].creatorAgentId === data.creatorAgentId, 'Conflicting origin')
      check(!existing || existing.fingerprint === fingerprintValue, 'Conflicting origin revision')
      check(!existing || existing.status !== 'removed', 'Cannot restore removed revision')
      const row: Header = existing ?? {
        skillId, revision: data.revision, owner: actor, identity: data.identity, creatorAgentId: data.creatorAgentId,
        name: data.document.name, summary: data.document.summary, dependencies: children,
        fingerprint: fingerprintValue, status: 'draft', imported: true, sourceRefs: data.document.sourceRefs ?? [],
        scripted: !!Object.keys(data.document.scripts ?? {}).length,
      }
      check(this.allowed(actor, row, 'import') || (existing && this.allowed(actor, row, 'use')), 'Import denied')
      if (!existing) {
        const mapped = new Map(deps.map((dep, i) => [dep.skillId, children[i].skillId]))
        this.save(row, {
          ...data.document, dependencies: children,
          steps: data.document.steps?.map(step => step.childId ? { ...step, childId: mapped.get(step.childId)! } : step),
        })
      }
      const local = toRef(row)
      this.store.set<Reception>(tables.sources, source, {
        forwardedBy, incomingSkillId: data.skillId, incomingRevision: data.revision, local, fingerprint: fingerprintValue,
      })
      return local
    }
    return this.store.transaction(() => visit(packet, []))
  }

  receptions(actor: Actor): Reception[] {
    return this.store.entries<Reception>(tables.sources).flatMap(([id, record]) => {
      if (JSON.parse(id)[0] !== ownerKey(actor)) return []
      const row = this.store.get<Header>(tables.heads, refId(record.local))
      return row && this.allowed(actor, row, 'read') ? [record] : []
    })
  }
}

export type SkillLibrary = BuiltinSkillLibrary
export const SkillLibrary = harnessClass('SkillLibrary', BuiltinSkillLibrary, import.meta.url)
