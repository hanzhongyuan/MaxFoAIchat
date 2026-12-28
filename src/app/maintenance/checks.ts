import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type BigIntStats } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { sanitizeText } from '../../harness/copies/guard.ts'
import type { Tool } from '../../harness/tools/types.ts'
import { localProcessBudget } from '../../kernel/rpc/index.ts'

// Only host-maintained entries are executable. No filename, glob, command, argument,
// project path or environment variable is ever accepted from the model.
function files(...names: string[]) {
  return Object.freeze(names.map(name => 'tests/' + name + '.test.ts'))
}

export const CHECK_SUITES = Object.freeze({
  kernel: files('kernel-assembly', 'kernel-store', 'kernel-events', 'kernel-effects', 'kernel-rpc', 'kernel-work'),
  harness: files('harness-context', 'harness-copies', 'harness-knowledge', 'harness-mcp', 'harness-memory',
    'harness-model', 'harness-rag', 'harness-roles', 'harness-runtime', 'harness-skills', 'harness-tasks', 'harness-tools'),
  application: files('app-automation', 'app-defaults', 'app-projects', 'app-sync', 'app-workspace',
    'app-maintenance', 'app-maintenance-checks'),
  host: files('host-app', 'host-connectors', 'host-control', 'host-http', 'host-jobs', 'host-learning',
    'host-library', 'host-partners'),
  cloud: files('cloud-auth', 'cloud-chat', 'cloud-control', 'cloud-files', 'cloud-server'),
  review: files('review-materials'),
  regression: files('kernel-review-repro', 'kernel-proposal-binding'),
  interrupted: files('harness-late-ops', 'harness-reviewer-resume'),
  transactions: files('harness-trace'),
  retrieval: files('harness-trace-extra'),
  coverage: files('host-knowledge-gaps'),
  shutdown: files('host-model-roundtrip'),
  guidance: files('host-delete-guidance'),
  discovery: files('host-tool-find-quality', 'host-mcp-find-quality'),
  continuity: files('context-rich-trace'),
  materials: files('insight-context-extra'),
  pagination: files('context-stable-page'),
  clockwork: files('context-clock-rollback'),
  narrowing: files('tool-narrowing','host-tool-find-quality'),
  handover: files('takeover-integrated'),
  retention: files('temporary-tool-integration'),
  vectornoise: files('tool-vector-noise','tool-narrowing','host-tool-find-quality'),
  intentnoise: files('tool-intent-noise','tool-vector-noise','tool-narrowing','host-tool-find-quality'),
  natural: files('tool-natural','tool-intent-noise','tool-vector-noise','tool-narrowing','host-tool-find-quality'),
  pending: files('p37-revocation'),
  latest: files('p36-catalog','harness-mcp'),
  definitions: files('p36-loaded','harness-mcp'),
  lineage: files('p36-history','harness-memory'),
  continuation: files('session-continuation','harness-model'),
  activity: files('summary-export-live','host-app'),
  templates: files('default-role-upgrade','app-defaults','harness-roles'),
  offline: files('offline-policy-review','outbox-assignee'),
  handoff: files('pause-pending-handoff','offline-policy-review'),
  outbox: files('outbox-system-message','outbox-before-upload','outbox-assignee','host-receipt-replay'),
  binding: files('empty-swap-probe','approval-swap-gap','inflight-swap-gap','harness-full-swap','harness-runtime'),
  overlap: files('p36-overlapping-manifests','p36-concurrent-pages','p36-history','host-library'),
  digest: files('offline-forward-digest','offline-forward-boundaries','host-forward','offline-policy-review'),
  focus: files('sync-focus-race','app-sync-recent','app-sync'),
  ruling: files('rework-instruction','app-governance','app-automation'),
  replaymail: files('host-empty-effect-reopen','host-outbound','host-receipt-replay'),
  capture: files('review-capture','review-round','review-verify','review-materials'),
  sharedqueue: files('p36-shared-store','p36-device-interleave','p36-knowledge-handoff','p36-regrant-boundary','p36-withdraw-remainder'),
  mailview: files('host-partial-outbound','host-empty-effect-reopen','host-outbound','harness-model'),
  relayepoch: files('p31-relay-choice','p31-relay-flow','p31-relay-model','p31-relay-cloud','p31-relay-envelope'),
  filelabel: files('attachment-labels','host-attachments'),
  demostats: files('host-demo-stats-input','app-automation','host-task-model','rework-instruction'),
  notify: files('p25-wakeup-burst','cloud-server'),
  memedit: files('memory-amend-conflict','harness-memory','memory-fusion','host-library','host-library-components'),
  rulingcarry: files('ruling-chain-notices','rework-instruction'),
  multifix: files('learning-repeat-correction','host-learning','host-self-assessment','experience-scoring-restart','host-experience-settings'),
  polling: files('ui-polling'),
  bookcoverage: files('knowledge-coverage-message','harness-knowledge'),
  pausenote: files('first-task-failure-notice','app-automation','app-governance','ruling-notice-boundaries','ruling-chain-notices'),
  staleclaim: files('memory-reopen-replace','memory-stale-resolution','memory-amend-conflict','harness-memory','memory-fusion'),
  undolink: files('review-rollback-chain','review-verify','review-history','review-capture','review-frozen'),
  recoverround: files('provider-continuation','skill-reselection','harness-model','model-regeneration','harness-skills','skill-call-boundaries'),
  withdraw: files('p36-device-interleave','p36-knowledge-handoff','p36-concurrent-pages','private-device-origin','host-library'),
  delivery: files('app-workspace-recheck'),
  replay: files('host-receipt-replay'),
})

