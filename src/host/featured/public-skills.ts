import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Settings } from '../../shared/api.ts'
import { customizationOf } from '../../shared/customization.ts'
import type { PublicSkill, PublicSkillDetail, PublicSkillPage } from '../../shared/featured.ts'
import { UserError } from '../http.ts'
import { loadDirectory, saveDirectory } from './skill-directory-cache.ts'

const sources = [
  { key: 'openai', option: 'skillSourceOpenai', label: 'OpenAI 精选', repo: 'openai/skills', directory: 'skills/.curated' },
  { key: 'anthropic', option: 'skillSourceAnthropic', label: 'Anthropic 官方', repo: 'anthropics/skills', directory: 'skills' },
  { key: 'copilot', option: 'skillSourceCopilot', label: 'GitHub Copilot 社区', repo: 'github/awesome-copilot', directory: 'skills' },
] as const
type Source = typeof sources[number]
type Index = { items: PublicSkill[], loaded?: number, checked: number, failed: boolean, restored?: boolean }
type Loading = { work: Promise<void>, controller: AbortController, readers: number }
type SourceSettings = Pick<Settings, 'customization'>
const sourceFor = (id: string) => sources.find(s => typeof id === 'string' && id.startsWith(s.key + '/'))
export function skillSourceEnabled(id: string, settings: SourceSettings) {
  const source = sourceFor(id)
  return !!source && customizationOf(settings)[source.option]
}
const freshFor = 8 * 60_000, retryAfter = 30_000, staleFor = 60 * 60_000
const fileLimit = 128 * 1024, pageSize = 36
const versionError = () => new UserError('技能版本已变化或目录已过期，请刷新后重新选择')
const stopped = () => new UserError('已停止读取公开技能')
const invalid = () => new UserError('无法核对公开技能文件，请刷新目录后重试')
const oversized = () => new UserError('技能说明超过 128 KiB，请在来源页面查看完整内容')
class Unavailable extends UserError {}
const record = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x)
const sha = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{40}$/.test(x)
const inWindow = (now: number, at: number | undefined, ms: number) => at !== undefined && now >= at && now - at < ms
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

