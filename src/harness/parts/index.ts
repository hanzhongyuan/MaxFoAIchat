import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAsyncFunction } from 'node:util/types'
import type { PartFile } from '../../shared/harness-parts.ts'

// The host prepares candidates before any account or component is opened.
const load = createRequire(import.meta.url)
type Source = { path: string, file: string, revision?: string }
let sources = new Map<string, Source>()
const selected = new Map<string, 'class' | 'function'>()
const defaults = new Map<string, string>()
export type PartChoices = Record<string, PartFile | null>
export type TestReport = {
  passed: Record<string, { count: number, titles: string[], file?: string, revision?: string }>
  error?: string
  failed?: string
  name?: string
  completed?: string[]
}

export function parseReport(output: string): TestReport {
  const line = output.split(/\r?\n/).findLast(row => row.startsWith('HARNESS_REPORT '))
  if (!line) throw new HarnessPartError('Harness 测试超时或中断，未启用替换。')
  return JSON.parse(line.slice('HARNESS_REPORT '.length))
}

export class HarnessPartError extends Error {}

function discover() {
  const files = new Map<string, Source>()
  const dir = process.env.MAXFO_HARNESS_DIR
  if (!dir) return files
  try {
    for (const file of readdirSync(dir)) {
      if (file.endsWith('.d.ts') || !/\.(?:[cm]?[jt]s)$/i.test(file)) continue
      const name = /^([a-zA-Z][a-zA-Z0-9]*)\.(?:ts|mts|mjs|js)$/.exec(file)?.[1]
      const path = join(resolve(dir), file)
      if (!name || files.has(name)) {
        throw new HarnessPartError('Harness 替换文件名无效或重复 ' + file)
      }
      files.set(name, { path, file })
    }
  } catch (error) {
    if (error instanceof HarnessPartError) throw error
    throw new HarnessPartError('无法读取 MAXFO_HARNESS_DIR 指定的目录。')
  }
  return files
}

function revision(path: string) { return createHash('sha256').update(readFileSync(path)).digest('hex') }

export function storedFile(root: string, name: string, selected: PartFile) {
  const suffix = /\.(ts|mts|mjs|js)$/.exec(selected.file)?.[1]
  if (!suffix || !/^[0-9a-f]{64}$/.test(selected.revision) || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(name)) {
    throw new HarnessPartError('本机部件文件记录不完整。')
  }
  return join(root, 'files', selected.revision, name + '.' + suffix)
}

// UI choices overlay the command-line directory without changing the user's originals.
export function harnessCandidates(selection?: string) {
  const candidates = discover()
  if (selection) {
    const choices: PartChoices = JSON.parse(readFileSync(selection, 'utf8'))
    for (const [name, part] of Object.entries(choices)) {
      if (part) candidates.set(name, { ...part, path: storedFile(dirname(selection), name, part) })
      else candidates.delete(name)
    }
  }
  return candidates
}

/** The test executable is the only process that may instantiate untested code.
 * It evaluates the same set of files together, using separate in-memory stores.
 * Publish the complete set only after every candidate has a passing report. */
export function prepareHarnessParts(testProgram: URL, selection?: string) {
  const candidates = harnessCandidates(selection)
  if (!candidates.size) return
  if (selected.size) throw new HarnessPartError('请在导入部件之前加载 Harness 配置，并重启进程。')
  const script = fileURLToPath(testProgram)
  if (!process.argv[1] || resolve(process.argv[1]) !== script) {
    const result = spawnSync(process.execPath, [script, '--report', ...(selection ? ['--selection', selection] : [])], {
      windowsHide: true, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, MAXFO_VECTORS_FILE: '' },
    })
    const report = parseReport(result.stdout ?? '')
    if (result.status !== 0 || report.error || !report.passed) {
      throw new HarnessPartError(report.error || 'Harness 测试失败，未启用替换。')
    }
    for (const [name, source] of candidates) {
      const checked = report.passed[name]
      if (!checked?.count || checked.file !== source.file || checked.revision !== revision(source.path) ||
          (source.revision && source.revision !== checked.revision)) {
        throw new HarnessPartError('Harness 部件 ' + name + ' 未通过当前版本的测试，请重试。')
      }
      source.revision = checked.revision
    }
    sources = candidates
    return report
  }
  sources = candidates
}

export function harnessSource(name: string) { return sources.get(name)?.path ?? defaults.get(name) }
export function harnessRevision(name: string) { return sources.get(name)?.revision }

export function validateHarnessParts() {
  for (const name of sources.keys()) {
    if (!selected.has(name)) throw new HarnessPartError('未识别的 Harness 部件 ' + name + '，请检查文件名和大小写。')
  }
}

