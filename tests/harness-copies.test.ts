import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import {
  RecordGuard, TemporaryCopies, sanitizeText, sanitizeValue,
  type CopyContext, type CopyOptions, type CopyPacket,
} from '../src/harness/copies/index.ts'

const ctx: CopyContext = { actorId: 'alpha', workId: 'W01', runId: 'run1', taskId: 'T1' }
const nextRun = { actorId: 'beta', workId: 'W02', runId: 'run2', taskId: 'T1' }
const report = { sourceId: 'report', version: 'r2', source: 'tool' as const }
const day = 86_400_000

// Observe what crosses the storage boundary, not the archive's private buckets.
class ObservedStore extends SqliteStore {
  writes: string[] = []
  objects = new Map<string, string>()
  failIndex = false
  fullScans = 0
  override list<T>(bucket: string): T[] {
    this.fullScans++
    return super.list<T>(bucket)
  }
  override set<T>(bucket: string, id: string, value: T) {
    this.writes.push(JSON.stringify([bucket, id, value]))
    if (typeof value === 'object' && value && 'text' in value) this.objects.set(id, bucket)
    if (this.failIndex && typeof value === 'object' && value && 'ref' in value) throw new Error('test insert failure')
    super.set(bucket, id, value)
  }
  hasObject(id: string) {
    return this.objects.has(id) && this.get(this.objects.get(id)!, id) !== undefined
  }
}

function setup(t: TestContext, deviceId = 'A', options: Partial<CopyOptions> = {}) {
  const store = new ObservedStore()
  t.after(() => store.close())
  const config: CopyOptions = {
    deviceId, accountId: 'alice', authorize: () => true,
    // Only for the two in-memory peers in this test.
    verifyTransfer: () => true,
    retentionMs: 7 * day, now: () => 10_000, ...options,
  }
  return { store, config, archive: new TemporaryCopies(store, config) }
}

test('P39 byte partitions in output and error records yield the same safe projection on two devices', t => {
  const a = setup(t)
  const b = setup(t, 'B')
  // All values are artificial fixtures, including the string that looks like a secret.
  const fake = 'sk-' + 'example_ONLY_12345'
  const password = '模拟值 / 只有这里有'
  const checksum = '5cb00e90'.repeat(8)
  const plain = [
    'SHA256=' + checksum, 'commit=5906ed43ac74b0e228e61337dd911e1d342b613b',
    'UUID=69203b7d-c20f-4807-ab16-4709734d58b3', 'test=A1_b-test+sample',
    'base64=6L+Z5piv5qih5ouf5pWw5o2u', 'token_count=12', '📎 读取成功',
  ].join('\n')
  const samples = [
    { raw: '第一行\n凭据=' + password + '\n末尾文本', forbidden: password, expect: 'partial', keep: '末尾文本' },
    { raw: 'prefix ' + fake + ' suffix', forbidden: fake, expect: 'partial', keep: 'suffix' },
    { raw: '错误: password="' + password + '"; total=55', forbidden: password, expect: 'partial', keep: 'total=55' },
    { raw: 'Authorization: Bearer ' + fake + '\n合计 135', forbidden: fake, expect: 'partial', keep: '合计 135' },
    { raw: '{"detail":{"password":"' + password + '","rows":402}}', forbidden: password, expect: 'partial', keep: '"rows":402' },
    { raw: '错误：password="' + password + '\n不明确', forbidden: password, expect: 'restricted' },
    { raw: 'Authorization: Bearer\n' + password, forbidden: password, expect: 'restricted' },
    { raw: 'password=' + checksum, forbidden: checksum, expect: 'partial' },
    { raw: plain, expect: 'complete', keep: plain },
  ]
  let partitions = 0
  let leaks = 0
  let falsePositives = 0
  for (const source of ['tool', 'error'] as const) {
    for (const [index, sample] of samples.entries()) {
      const bytes = Buffer.from(sample.raw)
      const expected = sanitizeText(sample.raw, { source })
      assert.equal(expected.status, sample.expect)
      for (let offset = 0; offset <= bytes.length; offset++) {
        const guard = new RecordGuard({ source })
        assert.equal(guard.write(bytes.subarray(0, offset)), undefined)
        assert.equal(JSON.stringify(guard), '{}')
        assert.equal(guard.write(bytes.subarray(offset)), undefined)
        const guarded = guard.finish()
        assert.deepEqual(guarded, expected)
        const ref = a.archive.save(ctx, {
          sourceId: source + index, version: '1', operationId: source + index,
          source, guarded, summary: sample.forbidden ?? '普通文本',
        })
        const packet = a.archive.forSync(ctx, ref.id, 'B')!
        assert.ok(packet)
        assert.ok(['restored', 'unchanged'].includes(b.archive.restore(nextRun, packet)))
        const model = b.archive.read(nextRun, ref.id, { use: 'model' })
        const diagnostic = { status: guarded.status, gaps: guarded.gaps }
        const all = JSON.stringify([guarded, a.archive.read(ctx, ref.id), packet, model, diagnostic,
          a.store.writes, b.store.writes])
        if (sample.forbidden && all.includes(sample.forbidden)) leaks++
        if (sample.keep !== undefined && !model.text?.includes(sample.keep)) falsePositives++
        assert.equal(model.coverage, sample.expect)
        if (sample.expect === 'restricted') {
          assert.equal(packet.body, undefined)
          assert.equal(model.text, undefined)
          assert.ok(model.gaps?.length)
        }
        if (sample.forbidden) assert.ok(model.gaps?.length)
        a.store.writes.length = b.store.writes.length = 0
        partitions++
      }
    }
  }
  assert.equal(a.archive.page(ctx, { query: password }).items.length, 0)
  assert.equal(b.archive.page(nextRun, { query: fake }).items.length, 0)
  assert.equal(b.archive.page(nextRun, { query: checksum }).items.length, 2)
  t.diagnostic(JSON.stringify({ partitions, leaks, falsePositives }))
  assert.equal(leaks, 0)
  assert.equal(falsePositives, 0)
})