export type CheckSuite = keyof typeof CHECK_SUITES
export interface CheckPlan {
  readonly suite: CheckSuite
  readonly files: readonly string[]
  readonly projectId: string
  readonly revision: string
}
export interface CheckContext {
  readonly actorId: string
  readonly taskId: string
  readonly operationId: string
  readonly signal?: AbortSignal
  readonly deadline?: number
  /** Optional extra binding when the caller saved a plan during an earlier approval. */
  readonly expectedRevision?: string
}
export interface CheckGrant extends CheckPlan, Pick<CheckContext, 'actorId' | 'taskId' | 'operationId'> {
  readonly stage: 'start' | 'running' | 'return'
}
export interface CheckOptions {
  /** A user-approved, trusted software checkout. A Node test is executable project code. */
  root: string
  authorize?: (request: CheckGrant) => boolean
  timeoutMs?: number
}
export interface CheckEvidence extends CheckPlan {
  runId: string
  startedAt: number
  finishedAt: number
  exitCode: number | null
  runtime: string
  stdoutBytes: number
  stderrBytes: number
  stdoutSha256: string
  stderrSha256: string
}
export type CheckStatus = 'passed' | 'failed' | 'timeout' | 'cancelled' | 'denied' | 'unavailable'
export interface CheckFailure {
  test: string
  file?: string
  line?: number
  column?: number
  code?: string
}
export interface CheckResult {
  suite: CheckSuite
  projectId: string
  revision: string
  status: CheckStatus
  total: number
  passed: number
  failed: number
  skipped: number
  failedTests: string[]
  failures?: CheckFailure[]
  summary: string
  evidence?: CheckEvidence
}

const MAX_OUTPUT = 2 * 1024 * 1024
const MAX_TEST_BYTES = 512 * 1024
const digest = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
const runnerArgs = ['--test', '--test-isolation=none', '--test-concurrency=1', '--test-reporter=tap']
const messages: Record<CheckStatus, string> = {
  passed: '所选测试已通过。', failed: '存在失败用例或测试进程异常退出。',
  timeout: '已超时并停止测试。', cancelled: '已取消本次测试。',
  denied: '测试未获许可，或项目与批准时的版本不一致。',
  unavailable: '无法取得完整的测试结果，请检查项目和本机运行环境。'
}

