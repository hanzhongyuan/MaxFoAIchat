import { randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { EvalPacket, EvalReply } from './engine.ts'

const suites = ['bfcl', 'retail', 'dbbench', 'planning', 'ifeval', 'tables', 'toolqa', 'coding', 'dbhard', 'callmix', 'workflows',
  'strictflow', 'dbtransfer', 'fntransfer', 'retailtransfer', 'tabletransfer', 'plantransfer', 'codetransfer']

export function checkSuite(suite: string) {
  if (!suites.includes(suite)) throw new Error('请选择题库 ' + suites.join(' | '))
  return suite
}

function numberPart(n: number, width: number) {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('题号或轮次无效')
  return String(n).padStart(width, '0')
}

function checkDirectory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw new Error('评测目录已变化')
}

// Publish only complete files. A new run has its own directory and never reuses old scores.
function publish(path: string, value: unknown) {
  checkDirectory(dirname(path))
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('评测文件已存在，拒绝覆盖')
  const temp = path + '.' + randomUUID() + '.tmp'
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'
  writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
  renameSync(temp, path)
}

function snapshot(path: string) {
  checkDirectory(dirname(path))
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return
  if (!file.isFile() || file.nlink !== 1 || file.size > 1_048_576 || realpathSync.native(path) !== path) {
    throw new Error('答复必须是本轮目录内不超过 1 MiB 的普通文件')
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(fd)
    if (file.dev !== opened.dev || file.ino !== opened.ino || file.size !== opened.size) return
    return readFileSync(fd, 'utf8').replace(/^\uFEFF/u, '')
  } finally { closeSync(fd) }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validReply(value: unknown): value is EvalReply {
  if (!record(value) || Object.keys(value).length !== 1) return false
  if (typeof value.answer === 'string') return !!value.answer.trim()
  return Array.isArray(value.calls) && value.calls.length > 0 && value.calls.every(call =>
    record(call) && Object.keys(call).length === 2 && typeof call.name === 'string' && call.name.trim() && record(call.args))
}

export function createQueue(suite: string, workspace: string) {
  checkSuite(suite)
  const artifacts = join(realpathSync.native(workspace), 'artifacts')
  const base = join(artifacts, 'evals')
  for (const path of [artifacts, base]) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    checkDirectory(path)
  }
  const directory = mkdtempSync(join(base, suite + '-'))
  const requests = join(directory, 'requests'), answers = join(directory, 'answers'), results = join(directory, 'results')
  for (const folder of [requests, answers, results]) mkdirSync(folder, { mode: 0o700 })

  async function ask(number: number, packet: EvalPacket, signal: AbortSignal): Promise<EvalReply> {
    signal.throwIfAborted()
    if (packet.suite !== suite) throw new Error('答题请求与题库不符')
    const { id, turn, messages, tools } = packet
    const name = numberPart(number, 4) + '-' + numberPart(turn, 2) + '.json'
    const answer = join(answers, name)
    checkDirectory(answers)
    if (lstatSync(answer, { throwIfNoEntry: false })) throw new Error('不接受请求前已存在的答复')
    publish(join(requests, name), { suite, id, turn, messages, tools })
    console.log('requests/' + name, '→ answers/' + name)

    // Allow editors to finish a direct save, including an incomplete JSON fragment.
    let previous: string | undefined
    let sharingFailures = 0
    while (!signal.aborted) {
      await delay(250, undefined, { signal })
      let text: string | undefined
      try {
        text = snapshot(answer)
        sharingFailures = 0
      } catch (error) {
        const { code, path } = error as NodeJS.ErrnoException
        // An editor can briefly lock the reply on Windows or swap it after
        // lstat. Never accept a sample from the other side of an interrupted read.
        previous = undefined
        if (code === 'ENOENT') continue
        if (path === answer && (code === 'EBUSY' || code === 'EPERM') && ++sharingFailures <= 8) continue
        throw error
      }
      if (!text || text !== previous) { previous = text; continue }
      let value: unknown
      try { value = JSON.parse(text) } catch { continue }
      if (!validReply(value)) throw new Error('答复需要非空 answer 或非空 calls 数组')
      return value
    }
    throw new Error('本轮未收到有效答复')
  }

  return {
    directory, ask,
    save(number: number, result: unknown) {
      publish(join(results, numberPart(number, 4) + '.json'), result)
    },
    summarize(summary: unknown, markdown: string) {
      publish(join(directory, 'summary.json'), summary)
      publish(join(directory, 'summary.md'), markdown)
    },
  }
}