test('P39 field meaning outranks string shape and preserves unrelated JSON exactly', () => {
  const value = 'df00c2fe'.repeat(8)
  const structured = JSON.stringify({ sha256: value, password: value, detail: { 口令: value }, count: 1234 })
  const result = sanitizeText(structured)
  assert.equal(result.text.split(value).length - 1, 1)
  assert.equal(JSON.parse(result.text).sha256, value)
  assert.equal(result.gaps.length, 2)
  const original = '{"n":9007199254740993281, "pass\\u0077ord":"test", "password":"test2"}'
  const cleaned = sanitizeText(original)
  assert.equal(cleaned.status, 'partial')
  assert.match(cleaned.text, /9007199254740993281/)
  assert.doesNotMatch(cleaned.text, /test/)
  assert.equal(cleaned.gaps.length, 2)
  const cases = [
    'ERR: password=hidden', 'AUTHORIZATION: Basic hidden', 'prefix x-api-key=hidden; ok=1',
    'https://name:hidden@example.test', 'https://example.test?access_token=hidden&ok=yes',
    'Cookie: id=hidden; other=hidden', '{"clientSecret":{"name":"hidden"},"safe":true}',
    'passwordHash=hidden', 'recovery_words=hidden', 'apiToken=hidden',
    JSON.stringify({ error: JSON.stringify({ 访问令牌: 'hidden' }) }),
  ]
  for (const body of cases) assert.doesNotMatch(JSON.stringify(sanitizeText(body)), /hidden/)
  assert.equal(sanitizeText(value, { field: 'password' }).status, 'restricted')
  for (const source of ['privateKey', 'recovery', 'credential', 'header', 'session', 'file'] as const) {
    assert.equal(sanitizeText(value, { source }).text, '')
  }
  assert.equal(sanitizeText('data:image/png;base64,QQ==').status, 'restricted')
  assert.equal(sanitizeText('-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----').status, 'restricted')
  const safe = sanitizeValue({ headers: { Authorization: 'hidden' }, ok: 4 }, { source: 'tool' })
  assert.deepEqual(safe.value, { headers: { Authorization: '[已隐去]' }, ok: 4 })
  assert.equal(sanitizeValue({ blob: Buffer.from('only for test') }).status, 'restricted')
  const circular: { self?: unknown } = {}
  circular.self = circular
  assert.equal(sanitizeValue(circular).value, null)
})

