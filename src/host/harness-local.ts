import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HarnessPartError, harnessCandidates, harnessParts, harnessRevision, harnessSource,
  parseReport, prepareHarnessParts, storedFile, validateHarnessParts,
  type PartChoices, type TestReport,
} from '../harness/parts/index.ts'
import type { Input } from '../shared/api.ts'
import type {
  HarnessRecord, HarnessRow, HarnessSource, HarnessView, PartFile,
} from '../shared/harness-parts.ts'
import { datasetPath } from './harness-datasets.ts'
import { UserError } from './http.ts'

const program = new URL('./test-harness.ts', import.meta.url)
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

function read<T>(file: string, fallback: T): T {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback
}

function save(file: string, value: unknown) {
  const temp = file + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify(value), { flag: 'wx', flush: true })
  try { renameSync(temp, file) } finally { rmSync(temp, { force: true }) }
}

// Tests have their own module cache, model fixtures and stores. Do not block
// chat polling, timers or in-flight jobs while a user tries a new source file.
function trial(selection: string, name: string) {
  return new Promise<TestReport>((resolve, reject) => {
    execFile(process.execPath, [fileURLToPath(program), '--report', '--selection', selection, '--part', name], {
      windowsHide: true, timeout: 30_000, encoding: 'utf8', maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      try {
        const result = parseReport(stdout)
        if (error && !result.error) throw new HarnessPartError('测试进程异常退出')
        resolve(result)
      } catch (failure) { reject(failure) }
    })
  })
}

/** Installation-local state shared by the windows of this host. A test may
 * update the next startup selection, never an already-running task's classes. */
export class HarnessDesk {
  readonly #dir: string
  readonly #selection: string
  readonly #journal: string
  readonly #initial: PartChoices
  #choices: PartChoices
  #history: HarnessRecord[]
  #startup: HarnessRecord[] = []
  readonly #blocked = new Set<string>()
  #busy = false
  #catalog?: Promise<HarnessRow[]>

  constructor(home: string) {
    this.#dir = join(home, 'harness')
    this.#selection = join(this.#dir, 'selection.json')
    this.#journal = join(this.#dir, 'history.json')
    this.#initial = read(this.#selection, {})
    this.#choices = { ...this.#initial }
    this.#history = read(this.#journal, [])
  }

