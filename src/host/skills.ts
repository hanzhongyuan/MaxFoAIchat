import { SkillManager, type Actor, type ExperienceRef, type SkillDocument, type SkillOptions,
  type SkillRef, type SkillStatus, type TrialEvaluator, type TrialPlan } from '../harness/skills/index.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import { rankHybrid } from '../harness/rag/index.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Input, SkillDetail, SkillView } from '../shared/api.ts'
import type { CapabilityCheck } from '../shared/agent-capabilities.ts'
import { bool, digest, id, integer, logEvent, string } from './config.ts'
import { embed } from './embeddings.ts'
import { UserError } from './http.ts'
import { skillOffers } from './mcp-market/skill-offers.ts'

export type Recipe = { kind: 'stats' } | { kind: 'sections'; subject: string; headings: string[] }
type Example = { sample: string; expected: string }
export type TestRecipe = Recipe | ({ kind: 'text' } & Example)
/** Host-only guard for a trial started on behalf of a cancellable request. */
export interface TrialGuard { signal: AbortSignal; can: () => boolean }
type Verdict = '待试跑' | '已启用' | '试跑未通过' | '试跑未完成' | '待复核'
export interface Method {
  actor: Actor
  lesson: ExperienceRef
  recipe: Recipe
  skill?: SkillRef
  check?: string
  status?: Verdict
}

interface Version {
  origin?: SkillDetail['origin']
  actor: Actor
  ref: SkillRef
  source: SkillView['source']
  recipe: Recipe | { kind: 'text' }
  methodId?: string
  check?: string
  status?: Verdict
  trialId?: string
}
interface Options {
  origin?: (reference:string)=>SkillDetail['origin']
  capability?: CapabilityCheck
  accountId: string
  policy: () => SkillOptions
  canRun: (actor: Actor) => boolean
  config: (recipe: Version['recipe']) => string | undefined
  test: (actor: Actor, recipe: TestRecipe, trialId: string, guard?: TrialGuard) => { plan: TrialPlan; evaluate: TrialEvaluator }
}

export const methods = 'app.learning.methods'
const versions = 'app.learning.skillVersions'
const examples = 'app.learning.skillExamples'
const archives = 'app.learning.archives'
const receipts = 'app.learning.requests'
const by = (...parts: unknown[]) => digest(JSON.stringify(parts))
const key = (ref: SkillRef) => by(ref.skillId, ref.revision)

// The display name of a saved copy is editable. Only use the provenance
// recorded by the host, retaining the original catalogue name across upgrades.
function featuredId(origin: Version['origin']) {
  if (!origin) return
  return skillOffers.find(offer => offer.source === origin.source &&
    (offer.version === origin.version || offer.name === origin.name))?.tools[0]
}
const unavailable = () => new UserError('技能版本不可用，请核对智能体和使用范围')
const changed = () => new UserError('技能版本已变化，请刷新后再操作')
const reasons: Record<string, string> = {
  active: '当前选用', fallback: '回退保留', shared: '正在共享', run: '任务引用', trial: '试跑引用',
}
const labels: Record<string, string> = {
  line: '多行文本', empty: '空文本', unicode: '多字节字符', full: '栏目顺序与内容', missing: '缺项标记',
  example: '样例输出与预期一致',
}
const interruptions = {
  timeout: '等待经验整理模型超时', interrupted: '经验整理模型的响应已中断',
  incomplete: '未收到完整的样例输出', unavailable: '经验整理模型暂不可用',
}

function field(value: unknown, max: number) {
  const safe = sanitizeText(string(value, max).trim(), { source: 'text' })
  if (safe.status !== 'complete') throw new UserError('请移除技能内容和测试样例中的敏感信息')
  return safe.text
}

/** Authoring reads a specific revision, including drafts. The runtime can only
 * load its current, checked binding through SkillManager.load. */
class ManagedSkills extends SkillManager {
  header(actor: Actor, ref: SkillRef) {
    try { return this.getHeader(actor, ref, 'read', true) }
    catch (error) {
      if (error instanceof Error && error.message === 'Skill unavailable') return
      throw error
    }
  }

  inspect(actor: Actor, ref: SkillRef) {
    const row = this.getHeader(actor, ref, 'read', true)
    return this.details(row, this.boundChildren(actor, row))
  }