test('P39 bounds, UTF-8 decoding and unfinished stream faults cannot release prefixes', () => {
  const content = '销售数据 😀'
  const stream = new RecordGuard({ maxBytes: Buffer.byteLength(content) })
  for (const byte of Buffer.from(content)) stream.write(Uint8Array.of(byte))
  assert.equal(stream.finish().text, content)
  assert.throws(() => stream.write('late'))
  assert.throws(() => stream.finish())
  const utf16 = new RecordGuard({ maxBytes: 4 })
  utf16.write('\ud83d')
  utf16.write('\ude00')
  assert.equal(utf16.finish().text, '😀')
  const incomplete = new RecordGuard()
  incomplete.write('do not release')
  incomplete.write(Uint8Array.of(0xe4, 0xb8))
  assert.deepEqual(incomplete.finish(), { status: 'restricted', text: '', gaps: [{ reason: 'encoding' }] })
  const large = new RecordGuard({ maxBytes: 8 })
  large.write('password')
  large.write('=hidden')
  assert.deepEqual(large.finish(), { status: 'restricted', text: '', gaps: [{ reason: 'limit' }] })
  assert.equal(sanitizeText('one\0two').status, 'restricted')
  assert.equal(sanitizeText('后续独立记录').status, 'complete')
})

test('P39 object descriptors apply only to their own values even when the label follows the data', () => {
  const fixture = Buffer.from('not an actual file').toString('base64')
  const output = sanitizeValue({
    values: [
      { value: 'hidden', name: 'password' }, { key: 'api_key', value: 'hidden' },
      { value: fixture, field: 'checksum' }, { data: fixture, type: 'image', mimeType: 'image/png' },
      { resource: { blob: fixture, mimeType: 'application/pdf' } },
      { type: 'text', text: 'plain' }, { type: 'text', text: 'data:application/pdf;base64,' + fixture },
    ],
    keyPem: '-----BEGIN PRIVATE KEY-----\nhidden\n-----END PRIVATE KEY-----',
    id: 'safe',
  })
  assert.equal(output.status, 'partial')
  const serialized = JSON.stringify(output)
  assert.doesNotMatch(serialized, /hidden/)
  assert.equal(serialized.split(fixture).length - 1, 1)
  assert.match(serialized, /plain/)
  assert.match(serialized, /safe/)
  assert.equal(output.gaps.filter(gap => gap.reason === 'file').length, 3)
  assert.equal(output.gaps.filter(gap => gap.reason === 'credential').length, 3)
  let invoked = false
  const secret = { get privateKey() { invoked = true; return 'never read' } }
  assert.equal(sanitizeValue(secret, { source: 'privateKey' }).status, 'restricted')
  assert.equal(invoked, false)
})