function validSuite(value: unknown): value is CheckSuite {
  return typeof value === 'string' && Object.hasOwn(CHECK_SUITES, value)
}
function ensure(condition: unknown): asserts condition {
  if (!condition) throw new Error('未获许可的项目或测试档')
}
function identity(info: BigIntStats) {
  return [info.dev, info.ino, info.birthtimeNs].join(':')
}
function directory(path: string) {
  const stat = lstatSync(path, { bigint: true })
  ensure(stat.isDirectory() && !stat.isSymbolicLink() && realpathSync.native(path) === path)
  return identity(stat)
}
function readChecked(path: string) {
  const before = lstatSync(path, { bigint: true })
  ensure(before.isFile() && before.nlink === 1n && realpathSync.native(path) === path)
  const fd = openSync(path, 'r')
  try {
    const info = fstatSync(fd, { bigint: true })
    ensure(info.isFile() && info.nlink === 1n && info.size > 0n && info.size <= MAX_TEST_BYTES &&
      identity(before) === identity(info))
    const bytes = readFileSync(fd)
    const after = fstatSync(fd, { bigint: true })
    ensure(BigInt(bytes.length) === info.size && info.mtimeNs === after.mtimeNs && after.size === info.size)
    return { id: identity(info), bytes }
  } finally { closeSync(fd) }
}

