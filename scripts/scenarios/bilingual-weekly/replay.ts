import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fingerprint, type Question, writeNew } from '../../review/bridge.ts'

const root = realpathSync.native(resolve('artifacts/bilingual-weekly'))
const source = process.argv[2]
assert.match(source, /^round-[A-Za-z0-9]{6}$/)
const prior = realpathSync.native(join(root, source))
assert.equal(dirname(prior), root)
const score = JSON.parse(readFileSync(join(prior, 'score.json'), 'utf8'))
assert.ok(score.deliveryVerified && score.prompts.length === 4 && score.receipts.length === 4)
function request(dir: string, name: string) {
  assert.match(name, /^auxiliary-[0-9a-f]{16}\.md$/u)
  const q = JSON.parse(readFileSync(join(dir, 'requests', name.replace(/\.md$/u, '.json')), 'utf8')) as Question
  assert.equal(q.reply, name)
  assert.equal(q.role, 'auxiliary')
  assert.equal(name, q.role + '-' + q.ref.slice(0,16) + '.md')
  return q
}
// The version binds the fresh message id too (src/host/attachments.ts).
// Normalize only that evidence header. Compare the whole CSV, wording and tool definitions.
function stable(q: Question) {
  return { ...q.input, messages: q.input.messages.map(m => ({ ...m,
    content: m.content.replace(/^【原始证据 attachment-[0-9a-f-]{36}@[0-9a-f]{64}】\n/u, '【原始证据】\n'),
  })) }
}
const child = spawn(process.execPath, [join(import.meta.dirname, 'replay-session.ts')], {
  windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
})
const ended = new Promise<number | null>((resolve, reject) => {
  child.once('error', reject)
  child.once('close', code => resolve(code))
})
let dir = '', i = 0
try {
  for await (const line of createInterface({ input: child.stdout! })) {
    console.log(line)
    if (line.startsWith('本轮目录 ')) {
      dir = realpathSync.native(line.slice('本轮目录 '.length))
      assert.ok(dirname(dir) === root && dir !== prior && /^round-[A-Za-z0-9]{6}$/u.test(basename(dir)))
      writeNew(join(dir, 'REPLAY.json'), { source, mode: 'capture-replay', originalReceipts: score.receipts,
        note: '仅重放原轮次实收正文，使用新的产品账号与实际模型请求。合稿另行复核。不计入独立代答次数。' })
    }
    const reply = /→ answers\/(auxiliary-[0-9a-f]{16}\.md)$/u.exec(line)?.[1]
    if (!reply) continue
    assert.ok(dir && i < 4)
    const old = request(prior, score.prompts[i].reply), next = request(dir, reply)
    const witness = score.receipts[i]
    assert.equal(fingerprint(JSON.stringify([witness.transmission, old.role, old.input])), old.ref)
    assert.equal(witness.ref, old.ref)
    assert.notEqual(old.ref, next.ref)
    assert.deepEqual(stable(next), stable(old), '新请求材料、约束或工具变化，停止重放')
    const body = readFileSync(join(prior, 'captured', old.reply))
    assert.equal(fingerprint(body), witness.captured)
    assert.equal(fingerprint(body.toString('utf8').trim()), witness.digest)
    writeNew(join(dir, 'answers', reply), body.toString('utf8'))
    i++
  }
  process.exitCode = (await ended) ?? 1
} catch (error) {
  // A mismatch aborts the isolated child instead of answering a different request.
  if (child.connected) child.send('abort')
  await ended
  throw error
}