test('Direct work stays isolated until explicitly attached. Pages recheck account, scope and purpose.', t => {
  const blocked = new Set<string>()
  const { archive, store, config } = setup(t, 'A', {
    authorize: (_ctx, ref, action) => !blocked.has(ref.sourceId) && action !== 'extract',
  })
  const direct = { workId: 'private', runId: 'r', actorId: 'alpha' }
  const ref = archive.save(direct, { ...report, text: '会话一', summary: '小结' })
  assert.equal(archive.read({ ...direct, workId: 'other' }, ref.id).status, 'unavailable')
  assert.equal(archive.read(ctx, ref.id).status, 'unavailable')
  assert.throws(() => archive.read({ ...direct, taskId: '' }, ref.id))
  assert.equal(archive.attach(direct, ref.id, 'T1').id, ref.id)
  assert.equal(archive.read(direct, ref.id).status, 'unavailable')
  assert.equal(archive.read(nextRun, ref.id).text, '会话一')
  assert.equal(archive.read(nextRun, ref.id, { use: 'extract' }).status, 'unavailable')
  assert.equal(archive.read(nextRun, ref.id, { version: 'r3' }).status, 'wrong-version')
  const second = archive.save(ctx, { ...report, sourceId: 'second', text: '第二份' })
  const third = archive.save(ctx, { ...report, sourceId: 'third', text: '第三份' })
  const page = archive.page(nextRun, { limit: 1 })
  assert.equal(page.next, ref.id)
  assert.equal(page.items[0].summary, '小结')
  assert.ok(!JSON.stringify(page).includes('会话一'))
  blocked.add('second')
  assert.deepEqual(archive.page(nextRun, { after: page.next }).items.map(item => item.id), [third.id])
  assert.equal(archive.read(nextRun, second.id).status, 'unavailable')
  assert.equal(archive.forSync(nextRun, second.id, 'B'), undefined)
  const other = new TemporaryCopies(store, { ...config, accountId: 'bob' })
  assert.equal(other.page(ctx, { after: page.next }).items.length, 0)
  const noPolicy = new TemporaryCopies(store, { ...config, authorize: undefined })
  assert.equal(noPolicy.read(nextRun, ref.id).status, 'unavailable')
  assert.throws(() => noPolicy.save(ctx, { ...report, text: 'x' }))
})

test('Replaying an old direct-work packet or ACK cannot reverse an attachment or waive a shorter lifetime', t => {
  const a = setup(t)
  const b = setup(t, 'B')
  const direct = { workId: 'private', runId: 'r', actorId: 'alpha' }
  const ref = a.archive.save(direct, { ...report, text: '经确认的文字' })
  const old = a.archive.forSync(direct, ref.id, 'B')!
  assert.equal(b.archive.restore(direct, old), 'restored')
  assert.equal(a.archive.acknowledge(direct, old), true)
  a.archive.attach(direct, ref.id, 'T1')
  const attached = a.archive.forSync(ctx, ref.id, 'B')!
  const denyAttach = new TemporaryCopies(b.store, { ...b.config, authorize: (_ctx, _ref, action) => action !== 'attach' })
  assert.equal(denyAttach.restore(nextRun, attached), 'rejected')
  assert.equal(b.archive.restore(nextRun, attached), 'restored')
  assert.equal(b.archive.read(direct, ref.id).status, 'unavailable')
  assert.equal(b.archive.read(nextRun, ref.id).text, '经确认的文字')
  assert.equal(b.archive.restore(direct, old), 'conflict')
  assert.equal(a.archive.acknowledge(ctx, old), false)
  assert.equal(a.archive.acknowledge(ctx, attached), true)
  a.archive.finish(ctx, day)
  assert.equal(a.archive.acknowledge(ctx, attached), false)
  assert.equal(a.archive.read(ctx, ref.id).status, 'local')
  const shorter = a.archive.forSync(ctx, ref.id, 'B')!
  assert.equal(b.archive.restore(nextRun, shorter), 'restored')
  assert.equal(b.archive.restore(nextRun, attached), 'unchanged')
  assert.equal(b.archive.read(nextRun, ref.id).ref?.expiresAt, 10_000 + day)
  assert.equal(a.archive.acknowledge(ctx, shorter), true)
})

test('A page can skip several unauthorized batches without scanning other work or disclosing unauthorized counts', t => {
  const { archive, store } = setup(t, 'A', {
    authorize: (_ctx, ref, action) => action === 'save' || ref.step % 70 === 0,
  })
  for (let step = 1; step <= 150; step++) {
    archive.save(ctx, { ...report, text: '文本 ' + step, summary: '摘要 ' + step, step })
  }
  archive.save({ ...ctx, taskId: 'other' }, { ...report, text: '无关', step: 70 })
  const first = archive.page(nextRun, { limit: 1 })
  assert.equal(first.items[0].step, 70)
  assert.equal(first.hasMore, true)
  const second = archive.page(nextRun, { limit: 1, after: first.next })
  assert.equal(second.items[0].step, 140)
  assert.equal(second.hasMore, false)
  assert.equal(second.next, undefined)
  assert.equal(store.fullScans, 0)
})