function environment() {
  const temp = tmpdir()
  const env: NodeJS.ProcessEnv = { TEMP: temp, TMP: temp, TMPDIR: temp, NO_COLOR: '1' }
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

function summary(plan: CheckPlan, status: CheckStatus): CheckResult {
  const { projectId, revision, suite } = plan
  return { projectId, revision, suite, status, total: 0, passed: 0, failed: 0, skipped: 0,
    failedTests: [], summary: messages[status] }
}

// Never include arbitrary stderr, YAML error text, stack locations or evaluated
// test names. Only literal source names that also pass the text guard are eligible.
function safeName(name: string, ordinal: string, literals: Set<string>): string {
  if (literals.has(name) && name.length <= 150 && !/[\\/:=\r\n\x00-\x1f@]/u.test(name) &&
      !/(?:\b[A-Za-z0-9_-]{24,}\b|password|secret|authorization|bearer|token|api.?key|密码|口令|令牌|密钥)/iu.test(name)) {
    const guarded = sanitizeText(name, { source: 'tool', maxBytes: 640 })
    if (guarded.status === 'complete' && guarded.text === name) return name
  }
  return '测试用例 #' + ordinal
}

function parseTap(plan: CheckPlan, raw: string, exitCode: number | null, literals: Set<string>): CheckResult {
  const result = summary(plan, exitCode === 0 ? 'unavailable' : 'failed')
  const counts = new Map<string, number>()
  const failures: CheckFailure[] = []
  let current: CheckFailure | undefined
  for (const line of raw.split(/\r?\n/)) {
    const entry = /^# (tests|pass|fail|cancelled|skipped|todo) (\d{1,8})$/.exec(line)
    if (entry) {
      if (counts.has(entry[1])) return result
      counts.set(entry[1], Number(entry[2]))
    }
    const failed = /^\s*not ok (\d{1,8}) - (.*)$/.exec(line)
    if (failed) {
      current = undefined
      if (failures.length < 12) {
        current = { test: safeName(failed[2], failed[1], literals) }
        failures.push(current)
        result.failedTests.push(current.test)
      }
    } else if (current) {
      if (/^\s*\.\.\.$/.test(line)) { current = undefined; continue }
      // Only disclose locations in this suite, never a machine path, stack or message.
      if (/^\s*location: /.test(line)) {
        const loc = /(?:^|\/)(tests\/[a-z-]+\.test\.ts):(\d{1,6}):(\d{1,6})['"]?$/.exec(line.replace(/\\+/g, '/'))
        if (loc && plan.files.includes(loc[1])) {
          current.file = loc[1]
          current.line = Number(loc[2])
          current.column = Number(loc[3])
        }
      }
      const known = /^\s*code: ['"]?(ERR_ASSERTION|ENOENT|EPERM|EACCES|EADDRINUSE|ECONNREFUSED|NETWORK|ERR_MODULE_NOT_FOUND)['"]?$/.exec(line)
      if (known) current.code = known[1]
    }
  }
  if (counts.size !== 6) return result
  const total = counts.get('tests')!
  const passed = counts.get('pass')!
  const failed = counts.get('fail')! + counts.get('cancelled')!
  const skipped = counts.get('skipped')! + counts.get('todo')!
  if (!total || total !== passed + failed + skipped) return result
  const status = exitCode !== 0 || failed || result.failedTests.length ? 'failed' : passed ? 'passed' : 'unavailable'
  return { ...result, total, passed, failed, skipped, status, failures,
    summary: '执行 ' + total + ' 项，通过 ' + passed + ' 项，失败或取消 ' + failed +
      ' 项，跳过或待办 ' + skipped + ' 项。' + (status === 'passed' ? '' : messages[status]) }
}

/**
 * The trusted host selects a checkout once. An approved suite is pinned to its
 * directory identity, package marker and exact test files. Recreate this binding
 * and obtain a new grant after changing those files. No implicit project discovery.
 */
export class ProjectChecks {
  readonly #root: string
  readonly #permit: CheckOptions['authorize']
  readonly #timeout: number
  readonly #projectId: string
  readonly #plans = new Map<CheckSuite, CheckPlan>()
  #running = false

  constructor(options: CheckOptions) {
    const timeout = options.timeoutMs ?? 120_000
    ensure(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 600_000)
    this.#timeout = timeout
    this.#permit = options.authorize
    try {
      ensure(typeof options.root === 'string' && isAbsolute(options.root))
      this.#root = resolve(options.root)
      ensure(!/^[/\\]{2}/u.test(this.#root))
      this.#projectId = this.#inspectRoot()
    } catch { throw new Error('无法核实本地项目目录') }
  }

  #inspectRoot(): string {
    const rootId = directory(this.#root)
    const testId = directory(join(this.#root, 'tests'))
    const marker = readChecked(join(this.#root, 'package.json'))
    const project: unknown = JSON.parse(marker.bytes.toString('utf8').replace(/^\uFEFF/u, ''))
    ensure(project && typeof project === 'object' && 'name' in project && project.name === 'maxfoaichat' &&
      'type' in project && project.type === 'module')
    return digest(JSON.stringify([this.#root, rootId, testId, marker.id, digest(marker.bytes)]))
  }

  #inspect(suite: CheckSuite, literals?: Set<string>): CheckPlan {
    try {
      ensure(validSuite(suite) && this.#inspectRoot() === this.#projectId)
      const files = CHECK_SUITES[suite]
      const items = files.map(path => {
        const { id, bytes } = readChecked(join(this.#root, path))
        if (literals) {
          for (const match of bytes.toString('utf8').matchAll(/^\s*(?:test|it)\(\s*(['"])([^'"\r\n]{1,150})\1/gmu)) {
            literals.add(match[2])
          }
        }
        return [path, id, digest(bytes)]
      })
      const revision = digest(JSON.stringify([this.#projectId, suite, items]))
      return Object.freeze({ suite, files, projectId: this.#projectId, revision })
    } catch { throw new Error('无法核实测试档或文件版本') }
  }

  plan(suite: CheckSuite): CheckPlan {
    const plan = this.#inspect(suite)
    const prior = this.#plans.get(suite)
    ensure(!prior || prior.revision === plan.revision)
    this.#plans.set(suite, plan)
    return plan
  }

  async run(suite: CheckSuite, context: CheckContext): Promise<CheckResult> {
    ensure(validSuite(suite))
    const { actorId, taskId, operationId, signal, expectedRevision } = context
    const deadline = Math.min(context.deadline ?? Infinity, Date.now() + this.#timeout)
    const start = this.#plans.get(suite) ?? { suite, projectId: this.#projectId, revision: '', files: CHECK_SUITES[suite] }
    if (![actorId, taskId, operationId].every(id => typeof id === 'string' && id.trim() && id.length <= 1024) ||
        !Number.isFinite(deadline) || !this.#permit) return summary(start, 'denied')
    if (this.#running) return summary(start, 'unavailable')
    let plan: CheckPlan
    try { plan = this.plan(suite) } catch { return summary(start, 'denied') }
    if (expectedRevision !== undefined && expectedRevision !== plan.revision) return summary(plan, 'denied')
    const permitted = (stage: CheckGrant['stage'], names?: Set<string>) => {
      try {
        return this.#permit?.(Object.freeze({ ...plan, stage, actorId, taskId, operationId })) === true &&
          this.#inspect(suite, names).revision === plan.revision
      } catch { return false }
    }
    this.#running = true
    let release: (() => void) | undefined
    try {
      const names = new Set<string>()
      if (!permitted('start', names)) return summary(plan, 'denied')
      if (signal?.aborted) return summary(plan, 'cancelled')
      if (deadline <= Date.now()) return summary(plan, 'timeout')
      release = localProcessBudget.reserve('tool')
      const runId = randomUUID()
      const startedAt = Date.now()
      const child = spawn(process.execPath, [...runnerArgs, ...plan.files], {
        cwd: this.#root, stdio: ['ignore', 'pipe', 'pipe'], env: environment(), windowsHide: true,
        shell: false, detached: false,
      })
      const stdout = createHash('sha256')
      const stderr = createHash('sha256')
      let stdoutBytes = 0
      let stderrBytes = 0
      const chunks: Buffer[] = []
      let interrupted: CheckStatus | undefined
      const stop = (status: CheckStatus) => {
        if (interrupted) return
        interrupted = status
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
      const cancel = () => stop('cancelled')
      const timeout = setTimeout(() => stop('timeout'), Math.max(1, deadline - Date.now()))
      const guard = setInterval(() => {
        if (!interrupted && !permitted('running')) stop('denied')
      }, 250)
      child.on('error', () => stop('unavailable'))
      child.stdout.on('error', () => stop('unavailable'))
      child.stderr.on('error', () => stop('unavailable'))
      child.stdout.on('data', (chunk: Buffer) => {
        stdout.update(chunk)
        stdoutBytes += chunk.length
        if (stdoutBytes > MAX_OUTPUT) stop('unavailable')
        else chunks.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr.update(chunk)
        stderrBytes += chunk.length
        if (stderrBytes > MAX_OUTPUT) stop('unavailable')
      })
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
      const exitCode = await new Promise<number | null>(resolve => child.once('close', resolve))
      clearTimeout(timeout)
      clearInterval(guard)
      signal?.removeEventListener('abort', cancel)
      const finishedAt = Date.now()
      if (!permitted('return')) interrupted = 'denied'
      if (!child.pid) return summary(plan, 'unavailable')
      const evidence: CheckEvidence = {
        ...plan, runId, startedAt, finishedAt, exitCode, runtime: process.version, stdoutBytes, stderrBytes,
        stdoutSha256: stdout.digest('hex'), stderrSha256: stderr.digest('hex')
      }
      const result = interrupted ? summary(plan, interrupted) : parseTap(plan, Buffer.concat(chunks).toString('utf8'), exitCode, names)
      return { ...result, evidence }
    } catch { return summary(plan, 'unavailable') }
    finally {
      release?.()
      this.#running = false
    }
  }

  tool(): Tool {
    const listed: CheckPlan[] = []
    for (const suite of Object.keys(CHECK_SUITES) as CheckSuite[]) {
      try { listed.push(this.plan(suite)) } catch { /* incomplete checkouts cannot run that suite */ }
    }
    ensure(listed.length)
    const suites = listed.map(plan => plan.suite)
    return {
      name: 'project_checks', service: 'local.maintenance',
      bindingRef: 'checks.' + digest(JSON.stringify(listed)), version: '1.0.0', effect: 'write',
      description: '在用户授权的本机项目运行指定测试档，返回通过数、失败项和运行回执。',
      inputSchema: { type: 'object', additionalProperties: false, required: ['suite'],
        properties: { suite: { type: 'string', enum: [...suites] } } },
      execute: async (args, context) => {
        const suite = args.suite
        if (!Object.hasOwn(args, 'suite') || Object.keys(args).length !== 1 ||
            !validSuite(suite) || !suites.includes(suite)) {
          return { outcome: 'not_started', code: 'INVALID_SUITE' }
        }
        const result = await this.run(suite, context)
        if (!result.evidence) return { outcome: 'not_started', code: 'CHECK_' + result.status.toUpperCase() }
        // A completed tool call is evidence of running a check, not proof the suite passed.
        return { outcome: 'committed', receipt: result.evidence.runId, output: result }
      }
    }
  }
}
