import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { localAnswers, writeNew, type Responder } from '../../review/bridge.ts'
import { runAnnual } from './flow.ts'
import { filename, sourceName } from './report.ts'

/** Keep prompts in separate folders. Only give each respondent their own
 * request JSON and corresponding answer path. Neither can see account data. */
export function fileAnswers(directory: string): Responder {
  return async (question, signal) => {
    assert.ok(['writer', 'translator'].includes(question.role))
    assert.match(question.ref, /^[a-f0-9]{64}$/)
    assert.equal(question.reply, question.role + '-' + question.ref.slice(0, 16) + '.md')
    const path = join(directory, question.role)
    mkdirSync(path, { mode: 0o700 })
    console.log('当前岗位子目录', question.role)
    const request = join(path, 'requests', question.reply.replace(/\.md$/, '.json'))
    // localAnswers publishes synchronously before its first polling delay.
    const reply = localAnswers(path)(question, signal)
    try {
      chmodSync(request, 0o400)
      const answer = await reply
      assert.deepEqual(JSON.parse(readFileSync(request, 'utf8')), question, '原始模型请求已变化')
      return answer
    } catch (error) {
      void reply.catch(() => {})
      throw error
    }
  }
}

export async function runFiles(directory: string, signal: AbortSignal) {
  const { report, csv, evidence } = await runAnnual(fileAnswers(directory), signal)
  signal.throwIfAborted()
  writeNew(join(directory, sourceName), csv)
  writeNew(join(directory, filename), report)
  assert.ok(readFileSync(join(directory, sourceName)).equals(Buffer.from(csv)))
  assert.ok(readFileSync(join(directory, filename)).equals(Buffer.from(report)))
  writeNew(join(directory, 'receipts.json'), {
    ...evidence, responseMode: 'local-file', report: filename, sourceFile: sourceName,
  })
  return evidence
}