test('HX22 missing page or wrong revision is a gap, not evidence for the original file', t => {
  const a = setup(t)
  const b = setup(t, 'B')
  const range = { unit: 'page', from: 2, to: 4 } as const
  const packets: CopyPacket[] = []
  for (const page of [2, 3, 4]) {
    const ref = a.archive.save(ctx, { ...report, text: '正文' + page, step: page,
      range: { unit: 'page', from: page, to: page } })
    const packet = a.archive.forSync(ctx, ref.id, 'B')!
    assert.equal(a.archive.read(ctx, ref.id).status, 'local')
    assert.equal(b.archive.restore(nextRun, packet), 'restored')
    assert.equal(a.archive.acknowledge(ctx, packet), true)
    assert.equal(a.archive.read(ctx, ref.id).status, 'synced')
    assert.equal(b.archive.restore(nextRun, packet), 'unchanged')
    packets.push(packet)
  }
  const third = packets[1].ref.id
  assert.equal(b.archive.read(nextRun, third, { needOriginal: true }).status, 'needs-original')
  assert.ok(b.archive.coverage(nextRun, 'report', 'r2', range).complete)
  b.store.delete(b.store.objects.get(third)!, third)
  b.archive.save(nextRun, { ...report, version: 'r1', range, text: '旧版' })
  assert.equal(b.archive.read(nextRun, third).status, 'missing')
  assert.deepEqual(b.archive.coverage(nextRun, 'report', 'r2', range).missing, [{ unit: 'page', from: 3, to: 3 }])
  assert.equal(b.archive.restore(nextRun, packets[1]), 'restored')
  assert.ok(b.archive.coverage(nextRun, 'report', 'r2', range).complete)
  assert.deepEqual(b.archive.coverage(nextRun, 'report', 'r2', { ...range, from: 1, to: 5 }).missing, [
    { unit: 'page', from: 1, to: 1 }, { unit: 'page', from: 5, to: 5 },
  ])
})

test('No implicit binary, credential, reference-only or local-only data transfer', t => {
  const a = setup(t)
  const b = setup(t, 'B')
  const encoded = Buffer.from('simulated file').toString('base64')
  const file = a.archive.save(ctx, { ...report, source: 'file', text: encoded, summary: encoded })
  assert.equal(a.archive.read(ctx, file.id).status, 'reference')
  assert.equal(a.archive.forSync(ctx, file.id, 'B')?.kind, 'reference')
  assert.throws(() => a.archive.save(ctx, { ...report, source: 'credential', text: encoded }))
  const key = a.archive.save(ctx, { ...report, field: 'accessToken', text: encoded, summary: encoded })
  assert.equal(a.archive.forSync(ctx, key.id, 'B')?.kind, 'restricted')
  assert.ok(!JSON.stringify(a.store.writes).includes(encoded))
  const local = a.archive.save(ctx, { ...report, text: '仅本地', sync: 'local' })
  const derived = a.archive.save(ctx, { ...report, text: '摘要', dependencies: [local.id] })
  assert.equal(a.archive.forSync(ctx, derived.id, 'B'), undefined)
  assert.equal(a.archive.forSync(ctx, local.id, 'B'), undefined)
  const reference = a.archive.save(ctx, { ...report, text: '不可导出', sync: 'reference' })
  const packet = a.archive.forSync(ctx, reference.id, 'B')!
  assert.ok(!JSON.stringify(packet).includes('不可导出'))
  assert.equal(b.archive.restore(nextRun, packet), 'restored')
  assert.equal(b.archive.read(nextRun, reference.id).status, 'reference')
})

test('A failed write cannot orphan text. Duplicate attempts preserve identity and reject a changed body.', t => {
  const { archive, store, config } = setup(t)
  const input = { ...report, operationId: 'op1', text: '统计结果' }
  store.failIndex = true
  assert.throws(() => archive.save(ctx, input), /test insert failure/)
  assert.equal(archive.page(ctx).items.length, 0)
  for (const id of store.objects.keys()) assert.ok(!store.hasObject(id))
  store.failIndex = false
  const ref = archive.save(ctx, input)
  const restart = new TemporaryCopies(store, config)
  assert.equal(restart.save(ctx, input).id, ref.id)
  assert.equal(restart.page(ctx).items.length, 1)
  assert.throws(() => restart.save(ctx, { ...input, text: '被修改' }), /conflict/)
  assert.throws(() => restart.save(ctx, { ...input, version: 'r3' }), /conflict/)
  assert.equal(archive.read(ctx, ref.id).text, '统计结果')
})