  revise(actor: Actor, ref: SkillRef, text?: SkillDocument) {
    const row = this.getHeader(actor, ref, 'draft', true)
    // Editing a copy keeps the original proof scope. Only an exact retest of
    // an automatic draft can retain its experience basis.
    return this.create(actor, text ? { ...text, sourceRefs: row.sourceRefs } : this.document(row), {
      revise: ref, copiedFrom: row.copiedFrom, basis: text ? undefined : row.basis,
    })
  }

  select(actor: Actor, ref: SkillRef) {
    this.freeze(actor, ref)
    this.bind(actor, ref)
  }
}

/** The host only stores the test contract and UI metadata. Documents, proof
 * checks, trial verdicts, bindings and retention all belong to the Harness. */
export class SkillDesk {
  readonly #store: Store
  readonly #options: Options
  readonly #pending = new Map<string, Promise<void>>()

  constructor(store: Store, options: Options) {
    this.#store = store
    this.#options = options
  }

  #policy(live?: () => boolean): SkillOptions {
    const policy = this.#options.policy()
    return live ? { ...policy, authorize: request =>
      (request.action !== 'draft' || live()) && policy.authorize?.(request) === true } : policy
  }
  manager(live?: () => boolean) { return new ManagedSkills(this.#store, this.#policy(live)) }
  archived(skillId: string) { return this.#store.get<boolean>(archives, skillId) === true }
  async close() { await Promise.allSettled(this.#pending.values()) }

  #enabled(actor: Actor, key: string) {
    return !this.#options.capability || this.#options.capability(actor.agentId, key) === true
  }

  // User inspection, editing and the existing selected revision remain available
  // even when the agent may no longer use a method in a model or tool call.
  allowsMethod(actor: Actor, recipe: Version['recipe'], ref?: SkillRef) {
    return this.#enabled(actor, 'skills') && (!ref || this.#enabled(actor, 'skill:' + ref.skillId))
      && (recipe.kind !== 'stats' || this.#enabled(actor, 'tool:text_stats'))
  }

  #allows(row: Version) {
    const featured = featuredId(row.origin)
    return this.allowsMethod(row.actor, row.recipe, row.ref)
      && (!featured || this.#enabled(row.actor, 'featured:' + featured))
  }

  allowsFeatured(actor: Actor, id: string) {
    if (!this.#enabled(actor, 'skills') || !this.#enabled(actor, 'featured:' + id)) return false
    if (!this.#options.capability) return true
    // A request to install the catalogue entry must not sidestep a disabled
    // binding by creating another draft. User-made copies have their own card.
    for (const row of this.#latest().values()) {
      if (row.actor.agentId === actor.agentId && row.actor.scopeId === actor.scopeId &&
          row.source === 'custom' && featuredId(row.origin) === id && !this.#enabled(actor, 'skill:' + row.ref.skillId)) return false
    }
    return true
  }

  // Existing installations only recorded the most recent generated revision.
  // Read that format in place and preserve it before the first new revision.
  #learned(methodId: string, row: Method): Version {
    const { actor, recipe, skill, status, check } = row
    return { actor, recipe, ref: skill!, status, check, methodId, source: 'learned',
      trialId: check && by(methodId, skill, check) }
  }

  remember(methodId: string, row: Method) {
    if (row.skill && !this.#store.get(versions, key(row.skill))) {
      this.#save(this.#learned(methodId, row))
    }
  }

  #save(version: Version) {
    this.#store.set(versions, key(version.ref), version)
  }

  // The catalogue and runtime matcher never need private test fixtures.
  #testRecipe(row: Version): TestRecipe {
    if (row.recipe.kind !== 'text') return row.recipe
    const example = this.#store.get<Example>(examples, key(row.ref))
    if (!example) throw new UserError('测试样例不可用，无法核对该版本')
    return { kind: 'text', ...example }
  }

  #copyExample(row: Version, target: SkillRef) {
    const recipe = this.#testRecipe(row)
    if (recipe.kind === 'text') {
      this.#store.set<Example>(examples, key(target), { sample: recipe.sample, expected: recipe.expected })
    }
  }

  #latest() {
    const rows = new Map<string, Version>()
    for (const [methodId, row] of this.#store.entries<Method>(methods)) {
      if (row.skill) rows.set(row.skill.skillId, this.#learned(methodId, row))
    }
    for (const row of this.#store.list<Version>(versions)) {
      const prior = rows.get(row.ref.skillId)
      if (!prior || row.ref.revision >= prior.ref.revision) rows.set(row.ref.skillId, row)
    }
    return rows
  }

  #version(latest: Version, revision: number) {
    if (latest.ref.revision === revision) return latest
    const ref = { skillId: latest.ref.skillId, revision }
    const row = this.#store.get<Version>(versions, key(ref))
    if (row || latest.source !== 'learned') return row
    // Pre-catalogue learned history has no verifiable environment binding.
    // Allow reading through the original ACL but never infer that it passed.
    return { ...latest, ref, trialId: undefined, status: '待复核' as const, check: undefined }
  }

  #usable(version: Version | undefined) {
    return !!version?.check && version.status === '已启用' && version.check === this.#options.config(version.recipe)
  }

  #active(manager: ManagedSkills, latest: Version) {
    const current = manager.current(latest.actor, latest.ref.skillId)
    if (current && this.#usable(this.#version(latest, current.revision))) return current.revision
  }

  #status(row: Version | undefined, state: SkillStatus, active?: number) {
    if (state === 'removed') return '已清理'
    if (!row || state === 'broken') return '待复核'
    if (this.#pending.has(row.ref.skillId) && row.status === '待试跑' && row.trialId) return '试跑中'
    if (row.status === '试跑未完成' && row.check !== this.#options.config(row.recipe)) return '待复核'
    if (state === 'ready') return !this.#usable(row) ? '待复核' : active === row.ref.revision ? '已启用' : '已验证'
    return row.status ?? '待试跑'
  }

  #view(manager: ManagedSkills, latest: Version, revision = latest.ref.revision) {
    const { actor, ref: { skillId } } = latest
    const row = this.#version(latest, revision)
    const header = row && manager.header(actor, row.ref)
    if (!row || !header) return
    const activeRevision = this.#active(manager, latest)
    const archived = this.archived(skillId)
    const status = this.#status(row, header.status, activeRevision)
    const view: SkillView = {
      id: skillId, ...actor, name: header.name, version: 'v' + revision, revision, activeRevision,
      description: header.summary, status: archived ? '已归档' : status, archived, source: row.source,
    }
    return { view, row, header }
  }

  list(query = ''): SkillView[] {
    const manager = this.manager()
    const items: SkillView[] = []
    for (const row of this.#latest().values()) {
      const result = this.#view(manager, row)
      if (result) items.push(result.view)
    }
    if (!query.trim()) return items
    const catalogue = new Map(items.map(item => [item.id, item]))
    const hits = rankHybrid(items.map(item => ({ id: item.id, text: item.name + ' ' + item.description })), query, { embed })
    const exact = items.filter(item => item.id === query || item.name === query)
    return [...new Set([...exact, ...hits.map(hit => catalogue.get(hit.id)!)])]
  }

  /** A user may have edited a draft while the checked version is still selected. */
  byOrigin(actor: Actor, version: string): SkillDetail[] {
    if (!this.#options.canRun(actor)) return []
    const manager = this.manager()
    const results: SkillDetail[] = []
    for (const row of this.#latest().values()) {
      if (row.actor.agentId !== actor.agentId || row.actor.scopeId !== actor.scopeId
        || row.source !== 'custom' || row.origin?.version !== version) continue
      const latest = this.#detail(manager, row)
      if (latest.activeRevision && latest.activeRevision !== latest.revision) {
        results.push(this.#detail(manager, row, latest.activeRevision))
      }
      results.push(latest)
    }
    return results
  }

  #detail(manager: ManagedSkills, latest: Version, revision = latest.ref.revision): SkillDetail {
    const current = this.#view(manager, latest, revision)
    if (!current) throw unavailable()
    const { view, row, header } = current
    const { actor, ref } = row
    const recipe = this.#testRecipe(row)
    const history = manager.history(actor, ref.skillId).sort((a, b) => b.revision - a.revision)
    const doc = manager.inspect(actor, ref)
    const mayChange = this.#options.canRun(actor) && !this.#pending.has(ref.skillId)
    const writable = mayChange && !view.archived
    const permitted = this.#allows(row)
    const isLatest = latest.ref.revision === revision
    const batch = row.trialId ? manager.trialReport(actor, row.trialId) : undefined
    const checks = batch?.attempts.map((result, index) => ({
      label: labels[batch.plan.samples[index % batch.plan.samples.length].id] ?? '样例 ' + (index + 1),
      passed: result?.passed ?? null,
    })) ?? []
    const trialHint = view.archived ? '恢复后才能试跑'
      : !isLatest ? '只能试跑最新草稿'
      : !this.#options.canRun(actor) ? '请先核对智能体和本机执行权限'
      : !permitted ? '请先在该智能体的能力设置中启用此技能及其所需工具'
      : view.status === '试跑中' ? '正在核对样例'
      : view.status === '试跑未通过' ? row.source === 'learned'
        ? '自动生成的版本未通过，仍可参考已核实的经验' : '本版未通过，请修改后另存新版本'
      : !this.#options.config(recipe) ? '请在设置中为经验整理选择可用模型，或沿用规划模型'
      : view.status === '试跑未完成' ? (interruptions[batch?.interruption?.incomplete ?? 'incomplete']
        + '。选用版本保持不变，可重新确认试跑本版。')
      : view.status === '待复核' ? '将以当前配置新建修订并重新核对'
      : undefined
    return {
      ...view, instructions: doc.instructions, tools: doc.tools, copiedFrom: header.copiedFrom,
      ...(row.origin && {origin:row.origin}),
      ...(recipe.kind === 'text' && { sample: recipe.sample, expected: recipe.expected }),
      checks, trialHint, canEdit: writable && isLatest && row.source !== 'learned',
      canArchive: mayChange && isLatest,
      canCopy: writable && header.status === 'ready',
      canTrial: permitted && writable && isLatest && ['待试跑', '待复核', '试跑未完成'].includes(view.status)
        && !!this.#options.config(recipe),
      history: history.map(item => {
        const version = this.#version(latest, item.revision)
        const status = this.#status(version, item.status, view.activeRevision)
        const retainedBy = item.status === 'removed' ? [] :
          manager.retainedBy(actor, item).map(why => reasons[why] ?? '仍被引用')
        return { revision: item.revision, name: item.name, status, retainedBy,
          canRollback: writable && status === '已验证',
          canPrune: writable && item.status !== 'removed' && item.revision !== latest.ref.revision && !retainedBy.length }
      }),
    }
  }

  #create(manager: ManagedSkills, input: Input, previous?: Version) {
    const actor = previous?.actor ?? { agentId: id(input.agentId), scopeId: id(input.scopeId) }
    if (!this.#options.canRun(actor)) throw unavailable()
    const document = {
      name: field(input.name, 64), summary: field(input.description, 256), instructions: field(input.instructions, 4000),
    }
    const example = { sample: field(input.sample, 2000), expected: field(input.expected, 2000) }
    const origin = previous?.origin ?? (input.reference === undefined ? undefined : this.#options.origin?.(id(input.reference)))
    if (input.reference !== undefined && !origin) throw new UserError('请重新预览所选来源后再保存')
    const ref = previous ? manager.revise(actor, previous.ref, document) : manager.draft(actor, document)
    const row: Version = { actor, ref, source: previous?.source ?? 'custom', recipe: { kind: 'text' }, ...(origin && {origin}) }
    this.#store.set(examples, key(ref), example)
    this.#save(row)
    return row
  }

  #change(manager: ManagedSkills, action: string, input: Input): Version {
    if (action === 'skill.save' && input.id === undefined) return this.#create(manager, input)
    const latest = this.#latest().get(id(input.id))
    if (!latest) throw unavailable()
    const { actor, ref: { skillId } } = latest
    if (!this.#options.canRun(actor)) throw unavailable()
    if (this.#pending.has(skillId)) throw new UserError('技能正在试跑，请稍后再操作')
    const revision = integer(input.revision, 1)
    const ref = { skillId, revision }
    const detail = this.#detail(manager, latest, revision)
    const history = detail.history.find(v => v.revision === revision)!
    if (action === 'skill.copy' && detail.canCopy) {
      const original = this.#version(latest, revision)!
      const copy: Version = { actor, ref: manager.copy(actor, ref), recipe: original.recipe, source: 'copy',
        ...(original.origin && {origin: original.origin}) }
      this.#copyExample(original, copy.ref)
      this.#save(copy)
      return copy
    }
    if (action === 'skill.rollback') {
      if (!history.canRollback) throw new UserError('只能回退到当前配置下已通过验证的可用版本')
      manager.select(actor, ref)
      return latest
    }
    if (action === 'skill.prune') {
      if (!history.canPrune) throw new UserError('该版本需要保留，请核对当前版本和引用情况')
      manager.prune(actor, ref)
      this.#store.delete(versions, key(ref))
      this.#store.delete(examples, key(ref))
      return latest
    }
    if (latest.ref.revision !== revision) throw changed()
    if (action === 'skill.archive') {
      this.#store.set(archives, skillId, bool(input.archived))
      return latest
    }
    if (action === 'skill.save' && detail.canEdit) return this.#create(manager, input, latest)
    throw new UserError('该版本暂不支持此项操作')
  }

  async command(action: string, input: Input, guard?: TrialGuard): Promise<SkillDetail | SkillView[]> {
    try {
      const fields = action === 'skill.search' ? ['query'] : action === 'skill.save'
        ? ['name', 'description', 'instructions', 'sample', 'expected', ...(input.id === undefined
          ? ['agentId', 'scopeId', 'reference'] : ['id', 'revision'])]
        : ['id', 'revision', ...(action === 'skill.archive' ? ['archived'] : [])]
      if (Object.keys(input).some(k => k !== 'requestId' && !fields.includes(k))) {
        throw new UserError('请只提交技能正文和样例，不能指定工具、授权或试跑结论')
      }
      if (action === 'skill.search') return this.list(string(input.query ?? '', 256, true).trim())
      const manager = this.manager()
      const request = action === 'skill.get' || input.requestId === undefined ? undefined
        : by(this.#options.accountId, id(input.requestId))
      const hash = request && by(action, Object.entries(input).sort(([a], [b]) => a.localeCompare(b)))
      const prior = request && this.#store.get<{ hash: string; skillId: string }>(receipts, request)
      if (prior) {
        if (prior.hash !== hash) throw new UserError('请求编号已用于其他操作')
        const latest = this.#latest().get(prior.skillId)
        if (!latest) throw unavailable()
        return this.#detail(manager, latest)
      }
      const finish = (row: Version) => {
        if (request) this.#store.set(receipts, request, { hash, skillId: row.ref.skillId })
        return this.#detail(manager, row)
      }
      if (action !== 'skill.get' && action !== 'skill.trial') {
        return this.#store.transaction(() => {
          const detail = finish(this.#change(manager, action, input))
          const title = { 'skill.save': '保存技能', 'skill.copy': '复制技能', 'skill.archive': input.archived ? '归档技能' : '恢复技能',
            'skill.rollback': '切换技能版本', 'skill.prune': '清理技能版本' }[action]
          logEvent(this.#store, title ?? '管理技能', detail.status, detail.scopeId)
          return detail
        })
      }
      const latest = this.#latest().get(id(input.id))
      if (!latest) throw unavailable()
      if (action === 'skill.get') {
        return this.#detail(manager, latest, input.revision === undefined ? undefined : integer(input.revision, 1))
      }
      if (integer(input.revision, 1) !== latest.ref.revision) throw changed()
      const detail = this.#detail(manager, latest)
      const pending = this.#pending.get(latest.ref.skillId)
      if (!pending && !detail.canTrial) throw new UserError(detail.trialHint ?? '当前版本无需试跑')
      await (pending ?? this.#trial(latest, detail.status === '待复核', guard))
      const next = this.#latest().get(latest.ref.skillId)
      if (!next) throw unavailable()
      return this.#store.transaction(() => finish(next))
    } catch (error) {
      if (error instanceof UserError) throw error
      if (error instanceof Error && error.message.includes('Insufficient independent')) {
        throw new UserError('可复核的独立成功案例不足，请核对原任务和纠错记录')
      }
      throw new UserError('暂时无法核实技能版本、引用或使用权限，请刷新后重试')
    }
  }

  async verify(methodId: string, method: Method, guard?: TrialGuard) {
    if (!method.skill || this.archived(method.skill.skillId)) return
    await this.#trial(this.#store.get<Version>(versions, key(method.skill)) ?? this.#learned(methodId, method), false, guard)
  }

  #trial(row: Version, renew = false, guard?: TrialGuard) {
    const { skillId } = row.ref
    const pending = this.#pending.get(skillId)
    if (pending) return pending
    const work = this.#run(row, renew, guard).finally(() => this.#pending.delete(skillId))
    this.#pending.set(skillId, work)
    return work
  }

  #update(row: Version) {
    if (row.methodId) {
      const method = this.#store.get<Method>(methods, row.methodId)!
      if (!method.skill || method.skill.revision > row.ref.revision) throw changed()
      this.#store.set(methods, row.methodId, { ...method, skill: row.ref, check: row.check, status: row.status })
    }
    this.#save(row)
  }

  async #run(original: Version, renew: boolean, guard?: TrialGuard) {
    const { actor, recipe, methodId } = original
    const check = this.#options.config(recipe)
    const live = () => this.#allows(original) && (!guard || (!guard.signal.aborted && guard.can()))
    if (!check || !this.#options.canRun(actor) || !live()) throw unavailable()
    // Logout closes user access before the Harness rechecks the report header
    // to seal an interrupted batch. Only repeat this batch's approved metadata
    // checks while sealing it. No draft, use or new source is authorized here.
    const policy = this.#policy(live)
    const approved = new Set<string>()
    let sealing: SkillRef | undefined
    const manager = new ManagedSkills(this.#store, { ...policy, authorize: request => {
      const read = request.kind === 'skill' && (request.action === 'read' || request.action === 'source')
      if (sealing) return read && request.id === sealing.skillId && request.revision === sealing.revision
        && approved.has(JSON.stringify(request))
      if (!policy.authorize?.(request)) return false
      if (read) approved.add(JSON.stringify(request))
      return true
    } })
    const { row, plan, evaluate } = this.#store.transaction(() => {
      const ref = renew ? manager.revise(actor, original.ref) : original.ref
      // A deliberate retry needs a fresh model receipt. A resumed in-flight batch keeps its old one.
      const trialId = !renew && original.trialId && original.check === check
        ? original.status === '试跑未完成' ? by(original.trialId, 'retry') : original.trialId
        : by(methodId ?? 'manual', ref, check)
      if (renew) {
        this.#save(original)
        this.#copyExample(original, ref)
      }
      const test = this.#options.test(actor, this.#testRecipe(original), trialId,
        guard || this.#options.capability ? { signal: guard?.signal ?? new AbortController().signal, can: live } : undefined)
      const row: Version = { ...original, ref, trialId, check, status: '待试跑' }
      manager.beginTrial(actor, ref, test.plan)
      this.#update(row)
      return { row, ...test }
    })
    const current = () => this.#options.canRun(actor) && check === this.#options.config(recipe)
      && !this.archived(row.ref.skillId)
    const batch = await manager.trial(actor, row.ref, plan, async step => {
      const failed = { passed: false, evidence: by(row.trialId, step.index, 'unavailable') }
      const interrupted = (evidence = failed.evidence) => {
        sealing = row.ref
        return { incomplete: 'interrupted' as const, evidence }
      }
      if (!live()) return interrupted()
      if (!current()) return failed
      const result = await evaluate(step)
      if (!live()) return interrupted()
      if ('incomplete' in result && result.incomplete === 'interrupted') return interrupted(result.evidence)
      return current() ? result : failed
    })
    row.status = batch.status === 'passed' ? '已启用' : batch.status === 'failed' ? '试跑未通过'
      : batch.interruption ? '试跑未完成' : '待复核'
    this.#store.transaction(() => {
      this.#update(row)
      logEvent(this.#store, '技能试跑', row.status!, actor.scopeId)
    })
    if (!this.#options.canRun(actor)) throw unavailable()
  }

  forSuggestions() {
    const rows = this.#latest()
    const policy = this.#options.policy()
    const manager = new ManagedSkills(this.#store, { ...policy, authorize: request => {
      if (!policy.authorize?.(request)) return false
      if (request.action !== 'use') return true
      const row = request.id && rows.get(request.id)
      const version = row && request.revision && this.#version(row, request.revision)
      return !!version && !this.archived(version.ref.skillId) && this.#allows(version) && this.#usable(version)
    } })
    return {
      manager,
      recipe: (ref: SkillRef) => {
        const row = rows.get(ref.skillId)
        return row && this.#version(row, ref.revision)?.recipe
      },
    }
  }
}
