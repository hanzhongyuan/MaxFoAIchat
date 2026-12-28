import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { localAnswers } from '../scripts/review/bridge.ts'
import { RoleQueue } from '../scripts/scenarios/roles/index.ts'

test('评审和角色只重试本轮答复文件的临时占用，读取中断后须重新连续稳定两次', async t => {
  using tmp = fs.mkdtempDisposableSync(join(tmpdir(), 'bridge-transient-'))
  const root = fs.realpathSync.native(tmp.path)
  const review = localAnswers(root)
  const roles = new RoleQueue('1', root)
  const cases = [
    { reads: ['ok', 'EBUSY', 'EPERM', 'ok', 'ok'] },
    { reads: ['ok', 'ENOENT', 'ok', 'ok'] },
    { reads: [...Array<string>(8).fill('EBUSY'), 'ok', 'EPERM', 'ok', 'ok'] },
    { reads: Array<string>(9).fill('EPERM'), error: { code: 'EPERM' } },
    { reads: ['directory'], error: { code: 'EBUSY' } },
    { reads: ['EIO'], error: { code: 'EIO' } },
    { reads: ['cancel-busy'], error: { name: 'AbortError' } },
    { reads: ['ok', 'cancel-ok'], error: { name: 'AbortError' } },
  ]
  const attempts = new Map<string, () => void>()
  const original = fs.readFileSync
  const stub = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof original>) => {
    attempts.get(String(args[0]))?.()
    return original(...args)
  })
  syncBuiltinESMExports()
  try {
    const tasks = (['review', 'role'] as const).flatMap(kind => cases.map(async ({ reads, error }, index) => {
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)])
      const ref = String(index + 1).padStart(16, '0')
      const reply = 'review-' + ref + '.md'
      const file = String(index + 1).padStart(2, '0') + '.json'
      const path = kind === 'review' ? join(root, 'answers', reply) : join(roles.directory, 'answers', file)
      let count = 0
      attempts.set(path, () => {
        const event = reads[count++]
        assert.ok(event, '多余的读取 ' + path)
        if (event.startsWith('cancel-')) controller.abort()
        if (event === 'ok' || event === 'cancel-ok') return
        throw Object.assign(new Error('simulated save'), {
          code: event === 'directory' || event === 'cancel-busy' ? 'EBUSY' : event,
          path: event === 'directory' ? dirname(path) : path,
        })
      })
      const input = { model: roles.model, messages: [{ role: 'user', content: '测试' }], tools: [] }
      const pending = kind === 'review'
        ? review({ role: 'review', ref, reply, input }, signal)
        : roles.fetch(roles.endpoint + '/chat/completions', {
          method: 'POST', signal, headers: { 'X-Client-Request-Id': ref }, body: JSON.stringify(input),
        }).then(async response => (await response.json()).choices[0].message.content)
      const answer = '  已完成  '
      fs.writeFileSync(path, kind === 'review' ? answer : JSON.stringify({ answer }))
      if (error) await assert.rejects(pending, error)
      else assert.equal(await pending, answer)
      assert.equal(count, reads.length, kind + ' ' + reads.join(','))
      if (kind === 'role') assert.equal(fs.existsSync(join(roles.directory, 'receipts', file)), !error)
    }))
    for (const result of await Promise.allSettled(tasks)) if (result.status === 'rejected') throw result.reason
  } finally {
    stub.mock.restore()
    syncBuiltinESMExports()
  }
})