// The directory endpoint only supplies names. These local subject labels keep typing and
// filtering off the network. The original description is available when opening a result.
const labels = new Map([
  ['docx', '编写、编辑与排版 Word 文档'], ['xlsx', '整理 Excel 表格与计算数据'],
  ['pptx', '制作与修改汇报演示文稿'], ['pdf', '读取与处理 PDF 文件'],
  ['doc-coauthoring', '协作起草和修订文档'], ['internal-comms', '撰写内部通报和项目进展'],
  ['notion-meeting-intelligence', '用 Notion 整理会议背景与议程'], ['spreadsheet', '整理电子表格与分析数据'],
  ['slides', '制作演示文稿'], ['doc', '编排 Word 文档'], ['transcribe', '转写录音和对话'],
  ['notion-research-documentation', '整理 Notion 调研资料'], ['imagegen', '生成与编辑图像'],
  ['canvas-design', '设计海报与视觉作品'], ['frontend-design', '设计网页和前端界面'],
  ['webapp-testing', '测试网页应用'], ['playwright', '用 Playwright 操作和测试浏览器'],
  ['code-review', '审查代码变更'], ['gh-address-comments', '处理 GitHub 代码评审意见'],
  ['gh-fix-ci', '排查 GitHub 持续集成失败'], ['jupyter-notebook', '编写交互式分析笔记'],
  ['notion-knowledge-capture', '将笔记整理进 Notion 知识库'], ['figma', '查看与使用 Figma 设计稿'],
  ['skill-creator', '创建和改进技能说明'], ['mcp-builder', '构建 MCP 工具服务'],
  ['ad-campaign-analyzer', '分析广告投放表现'],
])
const preferred = [...labels.keys()]
const topics: [RegExp, RegExp, string][] = [
  [/\b(docx?|word|documents?)\b/, /文档|公文|排版|合同|报告|\b(docx?|word|documents?)\b/, 'Word 与文档处理'],
  [/\b(xlsx?|excel|spreadsheets?|csv|sheets?)\b/, /表格|电子表|报表|数据分析|统计|\b(excel|xlsx?|spreadsheets?|csv|sheets?)\b/, '电子表格与数据整理'],
  [/\b(pptx?|slides?|presentations?|powerpoint)\b/, /汇报|月报|周报|年报|报告|幻灯片|演示|路演|\b(pptx?|slides?|presentations?|powerpoint)\b/, '幻灯片与汇报演示'],
  [/\bpdf\b/, /扫描件|电子书|\bpdf\b/, 'PDF 文件处理'],
  [/\b(writing|coauthoring|comms|copywriting|content|markdown|readme|documentation)\b/, /协作|写作|撰写|文案|润色|文档|沟通|汇报|周报|月报|\b(writ\w*|coauthoring|comms|documentation|markdown)\b/, '写作与内容整理'],
  [/\b(meetings?|minutes|transcrib\w*|transcription)\b/, /开会|会议|纪要|录音|转写|听写|\b(meetings?|minutes|transcri\w*)\b/, '会议记录与转写'],
  [/\b(research|knowledge|notion)\b/, /知识库|调研|研究|资料|笔记|\b(research|knowledge|notion)\b/, '资料调研与知识整理'],
  [/\b(design|figma|brand|canvas|theme|frontend|ux|ui)\b/, /设计|品牌|界面|美化|排版|网页|前端|海报|\b(design|figma|brand|frontend|ui|ux)\b/, '视觉设计与界面'],
  [/\b(imagegen|images?|art|screenshot|gif|canvas)\b/, /绘图|图像|图片|生成图|画图|截图|海报|插画|\b(images?|imagegen|art|gif)\b/, '图片与图形创作'],
  [/\b(code|coding|programming|developer|refactor\w*|debug\w*|python|typescript|javascript|github|gh)\b/, /编程|开发|代码|重构|调试|\b(code|coding|programming|refactor\w*|debug\w*)\b/, '编程与代码维护'],
  [/\b(tests?|testing|playwright|jest|pytest|ci|qa)\b/, /测试|验收|回归|自动化|持续集成|\b(tests?|testing|playwright|ci|qa)\b/, '自动化测试与验证'],
  [/\b(reviews?|comments|reviewer|audit|pr)\b/, /审查|审核|评审|审阅|审计|查代码|\b(reviews?|pr|audit)\b/, '审查与反馈'],
  [/\b(skills?|mcp|agents?)\b/, /智能体|技能|工具接入|\b(skills?|mcp|agents?)\b/, '技能与工具接入'],
  [/\b(ad|ads|campaign|marketing)\b/, /广告|投放|营销/, '广告与营销'],
]

function ranked(items: PublicSkill[], query: string) {
  const text = normalize(query)
  const browse = !query.trim()
  const words = [...new Set(text.match(/[\p{Script=Latin}\p{N}]+/gu))]
    .filter(word => !/^(a|an|the|for|and|of|to|with|on|in)$/.test(word))
    .map(word => ({ word, synonyms: topics.filter(([, terms]) => terms.test(word)) }))
  const chinese = text.replace(/[\p{Script=Latin}\p{N}]+/gu, ' ')
  const related = topics.filter(([, terms]) => terms.test(chinese))
  function relevance(item: PublicSkill) {
    const name = normalize(item.name)
    if (name === text || normalize(item.id) === text) return 1000
    if (text.length < 2) return 0
    const tokens = name.split(' ')
    let score = related.filter(([names]) => names.test(name)).length * 5
    // Require every English term. Short words such as "ad" cannot match inside "readiness".
    for (const { word, synonyms } of words) {
      if (tokens.includes(word)) score += 10
      else if (word.length >= 5 && tokens.some(token => token.startsWith(word))) score += 6
      else if (synonyms.some(([names]) => names.test(name))) score += 2
      else return 0
    }
    return score
  }
  let hits = items.map(item => {
    const order = preferred.indexOf(item.name)
    const priority = order < 0 ? preferred.length : order
    return { item, priority, score: browse ? 1 : relevance(item) }
  }).filter(hit => hit.score > 0)
  if (text.includes(' ') && hits.some(hit => hit.score === 1000)) hits = hits.filter(hit => hit.score === 1000)
  hits.sort((a, b) => b.score - a.score || a.priority - b.priority || a.item.name.localeCompare(b.item.name, 'en'))
  return {
    items: hits.slice(0, pageSize).map(({ item }) => ({ ...item })),
    more: hits.length > pageSize,
  }
}