export function harnessParts() {
  return [...selected].map(([name, kind]) => ({ name, kind, file: sources.get(name)?.file }))
}

function descriptor(target: object, key: string): PropertyDescriptor | undefined {
  for (let row = target; row && row !== Object.prototype; row = Object.getPrototypeOf(row)) {
    const field = Object.getOwnPropertyDescriptor(row, key)
    if (field) return field
  }
}

// Inspect method descriptors without instantiating a manager, touching a Store or
// invoking getters. Inherited public methods are listed separately because their
// base classes also carry TypeScript protected implementation details.
const inherited: Record<string, string[]> = {
  MemoryManager: ['ensureScope', 'reviseScope', 'list', 'read', 'history', 'related', 'pending',
    'basis', 'revalidate', 'lookup', 'search', 'changes', 'snapshot', 'snapshotPages', 'applyControls',
    'receivePage', 'restore'],
  RagIndex: ['upsert', 'reinstate', 'revoke', 'remove', 'applyPage'],
  SkillManager: ['draft', 'copy', 'share', 'revoke', 'forward', 'receive', 'receptions', 'trial',
    'current', 'search', 'history', 'load', 'generate', 'beginTrial', 'trialReport', 'submitTrial',
    'verifyDependency', 'repair'],
  ToolManager: ['register', 'unregister', 'setDiscoveryHook', 'definitions', 'search', 'inspect',
    'find', 'load', 'selected', 'verifyReadResult', 'approve', 'reconcile'],
}

function checkClass(name: string, builtin: Function, replacement: Function) {
  Reflect.construct(Object, [], replacement)
  const methods = [...Object.getOwnPropertyNames(builtin.prototype), ...(inherited[name] ?? [])]
  for (const key of methods) {
    if (key === 'constructor') continue
    const original = descriptor(builtin.prototype, key)
    const next = descriptor(replacement.prototype, key)
    if (!next || (original?.get ? !next.get : typeof next.value !== 'function')) {
      throw new HarnessPartError('Harness 部件 ' + name + ' 缺少原型成员 ' + key + '。')
    }
  }
  for (const key of Object.getOwnPropertyNames(builtin)) {
    if (key === 'length' || key === 'name' || key === 'prototype') continue
    if (typeof descriptor(builtin, key)?.value !== typeof descriptor(replacement, key)?.value) {
      throw new HarnessPartError('Harness 部件 ' + name + ' 缺少静态成员 ' + key + '。')
    }
  }
}

function select<T extends Function>(name: string, kind: 'class' | 'function', builtin: T): T {
  // A fresh module URL may bind a fresh local instance (e.g. a new vocabulary).
  // Reuse the process selection, while still rejecting a conflicting contract.
  if (selected.has(name) && selected.get(name) !== kind) throw new HarnessPartError('Harness 部件类型冲突 ' + name + '。')
  selected.set(name, kind)
  const source = sources.get(name)
  if (!source) return builtin
  try {
    const current = revision(source.path)
    if (source.revision && source.revision !== current) throw new Error()
    source.revision = current
    const mod = load(source.path)
    // Named export for an independent implementation, default factory for a
    // decorator. Factories are synchronous so subclasses bind to the selected base.
    const direct = Object.hasOwn(mod, name)
    if (direct === Object.hasOwn(mod, 'default') || (!direct &&
        (typeof mod.default !== 'function' || isAsyncFunction(mod.default)))) throw new Error()
    const value = direct ? mod[name] : mod.default(builtin)
    if (typeof value !== 'function') throw new Error()
    if (kind === 'class') checkClass(name, builtin, value)
    else if (/^class\b/.test(Function.prototype.toString.call(value)) ||
      (isAsyncFunction(value) && !isAsyncFunction(builtin))) throw new Error()
    return value
  } catch (error) {
    if (error instanceof HarnessPartError) throw error
    throw new HarnessPartError('无法加载 Harness 部件 ' + source.file + '，请检查语法、导出和接口。')
  }
}

export function harnessClass<T extends new (...args: never[]) => object>(name: string, builtin: T, url: string): T {
  defaults.set(name, fileURLToPath(url))
  // The intermediate classes are themselves bases. Their subclasses rely
  // on the original protected hooks as well as the inherited public methods.
  if (name === 'SkillLibrary') inherited.SkillTrials = Object.getOwnPropertyNames(builtin.prototype)
  if (name === 'ToolCatalog') inherited.ToolLedger = Object.getOwnPropertyNames(builtin.prototype)
  return select(name, 'class', builtin)
}

export function harnessFunction<T extends (...args: never[]) => unknown>(name: string, builtin: T, url: string): T {
  defaults.set(name, fileURLToPath(url))
  return select(name, 'function', builtin)
}
