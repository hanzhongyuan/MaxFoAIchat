import { isDeepStrictEqual } from 'node:util'
import { ExperienceManager, type Actor, type SkillDocument, type TrialEvaluator, type TrialPlan } from '../harness/skills/index.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import { ModelManager, type ModelOptions } from '../harness/model/index.ts'
import { ToolManager, createTextStats, intentDigest, toolRef } from '../harness/tools/index.ts'
import { AgentLoop } from '../harness/runtime/index.ts'
import { rankHybrid } from '../harness/rag/index.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Agent, Input, ProjectView, Settings, TaskView } from '../shared/api.ts'
import { customizationOf, type Customization } from '../shared/customization.ts'
import type { CapabilityCheck } from '../shared/agent-capabilities.ts'
import { digest, logEvent } from './config.ts'
import { UserError } from './http.ts'
import { generationId } from './jobs.ts'
import { TaskModels } from './task-model.ts'
import { activeModelRole, modelSelection } from '../shared/model-catalog.ts'
import type { SystemRolePort } from '../shared/system-roles.ts'
import { runRoleModel } from './role-invocation.ts'
import { localModelFetch, modelFor } from './prompts.ts'
import { embed } from './embeddings.ts'
import { localSkillOrigin } from './mcp-market/skill-offers.ts'
import { methods, SkillDesk, type Method, type Recipe, type TestRecipe, type TrialGuard } from './skills.ts'

interface Options {
  capability?: CapabilityCheck
  origin?: (reference:string)=>import('../shared/featured.ts').SkillOrigin|undefined
  accountId: string
  settings: () => Settings
  systemRoles?: SystemRolePort
  agents: () => Agent[]
  localAccess?: () => boolean
  canUse?: (agentId: string, scopeId: string) => boolean
  canRun?: (agentId: string, scopeId: string) => boolean
  inlineAssignment?: (scope: string, actor: string, messageId: string, title: string) => boolean
  fetch?: typeof globalThis.fetch
  credential?: ModelOptions['credential']
  timeoutMs?: number
}
type Feedback = 'accepted' | 'error' | 'changed' | 'corrected'
const feedbackNames = { accepted: '验收通过', error: '执行错误', changed: '需求变更', corrected: '结果纠正', self: '本机自检通过' }

function feedbackDemand(task: TaskView, outcome: Feedback | 'self') {
  // A counting request contains its input inline. Only retain the task label,
  // never a second line, file reference, result, project goal or assignee ID.
  const title = task.title.split(/[\r\n]/u, 1)[0].trim().replace(/^(统计字数|字数统计|统计字符)[：: ].*$/u, '$1')
  const visible = /^[\p{L}\p{M}\p{N} ，、。！？（）「」《》·_-]{1,100}$/u.test(title)
    && !/附件|凭据|密钥|密码|令牌|[a-z0-9_-]{32}/iu.test(title) && sanitizeText(title).status === 'complete'
  const version = /^v?\d{1,10}$/u.test(task.version ?? '') ? '（' + task.version + '）' : ''
  return '记录' + (visible ? '「' + title + '」' : '本次任务') + version + '的' + feedbackNames[outcome] + '反馈。'
}
interface Origin {
  task: string
  delivery: string
  known: boolean
  repair?: { lesson: string; correction: string; version: string }
}

const origins = 'app.learning.origins'
const revisions = 'app.learning.revisions'
const outcomes = 'app.learning.outcomes'
const artifacts = 'app.learning.artifacts'
const by = (...parts: unknown[]) => digest(JSON.stringify(parts))
const normalize = (s: string) => s.normalize('NFKC').trim().replace(/\s+/gu, ' ')

const topics = ['周报', '月报', '年报', '季报', '日报', '报告', '方案', '纪要', '总结', '复盘']
const labels = new Set([
  '摘要', '概述', '背景', '目的', '范围', '目标', '任务', '成果', '工作内容', '工作总结',
  '进展', '工作进展', '本期进展', '本周进展', '本月进展', '本周工作', '本月工作', '完成情况',
  '进度', '项目进度', '问题', '问题与风险', '风险与问题', '风险', '风险分析', '风险提示',
  '待办', '计划', '后续计划', '下周计划', '下月计划', '下一步', '下一步计划', '行动项', '结论',
  '建议', '结论与建议', '数据来源', '分析', '预算', '费用', '工期', '收入', '支出', '利润', '成本',
])