test('Retention starts at finish, cannot be extended by replay, and never deletes formal data', t => {
  let now = 10
  const a = setup(t, 'A', { now: () => now })
  const b = setup(t, 'B', { now: () => now })
  a.store.set('outside', 'approved', { text: '独立保留的正式版' })
  const ref = a.archive.save(ctx, { ...report, text: '临时文字' })
  const old = a.archive.forSync(ctx, ref.id, 'B')!
  now += 20 * day
  assert.equal(a.archive.cleanup(), 0)
  const expires = a.archive.finish(ctx)
  assert.equal(expires, now + 7 * day)
  now += day
  assert.equal(a.archive.finish(ctx), expires)
  const packet = a.archive.forSync(ctx, ref.id, 'B')!
  assert.equal(b.archive.restore(nextRun, packet), 'restored')
  assert.equal(b.archive.restore(nextRun, old), 'unchanged')
  now = expires
  assert.equal(b.archive.read(nextRun, ref.id).status, 'expired')
  assert.equal(a.archive.page(ctx).items.length, 0)
  assert.equal(a.archive.cleanup(), 1)
  assert.equal(a.archive.cleanup(), 0)
  assert.ok(!a.store.hasObject(ref.id))
  assert.equal(b.archive.restore(nextRun, old), 'rejected')
  assert.equal(a.archive.forSync(ctx, ref.id, 'B')!.kind, 'expired')
  assert.deepEqual(a.store.get('outside', 'approved'), { text: '独立保留的正式版' })
})

test('Revocation follows dependencies, scope changes and trusted tombstones before further sync', t => {
  let allow = true
  const a = setup(t, 'A', { authorize: (_c, ref, action) => allow || ref.sourceId !== 'report' || action === 'revoke' })
  const b = setup(t, 'B')
  const base = a.archive.save(ctx, { ...report, text: '源文' })
  const derived = a.archive.save(ctx, { ...report, sourceId: 'summary', text: '摘要', dependencies: [base.id] })
  const next = a.archive.save(ctx, { ...report, sourceId: 'draft', text: '草稿', dependencies: [base.id, derived.id] })
  const original = a.archive.forSync(ctx, base.id, 'B')!
  const included = a.archive.forSync(ctx, derived.id, 'B')!
  assert.equal(b.archive.restore(nextRun, included), 'rejected')
  const noProof = new TemporaryCopies(b.store, { ...b.config, verifyTransfer: undefined })
  assert.equal(noProof.restore(nextRun, original), 'rejected')
  assert.equal(b.archive.restore(nextRun, { ...original, to: 'C' }), 'rejected')
  assert.equal(b.archive.restore(nextRun, { ...original, body: { text: '错版', summary: '' } }), 'rejected')
  assert.equal(b.archive.restore(nextRun, original), 'restored')
  assert.equal(b.archive.restore(nextRun, included), 'restored')
  allow = false
  assert.equal(a.archive.read(ctx, next.id).status, 'unavailable')
  assert.equal(a.archive.forSync(ctx, derived.id, 'B'), undefined)
  assert.equal(a.archive.page(ctx).items.length, 0)
  assert.equal(a.archive.invalidate(ctx, base.id), true)
  for (const id of [base.id, derived.id, next.id]) assert.ok(!a.store.hasObject(id))
  allow = true
  const marker = a.archive.forSync(ctx, base.id, 'B')!
  assert.equal(marker.kind, 'revoked')
  assert.equal(b.archive.restore(nextRun, marker), 'restored')
  assert.equal(b.archive.read(nextRun, derived.id).status, 'revoked')
  assert.equal(b.archive.restore(nextRun, original), 'rejected')
  assert.equal(b.archive.restore(nextRun, included), 'rejected')
})