  async start() {
    const state = existsSync(this.#selection) ? this.#selection : undefined
    if (!state && !process.env.MAXFO_HARNESS_DIR) return
    let result: TestReport | undefined
    try {
      result = prepareHarnessParts(program, state)
    } catch (error) {
      if (!state || !(error instanceof HarnessPartError)) throw error
      // An upgrade may break yesterday's valid implementation. Keep the local
      // settings page available for repair, without binding any candidate.
      const candidates = harnessCandidates(state)
      this.#startup = Array.from(candidates, ([name, source]) => ({
        at: Date.now(), action: 'startup', name, ok: false, passed: [],
        file: source.file, revision: source.revision,
        message: error.message + ' 本次使用内置实现。',
      }))
      for (const name of candidates.keys()) {
        this.#initial[name] = null
        this.#blocked.add(name)
      }
    }
    await import('./harness-catalog.ts')
    validateHarnessParts()
    if (result) this.#startup = Object.entries(result.passed).map(([name, row]) => ({
      at: Date.now(), action: 'startup', name, ok: true, file: row.file, revision: row.revision,
      passed: row.titles, message: '启动复测通过，已生效。',
    }))
  }

  // The standalone host creates its identity directory atomically on first run.
  // Do not create anything in that directory before the installation is ready.
  recordStartup() {
    if (this.#startup.length) this.#record(this.#startup)
    this.#startup = []
  }

  #record(rows: HarnessRecord[]) {
    mkdirSync(this.#dir, { recursive: true })
    this.#history = [...rows, ...this.#history].slice(0, 500)
    save(this.#journal, this.#history)
  }

  async #load() {
    await import('./harness-catalog.ts')
    return Promise.all(harnessParts().map(async ({ name, file, kind }): Promise<HarnessRow> => {
      const { cases } = await import(await datasetPath(name))
      const revision = harnessRevision(name)
      return { name, kind, tests: Object.keys(cases), ...(file && revision && { active: { file, revision } }) }
    }))
  }

  async view(): Promise<HarnessView> {
    this.recordStartup()
    const catalog = await (this.#catalog ??= this.#load())
    const rows = catalog.map(row => {
      const part = this.#choices[row.name]
      if (part === undefined || part?.revision === row.active?.revision && part?.file === row.active?.file) return row
      return { ...row, pending: part, ...(this.#blocked.has(row.name) && { blocked: true as const }) }
    })
    return { rows, history: this.#history, external: !!process.env.MAXFO_HARNESS_DIR }
  }

  async #source(row: HarnessRow, kind: unknown): Promise<HarnessSource> {
    const { name } = row
    if (kind === 'template') {
      const source = row.kind === 'class'
        ? 'export default Base => class extends Base {\n  // 在这里覆盖需要修改的方法\n}\n'
        : 'export default original => {\n  // 在这里返回自己的函数\n  return original\n}\n'
      return { file: name + '.mjs', source }
    }
    if (kind === 'dataset') {
      const url = new URL(await datasetPath(name), import.meta.url)
      return { file: name + '.test.ts', source: readFileSync(url, 'utf8') }
    }
    const next = kind === 'pending' && row.pending
    const path = next ? storedFile(this.#dir, name, next) : kind === 'active' ? harnessSource(name) : undefined
    if (!path) throw new UserError('没有所选部件的源文件')
    return { file: (next || row.active)?.file ?? name + '.builtin.ts', source: readFileSync(path, 'utf8') }
  }

  async command(action: string, input: Input): Promise<HarnessView | HarnessSource> {
    const view = await this.view()
    if (action === 'harness.list') return view
    const row = view.rows.find(item => item.name === input.name)
    if (!row) throw new UserError('未知的 Harness 部件')
    if (action === 'harness.source') return this.#source(row, input.kind)
    if (this.#busy) throw new UserError('正在测试其他部件，请稍后再试')
    const op = action.slice('harness.'.length)
    if (op !== 'test' && op !== 'install' && op !== 'restore' && op !== 'undo') throw new UserError('未知的部件操作')
    this.#busy = true
    try {
      const { name } = row
      const next = { ...this.#choices }
      let part: PartFile | undefined
      let candidate: string | undefined
      if (op === 'install' || (op === 'test' && input.source !== undefined)) {
        const { file, source } = input
        if (typeof file !== 'string' || !['.ts', '.mts', '.js', '.mjs'].includes(extname(file)) ||
          typeof source !== 'string' || !source.trim()) throw new UserError('请选择有效的 JS 或 TS 源文件')
        part = { file, revision: digest(source) }
        const path = storedFile(this.#dir, name, part)
        mkdirSync(join(this.#dir, 'files', part.revision), { recursive: true })
        if (!existsSync(path)) {
          writeFileSync(path, source, { flag: 'wx' })
          candidate = path
        } else if (digest(readFileSync(path, 'utf8')) !== part.revision) {
          // A cached copy may have been modified outside the application.
          // Restore its original bytes only on explicit resubmission.
          if (op !== 'install') throw new UserError('本机副本已损坏，请用原文件重新测试并启用。')
          const repair = path + '.' + randomUUID()
          writeFileSync(repair, source, { flag: 'wx', flush: true })
          try { renameSync(repair, path) } finally { rmSync(repair, { force: true }) }
        }
        next[name] = part
      } else if (op === 'restore') next[name] = null
      else {
        if (this.#initial[name] === undefined) delete next[name]
        else next[name] = this.#initial[name]
        part = row.active
      }
      const record: HarnessRecord = { name, action: op, at: Date.now(), ...part, ok: false, passed: [], message: '' }
      mkdirSync(this.#dir, { recursive: true })
      const temp = join(this.#dir, 'trial-' + randomUUID() + '.json')
      try {
        writeFileSync(temp, JSON.stringify(next), { flag: 'wx' })
        const report = await trial(temp, name)
        const checked = report.passed[name]
        record.passed = checked?.titles ?? (report.name === name ? report.completed ?? [] : [])
        record.failed = report.failed
        if (report.error || !checked?.count || checked.revision !== part?.revision) {
          record.message = report.error ?? '本次测试未覆盖所选的文件版本。'
        } else {
          if (op !== 'test') {
            renameSync(temp, this.#selection)
            this.#choices = next
            this.#blocked.clear()
            candidate = undefined
          }
          record.ok = true
          record.message = op === 'test' ? '测试通过，未改变配置。' : op === 'undo' ? '已撤销待启用的变更。'
            : '测试通过，重启程序后生效。'
        }
      } catch (error) {
        record.message = error instanceof HarnessPartError ? error.message : '部件测试或保存失败，请核对本机目录。'
      } finally {
        rmSync(temp, { force: true })
        if (candidate) rmSync(candidate, { force: true })
      }
      this.#record([record])
      return await this.view()
    } finally { this.#busy = false }
  }
}