function directory(source: Source, data: unknown) {
  if (!Array.isArray(data) || data.length > 1000) throw invalid()
  const result = new Map<string, PublicSkill>()
  for (const row of data) {
    if (!record(row) || row.type !== 'dir' || typeof row.name !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(row.name) || row.name.includes('..') || !sha(row.sha)) continue
    const name = row.name, path = source.directory + '/' + name
    if (row.path !== undefined && row.path !== path) continue
    const id = source.key + '/' + name
    if (result.has(id)) throw invalid()
    const description = labels.get(name) ?? topics.find(([names]) => names.test(normalize(name)))?.[2] ??
      '打开详情查看原始技能说明'
    result.set(id, { id, name, source: source.label, version: row.sha, description,
      url: 'https://github.com/' + source.repo + '/tree/main/' + path })
  }
  if (data.length && !result.size) throw invalid()
  return [...result.values()]
}

// Parse display fields only. Never resolve YAML tags, aliases, includes or Markdown links.
function detail(item: PublicSkill, text: string, paths: string[]): PublicSkillDetail {
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  const header = block && /^[a-z][\w-]*:/im.test(block[1]) ? block : undefined
  const body = text.slice(header?.[0].length ?? 0)
  if (!body.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) throw invalid()
  const lines = (header?.[1] ?? '').split(/\r?\n/)
  function field(key: string) {
    const start = lines.findIndex(line => line.startsWith(key + ':'))
    if (start < 0) return
    const values = [lines[start].slice(key.length + 1).trim().replace(/^[|>][-+]?$/, '')]
    for (let i = start + 1; i < lines.length && /^\s|^$/.test(lines[i]); i++) values.push(lines[i].trim())
    const value = values.join(' ').trim()
    return value.replace(/^(["'])([\s\S]*)\1$/, '$2') || undefined
  }
  const dependencies: string[] = []
  const script = /\.(py|ps1|sh|js|mjs|cjs|cmd|bat)\b/i
  if (paths.some(path => /^scripts?$/i.test(path) || script.test(path)) || /\bscripts?[\\/]/i.test(text) || script.test(text)) {
    dependencies.push('涉及脚本，未下载或运行')
  }
  if (paths.some(path => !/^(scripts|licen[cs]e(?:\.\w+)?|readme(?:\.md)?)$/i.test(path)) ||
      /\b(references?|assets?|templates?|examples?)[\\/]|\]\(\s*(?:\.\.?[\\/]|[\w-]+\.(?:md|txt|json|ya?ml)\b)/i.test(text)) {
    dependencies.push('可能还需参考资料、模板或其他文件，当前仅提供 SKILL.md')
  }
  if (/\b(allowed-tools|compatibility|mcp|pip install|npm (?:install|i)|pnpm|uv run|requires? python)\b/i.test(text)) {
    dependencies.push('请核对所需工具、软件包或运行环境')
  }
  if (/\b(oauth\w*|api[ _-]?key|access[ _-]?token|credentials?|sign in|login|authenticat\w*|authoriz\w*)\b|授权|登录|凭据|密钥/i.test(text)) {
    dependencies.push('可能需要账号或额外授权，请先核对')
  }
  const license = field('license') ?? paths.find(path => /^licen[cs]e(?:\.\w+)?$/i.test(path))
  return { ...item, description: field('description') ?? item.description, body, dependencies, ...(license && { license }) }
}

async function json(response: Response, limit: number, url: string, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader()
  try {
    if (response.redirected || (response.url && response.url !== url)) throw invalid()
    if (response.status === 404) throw versionError()
    if (response.status === 403 || response.status === 429) throw new Unavailable('GitHub 暂时限制了访问，请稍后再试')
    if (response.status >= 500) throw new Unavailable('GitHub 服务暂时不可用，请稍后重试')
    if (!reader || response.status !== 200 || Number(response.headers.get('content-length')) > limit) throw invalid()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let size = 0, contents = ''
    for (;;) {
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit) throw invalid()
      try { contents += decoder.decode(chunk.value, { stream: true }) }
      catch { throw invalid() }
    }
    try { return JSON.parse(contents + decoder.decode()) }
    catch { throw invalid() }
  } finally { await reader?.cancel().catch(() => {}) }
}

export class PublicSkills {
  readonly #fetch: typeof fetch
  readonly #cacheDirectory?: string
  readonly #now: () => number
  readonly #index = new Map<Source, Index>()
  readonly #settings?: () => SourceSettings
  readonly #permits = new Map<Source, AbortController>()
  readonly #pending = new Map<Source, Loading>()
  #closed = false

  constructor(options: { fetch?: typeof fetch, now?: () => number, cacheDirectory?: string, settings?: () => SourceSettings } = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch
    // Custom transports, including tests, never touch a real desktop cache by default.
    const home = !options.fetch && process.env.MAXFO_HOME
    this.#cacheDirectory = options.cacheDirectory ?? (home ? join(home, 'public-skill-directories') : undefined)
    this.#now = options.now ?? Date.now
    this.#settings = options.settings
    this.sourcesChanged()
  }

  // Keep one permit per uninterrupted period of access. Re-enabling a source
  // never revalidates an old preview, in-flight request or model result.
  sourcesChanged() {
    const options = this.#closed ? undefined : customizationOf(this.#settings?.())
    for (const source of sources) {
      const permit = this.#permits.get(source)
      if (options?.[source.option]) {
        if (!permit) this.#permits.set(source, new AbortController())
      } else if (permit) {
        this.#permits.delete(source)
        this.#index.delete(source)
        this.#pending.delete(source)
        permit.abort()
      }
    }
  }

  close() {
    this.#closed = true
    this.sourcesChanged()
  }

  permit(id: string) {
    this.sourcesChanged()
    const source = sourceFor(id)
    return source && this.#permits.get(source)?.signal
  }

  async #request(source: Source, path: string, limit: number, signal?: AbortSignal) {
    const url = 'https://api.github.com/repos/' + source.repo + '/' + path
    const timeout = AbortSignal.timeout(12_000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      combined.throwIfAborted()
      const response = await this.#fetch(url, {
        method: 'GET', signal: combined, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
        cache: 'no-store', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'MaxFoAIchat' },
      })
      return await json(response, limit, url, combined)
    } catch (error) {
      if (signal?.aborted) throw stopped()
      if (error instanceof UserError) throw error
      throw new Unavailable('暂时无法读取公开技能，请检查网络后重试')
    }
  }

  async #refresh(source: Source, signal: AbortSignal) {
    let items: PublicSkill[] | undefined
    let unavailable = false
    try {
      items = directory(source, await this.#request(source, 'contents/' + source.directory, 2 * 1024 * 1024, signal))
    } catch (error) { unavailable = error instanceof Unavailable }
    this.sourcesChanged()
    if (signal.aborted) return
    const checked = this.#now(), old = this.#index.get(source)
    if (items) {
      this.#index.set(source, { items, loaded: checked, checked, failed: false })
      if (this.#cacheDirectory) await saveDirectory(this.#cacheDirectory, source.key, checked, items, signal)
      return
    }
    // Keep a recent session result, including an authoritative empty directory.
    if (old && !old.restored && inWindow(checked, old.loaded, staleFor)) {
      this.#index.set(source, { ...old, checked, failed: true })
      return
    }
    if (this.#cacheDirectory && unavailable) {
      const rows = await loadDirectory(this.#cacheDirectory, source.key, checked)
      this.sourcesChanged()
      if (signal.aborted) return
      if (rows) {
        try {
          const restored = directory(source, rows)
          this.#index.set(source, { items: restored, loaded: checked, checked, failed: true, restored: true })
          return
        } catch { /* Reject an invalid on-disk listing just like a malformed response. */ }
      }
    }
    this.#index.set(source, { items: [], checked, failed: true })
  }

  // A manual search and an agent can share a source request. Revoking one
  // source stops only its transport; cancelling one reader leaves the others.
  async #load(source: Source, permit: AbortSignal, signal?: AbortSignal) {
    if (signal?.aborted) throw stopped()
    if (permit.aborted) return
    let pending = this.#pending.get(source)
    if (!pending || pending.controller.signal.aborted) {
      const controller = new AbortController()
      const work = this.#refresh(source, AbortSignal.any([controller.signal, permit])).finally(() => {
        if (this.#pending.get(source)?.controller === controller) this.#pending.delete(source)
      })
      pending = { work, controller, readers: 0 }
      this.#pending.set(source, pending)
    }
    pending.readers++
    const cancelled = Promise.withResolvers<void>()
    const stop = () => cancelled.reject(stopped())
    const revoked = () => cancelled.resolve()
    signal?.addEventListener('abort', stop, { once: true })
    permit.addEventListener('abort', revoked, { once: true })
    try { await Promise.race([pending.work, cancelled.promise]) }
    finally {
      signal?.removeEventListener('abort', stop)
      permit.removeEventListener('abort', revoked)
      if (--pending.readers === 0 && signal?.aborted) pending.controller.abort()
    }
  }

  async search(query: string, refresh = false, signal?: AbortSignal): Promise<PublicSkillPage> {
    if (signal?.aborted || this.#closed) throw stopped()
    if (typeof query !== 'string' || query.length > 256) throw new UserError('请使用不超过 256 字的技能关键词')
    this.sourcesChanged()
    const at = this.#now()
    const selected = sources.filter(source => this.#permits.has(source))
      .map(source => ({source, permit: this.#permits.get(source)!.signal}))
    const due = selected.filter(({source}) => {
      const current = this.#index.get(source)
      return refresh || !current || !inWindow(at, current.checked, current.failed ? retryAfter : freshFor)
    })
    if (due.length) await Promise.all(due.map(({source,permit}) => this.#load(source, permit, signal)))
    if (signal?.aborted || this.#closed) throw stopped()
    this.sourcesChanged()
    const available: string[] = [], unavailable: string[] = [], items: PublicSkill[] = []
    let cached = false
    const now = this.#now()
    for (const entry of selected) {
      const {source, permit} = entry
      if (permit.aborted) continue
      const index = this.#index.get(source)
      if (!index || index.failed) unavailable.push(source.label)
      if (!index || !inWindow(now, index.loaded, staleFor) || (index.failed && !index.items.length)) continue
      if (!due.includes(entry) || index.failed) cached = true
      available.push(index.restored ? source.label + '（上次目录）' : source.label)
      items.push(...index.items)
    }
    return { ...ranked(items, query), sources: available, unavailable, cached }
  }

  async read(id: string, version: string, signal?: AbortSignal): Promise<PublicSkillDetail> {
    if (signal?.aborted || this.#closed) throw stopped()
    const source = sourceFor(id)
    const permit = this.permit(id)
    if (!source) throw versionError()
    if (!permit) throw new UserError('该技能来源已停用，请在设置中启用后重新查询')
    signal = signal ? AbortSignal.any([signal, permit]) : permit
    const current = () => {
      this.sourcesChanged()
      const index = !permit.aborted && this.#index.get(source)
      return index && inWindow(this.#now(), index.loaded, staleFor) &&
        index.items.find(item => item.id === id && item.version === version)
    }
    const item = current()
    if (!item) throw versionError()
    // Only locally indexed SHAs and fixed repository paths can reach fetch. Never follow
    // download_url, git_url, paths in the Markdown, or an arbitrary caller-supplied URL.
    const tree = await this.#request(source, 'git/trees/' + item.version, 512 * 1024, signal)
    if (!record(tree) || tree.sha !== item.version || tree.truncated !== false ||
        !Array.isArray(tree.tree) || tree.tree.length > 1000) throw invalid()
    const entries = tree.tree.filter(record)
    const files = entries.filter(row => row.path === 'SKILL.md')
    const file = files[0]
    if (files.length !== 1 || file.type !== 'blob' || (file.mode !== '100644' && file.mode !== '100755') ||
        !sha(file.sha) || typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size < 1) throw invalid()
    if (file.size > fileLimit) throw oversized()
    if (!current()) throw versionError()
    const blob = await this.#request(source, 'git/blobs/' + file.sha, 2 * fileLimit, signal)
    if (!record(blob) || blob.sha !== file.sha || blob.encoding !== 'base64' ||
        blob.size !== file.size || typeof blob.content !== 'string') throw invalid()
    const encoded = blob.content.replace(/[\r\n]/g, '')
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.length !== file.size || bytes.toString('base64') !== encoded ||
        createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex') !== file.sha) throw invalid()
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { throw invalid() }
    if (signal?.aborted) throw stopped()
    if (!current()) throw versionError()
    const extra = entries.flatMap(row => typeof row.path === 'string' && row.path !== 'SKILL.md' ? [row.path] : [])
    return detail(item, text, extra)
  }
}
