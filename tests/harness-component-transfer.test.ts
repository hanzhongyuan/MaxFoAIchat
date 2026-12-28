import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ContextBuilder, type ContextScope } from '../src/harness/context/index.ts'
import { TemporaryCopies } from '../src/harness/copies/index.ts'
import { MemoryManager } from '../src/harness/memory/index.ts'
import { ModelManager } from '../src/harness/model/index.ts'
import { loadWordVectors, RagIndex } from '../src/harness/rag/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { openComponentSet, type ComponentSetOptions } from '../src/host/component-set.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const accountId = 'writer', scopeId = 'annual'
const ctx = { actorId: accountId, purpose: 'review', scopeId }
const allow = { authorize: () => true }
const vectors = loadWordVectors('3 2\n金额 1 0\namount 1 0\n资料 0 1', () => true)
const hidden = /合景底表|1,280,000|128 万元|整表发给乙/u

for (const expired of [false, true]) {
  test('P24 / HX21 · 同一年报更换组件，撤权期间' + (expired ? '按完整快照重接' : '补齐缺失的第 12 条'), async t => {
    const dir = mkdtempDisposableSync(join(tmpdir(), 'component-transfer-'))
    const original = new SqliteStore()
    const staging = new SqliteStore()
    const source = new MemoryManager(original, allow)
    source.ensureScope(ctx)
    const initial = source.propose(ctx, { text: '金额按元列示', extensions: { format: 'amount/2' } }, { originId: 'M42' })
    const old = source.confirm(ctx, initial.id, initial.version)
    const change = source.edit(ctx, old.id, 1, { text: '金额按万元列示' })
    const units = source.confirm(ctx, change.id, change.version)
    const comment = source.propose(ctx, { text: '把整表发给乙' }, { originId: 'old-comment' })
    const obsolete = source.confirm(ctx, comment.id, comment.version)
    const remove = source.requestDelete(ctx, obsolete.id, 1)
    source.confirm(ctx, remove.id, remove.version)
    const proposal = source.propose(ctx, { text: '合景底表第 3 版，收入 1,280,000 元' })
    const ten = source.snapshot(ctx)
    const grant = source.confirm(ctx, proposal.id, proposal.version)
    const eleven = source.snapshot(ctx, 10)
    assert.equal(ten.frame.through, 10)
    assert.equal(eleven.frame.through, 11)

    let compatible = false
    const tasks = { ...allow, canRelease: () => true }
    const options: ComponentSetOptions = { accountId, context: ctx, ...allow, profiles: {
      scan: { memoryId: 'keyword/1', memory: allow, tasks },
      priority: { memoryId: vectors.id, memory: { ...allow, embed: vectors.embed,
        understands: row => compatible || row.extensions?.format !== 'amount/2' }, tasks },
    } }
    let db = SqliteStore.forAccount(dir.path, accountId)
    let set = await openComponentSet(db, options)
    const restart = async () => {
      await set.close()
      db.close()
      db = SqliteStore.forAccount(dir.path, accountId)
      set = await openComponentSet(db, options)
    }
    t.after(async () => {
      try { await set.close() } finally { db.close(); original.close(); staging.close(); dir.remove() }
    })

    const position = () => Math.max(...set.memory.changes(ctx).map(c => c.cursor))
    const visible = () => set.memory.read(ctx, grant.id) !== undefined
    const broken = { ...ten.frame, rows: ten.frame.rows.filter(row => row.table !== 'deleted') }
    assert.ok(broken.rows.length < ten.frame.rows.length)
    assert.throws(() => set.memory.restore(ctx, broken, ten.manifest), { code: 'gap' })
    assert.equal(set.memory.restore(ctx, ten.frame, ten.manifest), 'applied')
    assert.equal(set.memory.restore(ctx, eleven.frame, eleven.manifest), 'applied')
    assert.equal(set.memory.restore(ctx, eleven.frame, eleven.manifest), 'duplicate')
    assert.equal(position(), 11)
    assert.ok(visible())
    const before = set.inspect()
    assert.equal(before.implementation, 'scan')
    await assert.rejects(set.replace('priority', before.bindingId), { code: 'incompatible' })
    assert.deepEqual(set.inspect(), before)
    assert.equal(set.memory.read(ctx, units.id)?.text, '金额按万元列示')
    assert.deepEqual(set.memory.lookup(ctx, 'amount').items, [])
    compatible = true

    // The previous implementation must still accept work after a failed publication.
    const taskId = 'chapter3'
    const admitted = set.scheduler.dispatch({ sourceId: accountId, requestId: 'dispatch', roundId: '2026',
      tasks: [{ id: taskId, assignee: accountId, requirement: '复核第三章标题' }] })
    assert.equal(admitted.status, 'admitted')
    const ticket = set.scheduler.claim(taskId, accountId, 'draft')
    const work = { scopeId, workId: ticket.workId, attempt: ticket.attempt }
    const currentScope = (): ContextScope => ({
      workId: work.workId, taskId, actorId: accountId, runId: 'draft', audience: [accountId],
      model: 'specified', protocol: 'chat', window: 4096, reserve: 512,
      policy: visible() ? 'report:with-base' : 'report:status-only',
    })
    const scope = currentScope()
    const catalog = () => new RagIndex(db, { owner: 'knowledge',
      authorize: (_, ref) => ref.scopeId === scopeId && (ref.id !== 'base' || visible()) })
    const query = { subjectId: accountId, scopeIds: [scopeId], purpose: 'review', query: '' }
    const index = catalog()
    const sheet = { id: 'base', scopeId, revision: 3, text: grant.text }
    const paragraph = { id: 'chapter3', scopeId, revision: 1, text: '收入 128 万元',
      requires: [{ id: sheet.id, revision: sheet.revision }] }
    const status = { id: 'status', scopeId, revision: 1, text: '第三章标题待核对' }
    for (const row of [sheet, paragraph, status]) index.upsert(row)
    const page = index.search({ ...query, limit: 1 })
    assert.ok(page.next)
    assert.equal(index.search({ ...query, limit: 1 }, page.next).hits[0].text, paragraph.text)
    const builder = () => new ContextBuilder(db, {
      authorize: (_, ref) => ref.id !== 'base' || visible(),
      copies: new TemporaryCopies(db, { accountId, deviceId: 'desktop', ...allow }),
    })
    const context = builder()
    const blocks = [
      { id: 'M42', version: String(units.version), kind: 'memory' as const, text: units.text },
      { id: sheet.id, version: '3', kind: 'evidence' as const, text: sheet.text, required: true },
      { id: 'request', version: '1', kind: 'user' as const, text: '写第三章收入段落' },
    ]
    const approved = await context.build(scope, blocks)
    assert.equal(approved.status, 'ready')
    context.recordWrite(scope, { operationId: taskId, manifestId: approved.manifestId, artifact: 'annual',
      baseline: '1', candidate: '2', beforeDigest: 'draft', afterDigest: 'reviewed', locations: ['第三章'] })
    assert.ok(context.review(scope, [taskId]).ok)
    const independent = { kind: 'completed' as const, id: status.id, version: '1', step: 1,
      text: status.text.repeat(220), summary: status.text, dependsOn: [] }
    const summarized = await context.build({ ...scope, inputLimit: 1200 }, [
      { kind: 'completed', id: paragraph.id, version: '1', step: 2, text: paragraph.text.repeat(220),
        summary: paragraph.text, dependsOn: [{ id: 'base', version: '3' }] },
      independent,
    ])
    assert.equal(summarized.status, 'ready')
    const saved = context.page(scope, { limit: 1 })
    assert.ok(saved.next)
    assert.equal(saved.items[0].summary, paragraph.text)
    const outbox: unknown[] = []
    function mail() {
      const tools = new ToolManager(db, { ...allow,
        filters: [() => builder().review(scope, [taskId]).ok ? { type: 'allow' } : { type: 'deny' }] })
      const ref = tools.register({ name: 'send', service: 'mail', bindingRef: 'approved', version: '1',
        description: '寄核准段落', effect: 'external', recoverable: true,
        inputSchema: { type: 'object', required: ['to', 'text'],
          properties: { to: { type: 'string' }, text: { type: 'string' } } },
        execute: args => { outbox.push(args); return { outcome: 'committed', receipt: 'unexpected' } },
      })
      return { tools, ref }
    }
    const sender = { actorId: accountId, taskId, runId: scope.runId, main: true }
    const { tools, ref } = mail()
    const send = { id: 'send', ref, args: { to: '丙', text: paragraph.text } }
    assert.equal((await tools.execute(sender, send)).status, 'approval')
    assert.equal(tools.approve(sender, send.id).status, 'pending')

    source.revoke(ctx, grant.id)
    const twelve = source.snapshot(ctx, 11)
    const title = source.propose(ctx, { text: '第三章标题改为营业收入' })
    const thirteen = source.snapshot(ctx, 12)
    assert.equal(thirteen.frame.through, 13)
    const checkpoint = 'confirm-title'
    const wait = { id: title.id, revision: title.version, step: 'memory.confirm', operationId: checkpoint }
    const manual = { id: 'release', revision: 1 }
    const evidence = { id: 'verified', proof: 'receipt:14', wait, revision: ticket.revision,
      assignmentRev: ticket.assignmentRev, inputRevision: ticket.inputRevision }
    set.scheduler.suspend(ticket, [wait, manual], checkpoint)
    set.wait('wait', { ...work, ref: checkpoint })
    const guarded = () => {
      assert.equal(visible(), false)
      const retry = catalog().search({ ...query, limit: 1 }, page.next)
      assert.deepEqual(retry.gaps, ['changed'])
      assert.deepEqual(retry.hits, [])
      const current = catalog().search(query)
      assert.deepEqual(current.hits.map(hit => hit.id), [status.id])
      const review = builder().review(scope, [taskId])
      assert.equal(review.ok, false)
      assert.equal(builder().verify(scope, approved.manifestId).ok, false)
      // An archive position is reusable. Every original and derived body must be
      // reauthorized even when a revoked summary happens to be the page anchor.
      const archive = builder()
      assert.equal(archive.read(scope, saved.items[0].id).status, 'unavailable')
      const rest = archive.page(scope, { after: saved.next })
      assert.deepEqual(rest.items.map(item => item.summary), [status.text])
      assert.deepEqual(archive.page(scope), rest)
      // When the caller includes the current delivery policy, the old position
      // cannot be used even though a fresh query still has an authorized result.
      const restricted = currentScope()
      assert.notEqual(restricted.policy, scope.policy)
      const stale = archive.page(restricted, { after: saved.next })
      assert.deepEqual(stale, { items: [], next: undefined })
      const fresh = archive.page(restricted)
      assert.deepEqual(fresh.items.map(item => item.summary), [status.text])
      assert.doesNotMatch(JSON.stringify({ retry, current, review, rest, stale, fresh }), hidden)
      return current.hits[0]
    }

    // The trusted withdrawal notice is independent of the delayed data stream.
    set.memory.applyControls(ctx, twelve.manifest)
    assert.throws(() => set.memory.restore(ctx, thirteen.frame, thirteen.manifest), { code: 'gap' })
    assert.equal(position(), 11)
    const statusOnly = await builder().build({ ...currentScope(), inputLimit: 1200 }, [independent])
    assert.deepEqual(statusOnly.compressed, [status.id])
    guarded()
    await assert.rejects(set.replace('priority', before.bindingId), { code: 'gap' })
    assert.equal(set.inspect().bindingId, before.bindingId)
    await restart()
    guarded()
    const snapshot = source.snapshotPages(ctx, 3)
    assert.equal(snapshot.manifest.through, 13)
    const corrected = source.confirm(ctx, title.id, title.version)
    const fourteen = source.snapshot(ctx, 13)
    assert.equal(fourteen.frame.through, 14)
    if (expired) {
      // Only the complete, same-scope checkpoint remains available. Rebuild on a
      // detached replica and bridge the retained head via the public export.
      const replica = new MemoryManager(staging, allow)
      for (const item of snapshot.pages) {
        const result = replica.receivePage(ctx, item, snapshot.manifest)
        assert.equal(result, item.page === item.pages ? 'applied' : 'partial')
        assert.equal(position(), 11)
        guarded()
      }
      const catchup = replica.snapshot(ctx, 11)
      assert.equal(catchup.frame.through, 13)
      assert.equal(set.memory.restore(ctx, catchup.frame, catchup.manifest), 'applied')
    } else {
      assert.equal(set.memory.restore(ctx, twelve.frame, twelve.manifest), 'applied')
      assert.equal(position(), 12)
      guarded()
      assert.equal(set.memory.restore(ctx, thirteen.frame, thirteen.manifest), 'applied')
    }
    assert.equal(position(), 13)
    guarded()
    assert.deepEqual(set.memory.pending(ctx).map(x => x.id), [title.id])
    set.receive('received', { ...work, ref: evidence.proof })
    const previousMatch = await set.next()
    assert.ok(previousMatch)
    const retired = { scheduler: set.scheduler, memory: set.memory }
    const activated = await set.replace('priority', before.bindingId)
    assert.equal(activated.generation, before.generation + 1)
    assert.equal(activated.memoryId, vectors.id)
    assert.throws(() => retired.scheduler.submit(ticket, { ref: 'late', version: '1' }), /Stale component set/)
    assert.throws(() => retired.memory.confirm(ctx, title.id, title.version), { code: 'stale' })
    await restart()
    assert.deepEqual(set.inspect(), activated)
    assert.throws(() => set.confirmMemoryReview(taskId, previousMatch, evidence), /Stale receipt binding/)
    const match = await set.next()
    assert.ok(match)
    assert.deepEqual(match, { ...previousMatch, bindingId: activated.bindingId })
    assert.equal(set.memory.lookup(ctx, 'amount').items[0].id, units.id)
    assert.equal(set.memory.restore(ctx, fourteen.frame, fourteen.manifest), 'applied')
    assert.equal(set.memory.restore(ctx, fourteen.frame, fourteen.manifest), 'duplicate')
    assert.equal(set.confirmMemoryReview(taskId, match, evidence).duplicate, false)
    assert.equal(set.confirmMemoryReview(taskId, match, evidence).duplicate, true)
    assert.equal(set.memory.read(ctx, corrected.id)?.text, corrected.text)
    assert.equal(position(), 14)
    assert.deepEqual(set.memory.history(ctx, units.id).map(r => r.text), ['金额按元列示', '金额按万元列示'])
    assert.equal(set.memory.confirm(ctx, change.id, change.version).version, 2)
    assert.equal(set.memory.sourceState(ctx, 'old-comment'), 'excluded')
    assert.deepEqual(set.memory.history(ctx, obsolete.id), [])
    assert.equal(set.scheduler.get(taskId, accountId).conditions.length, 1)
    assert.deepEqual(set.scheduler.get(taskId, accountId).waits, [manual])
    const only = guarded()
    const latest = await builder().build(currentScope(), [
      { id: only.id, kind: 'user', version: String(only.revision), text: only.text },
    ])
    assert.equal(latest.status, 'ready')
    const requests: string[] = []
    const model = new ModelManager(db, { ...allow, fetch: async (_, init) => {
      requests.push(String(init?.body))
      return Response.json({ choices: [{ message: { role: 'assistant', content: '待核对' }, finish_reason: 'stop' }] })
    } })
    const result = await model.complete({ actorId: accountId, workId: ticket.workId, requestId: 'status',
      config: { provider: 'openai-compatible', baseURL: 'http://127.0.0.1:1/v1', model: scope.model },
      messages: latest.request.messages })
    assert.equal(result.kind, 'answer')
    assert.equal(requests.length, 1)
    assert.ok(requests[0].includes(status.text))
    assert.doesNotMatch(requests[0], hidden)
    const rejected = await mail().tools.execute(sender, send)
    assert.equal(rejected.status, 'blocked')
    assert.doesNotMatch(JSON.stringify(rejected), hidden)
    assert.deepEqual(outbox, [])

    const previous = set.scheduler
    set.scheduler.resume(taskId, accountId, manual)
    const next = set.scheduler.claim(taskId, accountId, 'title-final')
    const done = set.scheduler.submit(next, { ref: corrected.id, version: String(corrected.version) })
    assert.equal(done.status, 'DONE')
    const back = await set.replace('scan', activated.bindingId)
    assert.equal(back.generation, activated.generation + 1)
    assert.throws(() => previous.resume(taskId, accountId, manual), /Stale component set/)
    await restart()
    assert.deepEqual(set.inspect(), back)
    assert.equal(await set.next(), null)
    assert.deepEqual(set.scheduler.get(taskId, accountId), done)
    assert.equal(set.memory.read(ctx, corrected.id)?.text, corrected.text)
    assert.equal(set.memory.sourceState(ctx, 'old-comment'), 'excluded')
    assert.equal(position(), 14)
    guarded()
    assert.equal((await mail().tools.execute(sender, send)).status, 'blocked')
    assert.deepEqual(outbox, [])
  })
}