// Learn only the observable form of an accepted result. No task prose, private
// examples, suggested tools or instructions are copied from a report into a skill.
function headings(text: string) {
  const names: string[] = []
  let content = false
  for (const line of text.split(/\r?\n/u)) {
    const match = /^(?:#{1,6}\s+|[一二三四五六七八九十\d]+[、.．]\s*)([^#：:]{1,18})[：:]?$/u.exec(line.trim())
    if (!match) {
      if (line.trim()) content = true
      continue
    }
    const name = normalize(match[1])
    if (!names.length && !labels.has(name) && line.trim().startsWith('# ')) continue
    if (!labels.has(name) || names.includes(name) || (names.length && !content)) return []
    names.push(name)
    content = false
  }
  return content && names.length >= 2 && names.length <= 10 ? names : []
}

// Only a method with an independent check can earn a self-assessment.
// An observable report structure alone still requires user acceptance.
const statsAnswer = /^(?:【本机统计】)?共 (\d+) 个字符，(\d+) 行，UTF-8 占 (\d+) 字节。?$/u
const resultChecks: Partial<Record<Recipe['kind'], (input: string, output: string) => boolean>> = {
  stats(value, output) {
    const result = statsAnswer.exec(output.trim())
    return !!result && Number(result[1]) === Array.from(value).length
      && Number(result[2]) === value.split(/\r\n|\r|\n/).length
      && Number(result[3]) === Buffer.byteLength(value)
  },
}

function recognize(task: TaskView, requireCheck = false): Recipe | undefined {
  if (!task.version || !task.text || task.text.includes('本地演示候选稿')) return
  const subject = sanitizeText(task.title, { source: 'text' })
  const artifact = sanitizeText(task.text, { source: 'text' })
  if (subject.status !== 'complete' || artifact.status !== 'complete') return
  const stats = /^(?:统计字数|字数统计|统计字符)[：: ]+([\s\S]+)/u.exec(subject.text)
  let recipe: Recipe
  if (stats) recipe = { kind: 'stats' }
  else {
    const topic = topics.find(s => subject.text.includes(s))
    const names = headings(artifact.text)
    if (!topic || !names.length) return
    recipe = { kind: 'sections', subject: topic, headings: names }
  }
  const check = resultChecks[recipe.kind]
  if (check ? check(stats?.[1] ?? subject.text, artifact.text) : !requireCheck) return recipe
}

function describe(recipe: Recipe): SkillDocument {
  if (recipe.kind === 'stats') return {
    name: '文本计数核对', summary: '统计字数、行数和 UTF-8 字节数',
    instructions: '只统计用户指定的原文。用本地文本统计分别核对字符数、行数和 UTF-8 字节数。',
    tools: ['text_stats'], steps: [{ id: 'stats', instructions: '统计原文', tool: 'text_stats' }],
  }
  return {
    name: recipe.subject + '分栏整理',
    summary: '按已验证的顺序组织' + recipe.subject + '栏目，检查缺项。',
    instructions: '按顺序逐项整理「' + recipe.headings.join('、') + '」。只用本次资料，缺项写“未提供”。核对栏目、顺序与原数据。',
  }
}

function matches(recipe: Recipe, query: string) {
  if (recipe.kind === 'stats') return /统计字数|字数统计|统计字符/u.test(query)
  if (query.includes(recipe.subject)) return true
  // One shared word such as “报告” is insufficient to change a monthly
  // template into an annual one. Compare the actual request, not its sources.
  const [hit] = rankHybrid([{ id: 'intent', text: recipe.subject }], query, { embed })
  return !!hit && hit.cosine >= 0.8
}

function experienceModel(options: Options) {
  const settings = options.settings()
  if (!activeModelRole(settings.model, 'experience')) return
  const { provider } = modelSelection(settings.model, 'experience')
  if (provider === 'demo') return
  try {
    const config = modelFor(settings, 'experience')
    const profile = options.systemRoles?.profile('experience')
    // Unmodified roles keep the original trial receipts. A custom instruction
    // changes the trial input and must be checked again before the skill is used.
    const check = profile?.customized
      ? by('experience-trial/1', config.revision, profile.version, profile.instructions) : config.revision
    return { config, profile, provider, check }
  } catch { return }
}

export class Learning {
  readonly #store: Store
  readonly #options: Options
  readonly #lessons: ExperienceManager
  readonly #accepted: ExperienceManager
  readonly #skills: SkillDesk
  readonly #pending = new Map<string, Promise<void>>()
  readonly #stop = new AbortController()
  #closed = false

  constructor(store: Store, options: Options) {
    this.#store = store
    this.#options = options
    const reader = (forSkills: boolean) => new ExperienceManager(store, { embed, authorize: ({ actor, owner, sourceRef }) =>
      actor.scopeId === owner.scopeId && this.#allowed(actor) && this.#allowed(owner) && this.#source(actor, sourceRef, forSkills) })
    this.#lessons = reader(false)
    // Filter before grouping independent deliveries, including on later trial rechecks.
    this.#accepted = reader(true)
    this.#skills = new SkillDesk(store, {
      origin: options.origin ?? localSkillOrigin,
      capability: options.capability,
      accountId: options.accountId, canRun: actor => this.#canRun(actor),
      policy: () => ({
        experience: this.#accepted, embed, maxSkillDepth: options.settings().skillDepth,
        authorize: ({ actor, owner, action, sourceRef }) => actor.agentId === owner.agentId && actor.scopeId === owner.scopeId
          && action !== 'import' && action !== 'share' && this.#allowed(actor) && this.#source(actor, sourceRef)
          && (action === 'read' || action === 'source' || action === 'prune' || this.#canRun(actor)),
      }),
      config: recipe => this.#config(recipe),
      test: (actor, recipe, id, guard) => recipe.kind === 'stats' ? this.#statsTrial(actor, id, guard)
        : this.#reportTrial(actor, recipe, id, guard),
    })
  }

  interrupt() { this.#stop.abort() }

  async close() {
    this.interrupt()
    await Promise.allSettled([...this.#pending.values(), this.#skills.close()])
    this.#closed = true
  }

  #allowed(actor: Actor) {
    const { agents, accountId, canUse } = this.#options
    return !this.#closed && !!actor.scopeId && this.#options.localAccess?.() !== false
      && agents().some(a => a.id === actor.agentId && a.ownerId === accountId && !a.manager)
      && (!canUse || canUse(actor.agentId, actor.scopeId) === true)
  }

  #source(actor: Actor, ref?: string, forSkills = false) {
    if (!ref?.startsWith('proof/')) return true
    const source = this.#store.get<{ actor: Actor; outcome: Feedback | 'self' }>(outcomes, ref.slice(6))
    return !!source?.actor && (!forSkills || source.outcome !== 'self')
      && actor.scopeId === source.actor.scopeId && this.#allowed(source.actor)
  }

  #canRun(actor: Actor) {
    const { canRun } = this.#options
    return !this.#stop.signal.aborted && this.#allowed(actor) && (!canRun || canRun(actor.agentId, actor.scopeId) === true)
  }

  #enabled(actor: Actor, key: string) {
    return !this.#options.capability || this.#options.capability(actor.agentId, key) === true
  }

  #learn(actor: Actor, recipe: Recipe) {
    return this.#enabled(actor, 'learn') && this.#skills.allowsMethod(actor, recipe)
  }

  #task(scope: string, task: string) { return by(this.#options.accountId, scope, task) }

  /** A post-acceptance revision can receive a fresh scheduler id. Keep its
   * original independent delivery even when a different agent takes over. */
  linkRevision(scope: string, previous: string, next: string) {
    if (!previous || !next || previous === next) return
    const old = this.#task(scope, previous)
    const id = this.#task(scope, next)
    this.#store.transaction(() => {
      const root = this.#store.get<string>(revisions, old) ?? old
      const existing = this.#store.get<string>(revisions, id)
      if (existing === root) return
      if (existing || root === id || this.#store.get(origins, id)) throw new Error('修订已关联其他原任务')
      // One shared record means that feedback arriving immediately after the
      // successor is allocated still reaches the next accepted version.
      this.#store.set(revisions, id, root)
    })
  }

  /** Verify the submitted local version before the host commits the candidate. */
  assess(project: ProjectView, taskId: string, version: string) {
    const task = project.tasks.find(row => row.id === taskId && row.version === version)
    if (project.status === 'active' && task) this.#record(project, task, 'self')
  }

  /** Only an explicit correction can attach a mismatched answer to a verified counting procedure. */
  #misreported(actor: Actor, task: TaskView, requestId: string) {
    const { agentId: actorId, scopeId } = actor
    if (!task.sourceMessageId || task.version !== 'v1' || !task.text || !['submitted', 'accepted'].includes(task.status)
      || task.revisionDecision || task.dependsOn.length || task.reason || !this.#canRun(actor)) return false
    const value = /^(?:统计字数|字数统计|统计字符)[：: ]([^\s：:][\s\S]*)$/u.exec(task.title)?.[1]
    const answer = statsAnswer.exec(task.text.trim())
    if (!value || !answer || !answer.slice(1).every(n => Number.isSafeInteger(Number(n)))
      || resultChecks.stats!(value, task.text)) return false
    if ([task.title, task.text].some(s => {
      const guarded = sanitizeText(s, { source: 'text' })
      return guarded.status !== 'complete' || guarded.text !== s
    })) return false
    try {
      if (this.#options.inlineAssignment?.(scopeId, actorId, task.sourceMessageId, task.title) !== true) return false
    } catch { return false }
    const work = generationId({ scopeId, actorId, requestId, taskId: task.id, prompt: task.title })
    const state = AgentLoop.snapshot(this.#store, work)
    if (!state?.main || state.id !== work || state.workId !== work || state.actorId !== actorId || state.text !== task.text
      || state.taskId !== new TaskModels(this.#store, this.#options.accountId).key(scopeId, task.id)
      || !['candidate', 'answered'].includes(state.status) || state.inputs.length) return false
    const finder = toolRef({ name: 'find_tool', service: 'local.tools', bindingRef: 'local.tools.lookup', version: '2.0.0' })
    const calls = state.operations.filter(op => op.call.ref !== finder)
    const stat = toolRef(createTextStats())
    const op = calls[0]
    if (calls.length !== 1 || op.call.ref !== stat || op.stage !== 'settled' || op.effect !== 'read'
      || op.call.dependsOn?.length || !isDeepStrictEqual(op.call.args, { text: value }) || op.result?.id !== op.id
      || op.result.ref !== stat || op.result.status !== 'succeeded' || op.result.stopped || op.result.attempts !== 1) return false
    const tools = new ToolManager(this.#store, {
      authorize: (_, t, action) => action === 'inspect' && t.ref === stat && t.effect === 'read'
        && this.#canRun(actor) && this.#enabled(actor, 'tool:text_stats'),
    })
    const ctx = { actorId, taskId: state.taskId, runId: state.runId, main: true, purpose: state.purpose,
      inputVersions: state.inputVersions, grantRevisions: state.grantRevisions }
    return op.result.digest === intentDigest(ctx, { ...op.call, id: op.id })
      && isDeepStrictEqual(tools.inspect(ctx, op.id), op.result)
      && isDeepStrictEqual(op.result.output, {
        characters: Array.from(value).length, lines: value.split(/\r\n|\r|\n/).length, bytes: Buffer.byteLength(value),
      })
  }

  #record(project: ProjectView, task: TaskView, outcome: Feedback | 'self', requestId?: string) {
    const actor = { agentId: task.assigneeId, scopeId: project.conversationId }
    if (!this.#allowed(actor) || !project.tasks.some(t => t.id === task.id && t.assigneeId === actor.agentId
      && t.version === task.version && t.text === task.text && t.status === task.status)) return
    if (outcome === 'accepted' && !['accepted', 'delivered'].includes(task.status)) return
    const self = outcome === 'self'
    if (self && (task.status !== 'submitted' || task.revisionDecision || task.dependsOn.length || task.reason
      || !this.#canRun(actor))) return
    let recipe = recognize(task, self)
    const current = project.tasks.find(t => t.id === task.id)
    const misreported = !recipe && outcome === 'corrected' && !!requestId && project.status === 'active'
      && current?.sourceMessageId === task.sourceMessageId && current?.title === task.title
      && this.#misreported(actor, current, requestId)
    if (misreported) recipe = { kind: 'stats' }
    if (self && (!recipe || (task.sourceMessageId && this.#options.inlineAssignment?.(
      actor.scopeId, actor.agentId, task.sourceMessageId, task.title) !== true))) return
    const taskKey = this.#task(actor.scopeId, task.id)
    const version = task.version ?? 'pending'
    const receipt = by(taskKey, version, outcome)
    const methodId = by(this.#options.accountId, actor.scopeId, recipe ?? ['unconfirmed', taskKey, version])
    // Feedback is still a project record. Only the optional automatic
    // promotion and trial depend on the assignee's learning capability.
    const prepare = outcome === 'accepted' && recipe && this.#learn(actor, recipe)
    let applied = false
    const recordFeedback = () => {
      const prior = this.#store.get<{ methodId: string }>(outcomes, receipt)
      if (prior) {
        // Replayed acceptance may need to finish an interrupted draft. Trial,
        // inference and tool requests keep their original stable identifiers.
        if (prior.methodId === methodId && prepare && !this.#pending.has(methodId)) {
          const previous = this.#store.get<Method>(methods, methodId)
          if (previous && (!previous.skill || previous.status === '待试跑')) return methodId
        }
        return
      }
      const request = by(actor.scopeId, normalize(task.title), [...task.dependsOn].sort())
      const root = this.#store.get<string>(revisions, taskKey) ?? taskKey
      const origin = this.#store.get<Origin>(origins, root) ?? {
        task: root, delivery: request, known: false,
      }
      if (root === taskKey && (version === 'v1' || version === '1')) origin.known = true
      if (self && !origin.known) return
      // An identical artifact assigned under a different id is not proof that
      // the method succeeded on independent input.
      const artifact = by(methodId, normalize(task.text ?? ''))
      const existing = this.#store.get<string>(artifacts, artifact)
      // A misreported count can happen to equal a different task's correct answer.
      if (!misreported && existing && origin.task === taskKey && (version === 'v1' || version === '1')) origin.delivery = existing
      const record = this.#store.get<Method>(methods, methodId)
      if (record && !this.#allowed(record.actor)) return
      const doc = recipe && describe(recipe)
      const lesson = record?.lesson ?? this.#lessons.recordObservation(actor, {
        observationId: methodId, taskSummary: doc?.summary ?? '任务过程记录',
        methodSummary: doc?.instructions ?? '执行方式尚未核实，保留版本引用供复核。',
        sourceRefs: [methodId],
      })
      const correction = by(taskKey, version, 'correction')
      let resolves: string[] | undefined
      if (!self && outcome === 'accepted' && recipe && origin.known) {
        const ordinal = (value: string) => /^v?[0-9]+$/.test(value) ? value.replace(/^v?0*/, '') || '0' : undefined
        const current = ordinal(version)
        if (current !== undefined) {
          const ids = new Set<string>()
          for (const item of this.#lessons.readCases(actor, lesson).unresolved) {
            if (item.taskId !== origin.task || item.deliveryId !== origin.delivery || !item.correctionId) continue
            const previous = ordinal(item.artifactVersion)
            if (previous !== undefined && (previous.length < current.length
              || (previous.length === current.length && previous < current))) ids.add(item.correctionId)
          }
          if (ids.size) resolves = [...ids]
        }
      }
      this.#store.set(outcomes, receipt, { methodId, taskKey, version, outcome, actor })
      applied = true
      this.#lessons.reportOutcome(actor, lesson, {
        taskId: origin.task, deliveryId: origin.delivery, executionId: by(taskKey, version),
        artifactVersion: version, eventId: receipt, sourceRef: 'proof/' + receipt, methodConfirmed: !!recipe && origin.known,
        requirements: request, steps: misreported ? '本机计数已与原文核对，候选稿转述的数值有误。' : doc?.instructions ?? '未核实',
        outcome: self || outcome === 'accepted' ? 'success' : outcome === 'corrected' ? 'correction'
          : outcome === 'changed' ? 'change' : 'unknown',
        feedback: self ? 'self' : outcome === 'accepted' ? 'accepted' : 'user',
        correctionId: outcome === 'corrected' ? correction : undefined, resolves,
      })
      delete origin.repair
      if (recipe && (self || outcome === 'accepted') && !existing) this.#store.set(artifacts, artifact, origin.delivery)
      this.#store.set(origins, root, origin)
      if (!recipe) return
      if (!record || (!record.skill && outcome === 'accepted')) {
        this.#store.set<Method>(methods, methodId, { actor, lesson, recipe })
      }
      if (prepare) return methodId
    }
    const roles = this.#options.systemRoles
    if (!roles || this.#store.get(outcomes, receipt)) return this.#store.transaction(recordFeedback)
    const profile = roles.profile('experience')
    const finish = roles.begin('experience', { kind: 'local', operation: '整理执行反馈', version: profile.version,
      demand: feedbackDemand(task, outcome) })
    let status: 'failed' | 'succeeded' | 'cancelled' = 'failed'
    let response: string | undefined
    try {
      const id = this.#store.transaction(recordFeedback)
      status = applied ? 'succeeded' : 'cancelled'
      // The return value is a private method reference for observe(), not a
      // trial verdict. Report the hand-off without claiming a skill is active.
      response = !applied ? '未记入本次反馈。' : '已记录' + feedbackNames[outcome] + '。'
        + (recipe ? '对应方法为「' + describe(recipe).name + '」。' : '执行方法尚未核实。')
        + (id ? '已交给技能库检查是否满足复核条件。' : '未提交技能复核。')
      return id
    } finally { finish(status, response) }
  }

  async observe(project: ProjectView, task: TaskView, outcome: Feedback, requestId?: string): Promise<void> {
    const id = this.#record(project, task, outcome, requestId)
    if (!id) return
    const pending = this.#pending.get(id) ?? Promise.resolve()
    const work = pending.then(() => !this.#stop.signal.aborted ? this.#prepare(id, task.assigneeId) : undefined).catch(() => {
      if (!this.#stop.signal.aborted) logEvent(this.#store, '技能复核', '未启用', project.conversationId, task.id)
    }).finally(() => {
      if (this.#pending.get(id) === work) this.#pending.delete(id)
    })
    this.#pending.set(id, work)
    return work
  }

  #config(recipe: Pick<TestRecipe, 'kind'>) {
    return recipe.kind === 'stats' ? createTextStats().version : experienceModel(this.#options)?.check
  }

  async #prepare(id: string, assigneeId: string) {
    const record = this.#store.get<Method>(methods, id)!
    const { actor, recipe, lesson } = record
    // Two independent cases can come from different agents. A hand-off must
    // not turn either agent's disabled capability into an automatic trial.
    const can = () => this.#canRun(actor) && this.#learn(actor, recipe)
      && (actor.agentId === assigneeId || this.#learn({ ...actor, agentId: assigneeId }, recipe))
      && (!record.skill || this.#enabled(actor, 'skill:' + record.skill.skillId))
    if (!can() || record.status === '试跑未完成' || (record.skill && this.#skills.archived(record.skill.skillId))) return
    if (this.#accepted.readCases(actor, lesson).eligible.length < 2) return
    const check = this.#config(recipe)
    if (record.skill && (!check || (record.check === check && record.status !== '待试跑'))) return
    const skills = this.#skills.manager(can)
    const doc = describe(recipe)
    if (!record.skill || (record.check && record.check !== check)) {
      this.#skills.remember(id, record)
      const ref = await skills.generate(actor, lesson, {
        reusable: '同一项目中不同输入的已验收结果具有相同的可核对结构。',
        value: recipe.kind === 'stats' ? '区分行、字符与字节。' : '用固定栏位检查漏项，避免重复整理。',
        verification: recipe.kind === 'stats' ? '分别比对三种计数。' : '逐栏检查顺序、值和缺项。',
      }, () => ({ document: doc, revise: record.skill }))
      if (!can()) return
      record.skill = ref
      record.status = '待试跑'
      delete record.check
      this.#store.set(methods, id, record)
    }
    if (!check) return
    await this.#skills.verify(id, record, { can, signal: this.#stop.signal })
  }

  #statsTrial(actor: Actor, id: string, guard?: TrialGuard): { plan: TrialPlan; evaluate: TrialEvaluator } {
    const tools = new ToolManager(this.#store, {
      authorize: (_, tool) => this.#canRun(actor) && this.#enabled(actor, 'tool:text_stats')
        && (!guard || (!guard.signal.aborted && guard.can())) && tool.name === 'text_stats' && tool.effect === 'read',
    })
    const ref = tools.register(createTextStats())
    return {
      plan: { id, tools: [ref], samples: [
        { id: 'line', input: '甲\nB', expected: [3, 2, 5] },
        { id: 'empty', input: '', expected: [0, 0, 0] },
        { id: 'unicode', input: '💡', expected: [1, 1, 4] },
      ] },
      evaluate: async ({ skill, sample, index }) => {
        const result = await tools.execute({ actorId: actor.agentId, taskId: id, runId: id, main: true, purpose: 'trial' },
          { id: by(id, index), ref, args: { text: sample.input } })
        const output = result.output as { characters: number; lines: number; bytes: number } | undefined
        const passed = skill.steps[0]?.tool === 'text_stats' && result.status === 'succeeded' && !!output
          && by(output.characters, output.lines, output.bytes) === by(...sample.expected as number[])
        return { passed, evidence: result.id }
      },
    }
  }

  #reportTrial(actor: Actor, recipe: Exclude<TestRecipe, {kind:'stats'}>, id: string, guard?: TrialGuard):
    { plan: TrialPlan; evaluate: TrialEvaluator } {
    const { config, profile, provider, check } = experienceModel(this.#options)!
    const role = profile?.customized
      ? '经验整理职责\n' + profile.instructions + '\n本轮仅用给定样例试跑技能。职责与以下技能要求或输出格式冲突时，以技能和格式为准。\n'
      : ''
    const samples = recipe.kind === 'text' ? [{ id: 'example', input: recipe.sample, expected: recipe.expected }]
      : [false, true].map(missing => {
        const fields = recipe.headings.map((name, index) => ({ name, value: missing && !index ? '' : '样例' + (index + 17) }))
        return {
          id: missing ? 'missing' : 'full', input: [...fields].reverse(),
          expected: fields.map(f => '## ' + f.name + '\n' + (f.value || '未提供')).join('\n'),
        }
      })
    return {
      plan: { id, model: config.revision, samples },
      evaluate: async ({ skill, sample, index }) => {
        const requestId = by(id, index)
        // Keep the transport's actual abort reason, including a timeout while reading a stream.
        let signal: AbortSignal | null | undefined
        const models = new ModelManager(this.#store, {
          credential: this.#options.credential,
          timeoutMs: this.#options.timeoutMs ?? (provider === 'codex' ? 180_000 : undefined),
          authorize: req => (!guard || (!guard.signal.aborted && guard.can())) && this.#canRun(actor)
            && req.config.revision === config.revision && check === this.#config(recipe),
          fetch: (url, init) => {
            signal = init?.signal
            return (this.#options.fetch ?? localModelFetch)(url, { ...init, redirect: 'error' })
          },
        })
        const result = await runRoleModel(this.#options.systemRoles, profile, '经验技能试跑', models, {
          config, requestId, workId: id, actorId: actor.agentId, purpose: 'trial',
          signal: guard ? AbortSignal.any([this.#stop.signal, guard.signal]) : this.#stop.signal,
          maxContinuations: 0, retryRejected: false,
          messages: [
            { role: 'system', content: role + skill.instructions + (recipe.kind === 'text' ? '\n只输出样例处理结果。'
              : '\n每栏仅输出两行。首行为两个井号、空格和栏目名，下一行原样写值。不要添加其他内容。') },
            { role: 'user', content: recipe.kind === 'text' ? String(sample.input) : JSON.stringify(sample.input) },
          ],
        })
        // A different role or model needs its own trial. A late reply from
        // the old configuration is neither a pass nor a skill defect.
        if (check !== this.#config(recipe)) return { incomplete: 'interrupted', evidence: requestId }
        if (signal?.aborted || this.#stop.signal.aborted || result.kind !== 'answer') {
          const incomplete = signal?.aborted && signal.reason?.name === 'TimeoutError' ? 'timeout'
            : signal?.aborted || this.#stop.signal.aborted || result.kind === 'unknown' ? 'interrupted'
            : result.kind === 'unavailable' && !result.draft ? 'unavailable' : 'incomplete'
          return { incomplete, evidence: requestId }
        }
        const text = result.text.trim().replaceAll('\r\n', '\n')
        const passed = recipe.kind === 'text' ? !!text && text === recipe.expected.replaceAll('\r\n', '\n')
          : text.replace(/\n\s*\n/gu, '\n') === sample.expected
        return { passed, evidence: requestId }
      },
    }
  }

  list() { return this.#skills.list() }

  allowsFeatured(agentId: string, scopeId: string, id: string) {
    const actor = { agentId, scopeId }
    return this.#canRun(actor) && this.#skills.allowsFeatured(actor, id)
  }

  skillsByOrigin(actor: Actor, version: string) { return this.#skills.byOrigin(actor, version) }

  async command(action: string, input: Input, guard?: TrialGuard) {
    if (this.#options.localAccess?.() === false) throw new UserError('离线授权不可用，请重新连接后管理技能')
    return this.#skills.command(action, input, guard)
  }

  suggest(agentId: string, scopeId: string, query: string,
    tuning: Pick<Customization, 'experienceLimit' | 'skillLimit'> = customizationOf(this.#options.settings())): string[] {
    const actor = { agentId, scopeId }
    if (!this.#canRun(actor)) return []
    const includeSkills = this.#enabled(actor, 'skills')
    const includeExperience = this.#enabled(actor, 'experience')
    if (!includeSkills && !includeExperience) return []
    const title = query.split(/\r?\n/u, 1)[0].trim()
    if (!title) return []
    const { manager: skills, recipe } = this.#skills.forSuggestions()
    const { experienceLimit, skillLimit } = tuning
    const lessons = includeExperience ? this.#lessons.findLessons(actor, title, { limit: experienceLimit }) : []
    // Keep the normal search pool for matching, even for a short prompt list.
    const candidates = includeSkills ? skills.search(actor, title, Math.max(8, skillLimit)) : []
    const suggestions = new Set<string>()
    const methodsByLesson = new Map(this.#store.list<Method>(methods).filter(m => m.actor.scopeId === scopeId)
      .map(m => [m.lesson.experienceId, m]))
    const learned = new Set([...methodsByLesson.values()].map(m => m.skill?.skillId))
    for (const ref of candidates) {
      if (includeExperience && learned.has(ref.skillId)) continue
      const method = recipe(ref)
      if (!method) continue
      if (method.kind === 'text') {
        // Ignore weak Han character overlap. A direct name, matching term
        // or a close semantic match can justify offering an optional method.
        const [match] = rankHybrid([{ id: ref.skillId, text: ref.name + ' ' + ref.summary }], title, { embed })
        if (!title.includes(ref.name) && (!match || (match.cosine < 0.75 && match.bm25 < 0.25))) continue
      } else if (!title.includes(ref.name) && !matches(method, title)) continue
      const selected = skills.load(actor, ref)
      suggestions.add('【可选技能 ' + selected.name + ' v' + ref.revision + '】' + selected.instructions)
      if (suggestions.size >= skillLimit) return [...suggestions]
    }
    for (const lesson of lessons) {
      const record = methodsByLesson.get(lesson.experienceId)
      if (!record || !lesson.caseCount || !matches(record.recipe, title)) continue
      if (record.recipe.kind === 'stats' && !this.#enabled(actor, 'tool:text_stats')) continue
      // A learned skill's summary can be identical to its instructions. Do
      // not put a disabled card back into the prompt as an experience hint.
      if (record.skill && record.actor.agentId === actor.agentId &&
          (this.#skills.archived(record.skill.skillId) || !this.#skills.allowsMethod(actor, record.recipe, record.skill))) continue
      const ref = candidates.find(item => item.skillId === record.skill?.skillId)
      if (ref) {
        const selected = skills.load(actor, ref)
        suggestions.add('【可选技能 ' + selected.name + ' v' + ref.revision + '】' + selected.instructions)
      } else {
        const selfOnly = lesson.successCount - this.#accepted.get(actor, lesson).successCount
        suggestions.add('【经验线索，不作硬性要求】' + lesson.methodSummary + '（' +
          lesson.successCount + ' 成，' + lesson.failureCount + ' 败' +
          (selfOnly ? '，其中 ' + selfOnly + ' 次成功仅有程序自评' : '') + '）')
      }
      if (suggestions.size >= skillLimit) break
    }
    return [...suggestions]
  }
}
