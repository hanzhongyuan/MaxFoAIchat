import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DomainStore, SqliteStore } from '../src/kernel/store/index.ts'
import {
  AgentManager, PromptManager, RoleManager,
  type Comparison, type PromptOptions, type ReadOnlyReviewer, type RoleChange,
  type RoleDefinition, type RoleEnvironment, type RoleProbe,
} from '../src/harness/roles/index.ts'

const accountId = 'owner'
const route = { actorId: accountId, spaceId: 'project-A', channel: 'work', purpose: 'report' }
const otherRoute = { ...route, spaceId: 'project-B' }
const request = { ...route, requestId: 'message-1', routeRevision: 1 }

test('HX01 routes, immutable profile history, portable copies and account isolation', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const agents = new AgentManager(db, { accountId, deviceId: 'one' })
  const a = agents.create({ name: '小程', role: '写作', modelRef: 'self', promptRef: 'private' })
  const b = agents.create({ name: '小程', role: '译文' })
  const others = new AgentManager(db, { accountId: 'other', deviceId: 'one' })
  assert.equal(others.list().length, 0)
  assert.throws(() => others.get(a.id))
  assert.throws(() => others.bind(route, a.id))
  const copy = others.copy(a)
  assert.notEqual(copy.id, a.id)
  assert.equal(copy.status, 'disabled')
  assert.equal(copy.ownerId, 'other')
  assert.equal(copy.modelRef, undefined)
  assert.equal(copy.promptRef, undefined)
  assert.deepEqual(agents.template(a.id), { name: '小程', role: '写作', capabilities: [] })
  agents.bind(route, a.id)
  agents.bind(otherRoute, b.id)
  const first = agents.wake(request)
  const second = agents.wake({ ...request, ...otherRoute })
  assert.equal(first.work.agentId, a.id)
  assert.equal(second.work.agentId, b.id)
  assert.notEqual(first.work.id, second.work.id)
  assert.equal(agents.wake(request).work.id, first.work.id)
  agents.edit(a.id, 1, { modelRef: 'new' })
  assert.throws(() => agents.edit(a.id, 1, { modelRef: 'stale' }))
  assert.equal(agents.ticket(first.work.id).configuration.modelRef, 'self')
  assert.equal(agents.wake({ ...request, requestId: 'message-2' }).configuration.modelRef, 'new')
  agents.bind(route, b.id, 1)
  assert.throws(() => agents.wake(request), /Stale route/)
  assert.throws(() => agents.wake({ ...request, routeRevision: 2 }), /Request changed/)
  assert.throws(() => agents.advance(first, 'done'), /Stale route/)
  assert.equal(agents.advance(second, 'done').work.state, 'done')
  assert.throws(() => agents.advance(second, 'done'))
})

test('execution authority moves all running work together and preserves scoped model selections', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  let revoked = false
  const first = new AgentManager(db, { accountId, deviceId: 'original' })
  const other = new AgentManager(db, {
    accountId, deviceId: 'new',
    allowTakeover: (lease, target, proof) => lease.released && target === 'new' && proof === 'confirmed',
    authorize: ({ work }) => !revoked || work.spaceId !== route.spaceId,
  })
  const a = first.create({ name: '小程', role: '写作', modelRef: 'A', reasoning: 'high' })
  first.bind(route, a.id)
  first.bind(otherRoute, a.id)
  const report = first.advance(first.wake(request), 'waiting', 'checkpoint-1')
  const second = first.wake({ ...request, ...otherRoute })
  assert.throws(() => other.takeover(a.id, 1, 'confirmed'))
  first.release(a.id, 1)
  assert.throws(() => first.wake(request))
  assert.throws(() => other.takeover(a.id, 1, 'unconfirmed'))
  const result = other.takeover(a.id, 1, 'confirmed')
  assert.equal(result.lease.generation, 2)
  assert.equal(result.pending.length, 2)
  assert.throws(() => other.takeover(a.id, 1, 'confirmed'))
  assert.throws(() => first.ticket(report.work.id))
  assert.throws(() => other.advance(report, 'done'))
  const resumed = other.ticket(report.work.id)
  assert.equal(resumed.work.state, 'waiting')
  assert.equal(resumed.work.checkpointRef, 'checkpoint-1')
  const updated = other.changeModel(resumed, 'B')
  assert.equal(updated.configuration.modelRef, 'B')
  assert.equal(updated.configuration.reasoning, undefined)
  assert.equal(other.get(a.id).modelRef, 'A')
  assert.equal(other.ticket(second.work.id).configuration.reasoning, 'high')
  revoked = true
  assert.throws(() => other.advance(updated, 'working'), /authorization/)
  other.advance(other.ticket(second.work.id), 'done')
})

test('P06 model overrides follow a task across its runs and never alter another task or the agent default', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const agents = new AgentManager(db, {
    accountId, deviceId: 'desktop', authorize: t => t.configuration.modelRef !== 'blocked',
  })
  const writer = agents.create({ name: '小程', role: '写作', modelRef: 'default', reasoning: 'medium' })
  agents.bind(route, writer.id)
  agents.bind(otherRoute, writer.id)
  const first = agents.wake({ ...request, taskId: 'monthly' })
  const parallel = agents.wake({ ...request, requestId: 'second', taskId: 'monthly' })
  assert.throws(() => agents.changeModel(first, 'blocked'), /authorization/)
  assert.equal(agents.ticket(parallel.work.id).configuration.modelRef, 'default')
  agents.changeModel(first, 'chosen', 'low')
  assert.throws(() => agents.advance(parallel, 'done'), /Expired agent ticket/)
  assert.equal(agents.ticket(parallel.work.id).configuration.modelRef, 'chosen')
  const following = agents.wake({ ...request, requestId: 'follow-up', taskId: 'monthly' })
  assert.equal(following.configuration.reasoning, 'low')
  const weekly = agents.wake({ ...request, requestId: 'weekly', taskId: 'weekly' })
  assert.equal(weekly.configuration.modelRef, 'default')
  const anotherProject = agents.wake({ ...request, ...otherRoute, taskId: 'monthly' })
  assert.equal(anotherProject.configuration.modelRef, 'default')
  assert.equal(agents.get(writer.id).modelRef, 'default')
})

const prompt = { id: 'writer', purpose: 'chat', kind: 'framework' as const, text: '请按{{style}}书写' }
const input = { id: prompt.id, workId: 'report', purpose: prompt.purpose, variables: { style: '正式' } }
const sample = {
  modelRef: 'demo:1', rendererRef: 'renderer:1', variables: input.variables,
  criterion: '收到模拟回执时不执行任何真实动作', mockReceipts: ['unknown'],
}

test('HX12 isolates delayed trials by revision and environment, pins active revisions by work', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  let basis = 'model:1'
  let revoked = false
  const options: PromptOptions = {
    accountId, trialBasis: () => basis, requiresTrial: version => version.kind === 'framework',
    authorize: (action, _version, work) => !revoked || action !== 'read' || work !== 'report',
  }
  const templates = new PromptManager(db, options)
  const first = templates.draft(prompt)
  assert.deepEqual(templates.list(), [])
  assert.throws(() => templates.activate(prompt.id, first.revision), /trial required/)
  const simulated = ({ text, tools }: { text: string; tools: [] }) => {
    assert.equal(tools.length, 0)
    return { output: text, passed: true }
  }
  await templates.trial(prompt.id, first.revision, sample, simulated)
  templates.activate(prompt.id, first.revision)
  assert.equal(templates.render(input).text, '请按正式书写')
  assert.equal(templates.list().length, 1)
  assert.throws(() => templates.render({ ...input, variables: {} }), /style/)
  assert.throws(() => templates.render({ ...input, independentReview: true }))
  assert.throws(() => templates.render({ ...input, purpose: 'embedding' }))
  assert.equal(templates.render({ ...input, variables: { style: '{{external}}' } }).text, '请按{{external}}书写')
  const changed = templates.draft({ ...prompt, text: '仅写摘要' })
  const running = templates.trial(prompt.id, changed.revision, sample, simulated)
  const third = templates.draft({ ...prompt, text: '摘要加正文' }, changed.revision)
  assert.equal((await running).passed, true)
  assert.throws(() => templates.activate(prompt.id, changed.revision), /Draft has changed/)
  assert.throws(() => templates.activate(prompt.id, third.revision), /trial required/)
  assert.equal(templates.get(prompt.id).revision, first.revision)
  await templates.trial(prompt.id, third.revision, sample, simulated)
  basis = 'model:2'
  assert.throws(() => templates.activate(prompt.id, third.revision), /trial required/)
  const failed = await templates.trial(prompt.id, third.revision, sample, () => { throw new Error('private') })
  assert.equal(failed.passed, false)
  assert.doesNotMatch(failed.output, /private/)
  assert.throws(() => templates.activate(prompt.id, third.revision), /trial required/)
  await templates.trial(prompt.id, third.revision, sample, simulated)
  templates.activate(prompt.id, third.revision)
  const reloaded = new PromptManager(db, options)
  assert.equal(reloaded.render(input).revision, first.revision)
  assert.equal(reloaded.render({ ...input, workId: 'new' }).revision, third.revision)
  assert.equal(reloaded.switchToCurrent(input).revision, third.revision)
  assert.throws(() => reloaded.switchToRevision(input, changed.revision), /not activated/)
  assert.equal(reloaded.switchToRevision(input, first.revision).text, '请按正式书写')
  assert.equal(reloaded.render(input).revision, first.revision)
  const copy = reloaded.copy(prompt.id, 'independent')
  const restored = reloaded.restore(prompt.id, first.revision)
  assert.equal(copy.text, '摘要加正文')
  assert.equal(restored.text, prompt.text)
  assert.throws(() => reloaded.activate(prompt.id, restored.revision), /trial required/)
  revoked = true
  assert.throws(() => reloaded.render(input), /unavailable/)
  assert.equal(reloaded.render({ ...input, workId: 'new' }).revision, third.revision)
})

test('Q-14 handles a verified form without a model and blocks writes until a conflict is resolved', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  let permissionRevision = '1'
  let canConfirm = true
  const prompts = new PromptManager(db, {
    accountId, allowConfirmation: () => canConfirm, decisionBasis: () => permissionRevision,
    formVerified: request => request.requirements.every(r => Object.keys(r.fields ?? {}).every(k => k === 'date')),
  })
  const template = prompts.draft({
    id: 'report', kind: 'scene', purpose: 'report', text: '每次列出风险', constraints: { risks: true },
  })
  prompts.activate(template.id, template.revision)
  const form: Comparison = {
    workId: 'weekly', targetId: 'file-1', prompts: [{ id: 'report', purpose: 'report' }],
    requirements: [{ source: 'user', revision: '1', fields: { date: '2026-12-27' } }],
  }
  let reviews = 0
  const reviewer: ReadOnlyReviewer = ({ sources, mode, tools }) => {
    reviews++
    assert.equal(mode, 'read-only')
    assert.deepEqual(tools, [])
    return {
      complete: true,
      assessments: sources.map(({ id, revision }) => ({ id, revision, outcome: 'conflict', reason: '风险栏要求不一致' })),
      action: 'send',
    }
  }
  assert.equal((await prompts.assess(form, reviewer)).status, 'ready')
  const clash: Comparison = { ...form, requirements: [{ source: 'user', revision: '2', fields: { risks: false } }] }
  assert.equal((await prompts.assess(clash, reviewer)).status, 'conflict')
  assert.equal(reviews, 0)
  const request: Comparison = { ...form, requirements: [{ source: 'user', revision: '3', text: '本次不列风险' }] }
  const missing = await prompts.assess(request, () => ({ complete: true, assessments: [] }))
  assert.equal(missing.status, 'review')
  assert.throws(() => prompts.assertReady(request, missing.fingerprint))
  assert.throws(() => prompts.confirm(request, missing.fingerprint, '不列'))
  const conflict = await prompts.assess(request, reviewer)
  assert.equal(conflict.status, 'conflict')
  assert.equal(Object.hasOwn(conflict, 'action'), false)
  assert.throws(() => prompts.assertReady(request, conflict.fingerprint))
  assert.throws(() => prompts.confirm({ ...request, targetId: 'other' }, conflict.fingerprint, '不列'))
  prompts.confirm(request, conflict.fingerprint, '不列')
  const ready = await prompts.assess(request, reviewer)
  assert.equal(reviews, 1)
  assert.equal(prompts.assertReady(request, ready.fingerprint).choice, '不列')
  canConfirm = false
  assert.throws(() => prompts.assertReady(request, ready.fingerprint))
  canConfirm = true
  permissionRevision = '2'
  assert.throws(() => prompts.assertReady(request, ready.fingerprint))
  assert.equal((await prompts.assess(request, reviewer)).status, 'conflict')
  assert.equal(reviews, 2)
})

const definition: RoleDefinition = {
  roleId: 'memory', purpose: 'recall', contract: 'memory@1',
  implementation: 'team', version: '1', publisher: 'test', artifactDigest: 'team-digest',
  schemaVersions: ['fact:1', 'work:1'], capabilities: ['read'],
  dependencies: ['facts'], modelSlots: [{ id: 'recall', inputs: ['text'], reasoning: ['medium'] }],
}

function environment(): RoleEnvironment {
  return {
    purpose: definition.purpose, contract: definition.contract, trusted: true,
    capabilities: ['read'], dependencies: { facts: '1' }, permissionRevision: '1',
    models: { recall: { modelRef: 'private-model:2', reasoning: 'medium', inputs: ['text'], permitted: true } },
  }
}

const program: RoleDefinition = {
  ...definition, version: '2', artifactDigest: 'program-digest', implementation: 'program', modelSlots: [],
}
const probe: RoleProbe = { start: () => true, verify: snapshot => snapshot.records }
function fact(id: string, kind: 'fact' | 'wait' | 'receipt' = 'fact', scopeId = 'A'): RoleChange {
  return { id, expectedRevision: 0, kind: 'set', record: {
    scopeId, kind, schemaVersion: kind === 'fact' ? 'fact:1' : 'work:1', bodyRef: id + '@1',
  } }
}

test('P24/Q-12 restart after a failed projection preserves tombstones and consumes an early reply once', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maxfo-role-'))
  let db = SqliteStore.forAccount(root, accountId)
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const options = { accountId, environment, readyToReplace: () => true }
  let roles = new RoleManager(db, options)
  const roleId = definition.roleId
  const plan = roles.prepare(definition)
  assert.doesNotMatch(JSON.stringify(plan), /private-model/)
  const old = await roles.activate(roleId, plan.bindingId, probe)
  roles.commit(old, 'a', [fact('M42'), fact('M99'), fact('early', 'receipt')])
  roles.commit(old, 'b', [{ id: 'M99', kind: 'delete', expectedRevision: 1, proofRef: 'erased' }, fact('W1', 'wait')])
  await assert.rejects(roles.rebuild(old, () => { throw new Error('index unavailable') }), /index unavailable/)
  const before = roles.snapshot(old)
  assert.equal(before.position, 2)
  assert.equal(before.records.find(r => r.id === 'M99')?.state, 'deleted')
  assert.equal(before.records.find(r => r.id === 'M99')?.bodyRef, undefined)
  assert.throws(() => roles.prepare({ ...program, schemaVersions: ['fact:1'] }), /Unsupported role schema/)
  const candidate = roles.prepare(program)
  db.close()
  db = SqliteStore.forAccount(root, accountId)
  roles = new RoleManager(db, options)
  assert.equal(roles.pending(roleId)?.bindingId, candidate.bindingId)
  let disposed = 0
  await assert.rejects(roles.activate(roleId, candidate.bindingId, {
    ...probe, start: () => false, dispose: () => { disposed++ },
  }), /trial failed/)
  assert.equal(disposed, 1)
  assert.deepEqual(roles.active(roleId), old)
  await assert.rejects(roles.activate(roleId, candidate.bindingId, {
    ...probe, verify: s => s.records.filter(r => r.state !== 'deleted'),
  }), /Incomplete role handoff/)
  assert.deepEqual(roles.snapshot(old), before)
  const active = await roles.activate(roleId, candidate.bindingId, {
    ...probe,
    start: ({ tools, snapshot }) => {
      assert.deepEqual(tools, [])
      assert.equal(roles.active(roleId).bindingId, old.bindingId)
      assert.deepEqual(snapshot, before)
      roles.commit(old, 'c', [fact('M43')])
      return true
    },
  })
  assert.equal(active.generation, 2)
  assert.deepEqual(await roles.activate(roleId, candidate.bindingId, probe), active)
  assert.deepEqual(roles.snapshot(active, 2).records.map(r => r.id), ['M43'])
  assert.throws(() => roles.commit(old, 'old', [fact('M50')]), /Stale role writer/)
  assert.throws(() => roles.commit(active, 'resurrect', [{ ...fact('M99'), expectedRevision: 2 }]), /already closed/)
  const changes: RoleChange[] = [
    { id: 'early', kind: 'consume', expectedRevision: 1, proofRef: 'result' },
    { id: 'W1', kind: 'consume', expectedRevision: 1, proofRef: 'result' },
    fact('result'),
  ]
  assert.throws(() => roles.commit(active, 'broken', [...changes, fact('M42')]))
  assert.equal(roles.snapshot(active).records.find(r => r.id === 'early')?.state, 'active')
  assert.deepEqual(roles.commit(active, 'resolve', changes), { position: 4, duplicate: false })
  db.close()
  db = SqliteStore.forAccount(root, accountId)
  roles = new RoleManager(db, options)
  assert.deepEqual(roles.commit(active, 'resolve', changes), { position: 4, duplicate: true })
  assert.throws(() => roles.commit(active, 'new', changes))
  assert.throws(() => roles.commit(active, 'resolve', [fact('arbitrary')]), /operation changed/)
  const projected: string[] = []
  const rebuilt = await roles.rebuild(active, state => {
    projected.push(...state.records.filter(r => r.state === 'active').map(r => r.id))
  })
  assert.equal(rebuilt.position, 4)
  assert.deepEqual(projected, ['M42', 'M43', 'result'])
})

test('HX21 dependency and model checks reject invalid candidates; summary cursors close on revocation', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const config = environment()
  let allowed = true
  let safePoint = false
  let revision = 1
  let cleanupFailures = 0
  const roles = new RoleManager(db, {
    accountId, environment: () => config, readyToReplace: () => safePoint,
    canRead: (_id, scope, caller) => allowed && caller === 'reader' && scope === 'A',
    readRevision: () => String(revision),
    onProbeCleanupFailure: () => { cleanupFailures++ },
  })
  const roleId = definition.roleId
  assert.throws(() => roles.prepare({ ...definition, modelSlots: [{ id: 'recall', inputs: ['image'] }] }), /recall input image/)
  assert.throws(() => roles.prepare({ ...definition, modelSlots: [{ id: 'planning', inputs: [] }] }), /model planning/)
  assert.throws(() => roles.prepare({ ...definition, modelSlots: [{ id: 'recall', inputs: [], reasoning: ['high'] }] }), /reasoning/)
  const initial = roles.prepare(definition)
  const first = await roles.activate(roleId, initial.bindingId, probe)
  roles.commit(first, 'op', [fact('a'), fact('b'), fact('hidden', 'fact', 'B')])
  const firstPage = roles.summaries(roleId, 'reader', 'A', 1)
  assert.deepEqual(firstPage.items, [{ id: 'a', revision: 1, kind: 'fact' }])
  assert.ok(firstPage.next)
  const secondPage = roles.summaries(roleId, 'reader', 'A', 1, firstPage.next)
  assert.deepEqual(roles.summaries(roleId, 'reader', 'A', 1, firstPage.next), secondPage)
  allowed = false
  assert.throws(() => roles.summaries(roleId, 'reader', 'A', 1, firstPage.next))
  allowed = true
  revision++
  assert.throws(() => roles.summaries(roleId, 'reader', 'A', 1, firstPage.next), /cursor expired/)
  const freshPage = roles.summaries(roleId, 'reader', 'A', 1)
  const plan = roles.prepare(program)
  await assert.rejects(roles.activate(roleId, plan.bindingId, probe), /checkpointed/)
  safePoint = true
  await assert.rejects(roles.activate(roleId, plan.bindingId, {
    ...probe, start: () => { config.dependencies.facts = '2'; return true },
  }), /dependencies changed/)
  config.dependencies.facts = '1'
  assert.equal(roles.active(roleId).definition.implementation, 'team')
  config.models = {}
  const replaced = await roles.activate(roleId, plan.bindingId, {
    ...probe, dispose: () => { throw new Error('cleanup unavailable') },
  })
  assert.equal(cleanupFailures, 1)
  assert.equal(replaced.generation, 2)
  assert.throws(() => roles.summaries(roleId, 'reader', 'A', 1, freshPage.next), /cursor expired/)
  assert.equal(roles.summaries(roleId, 'reader', 'A').items.length, 2)
})

test('Expired references and mid-build changes cannot publish stale role indexes', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  let now = 1
  const roles = new RoleManager(db, { accountId, environment, now: () => now })
  const plan = roles.prepare(program)
  const active = await roles.activate(program.roleId, plan.bindingId, probe)
  const expiring = fact('expiry')
  assert.equal(expiring.kind, 'set')
  expiring.record.expiresAt = 10
  roles.commit(active, 'expire', [expiring])
  await assert.rejects(roles.rebuild(active, () => { now = 10 }), /outdated/)
  const expired = roles.snapshot(active).records[0]
  assert.equal(expired.state, 'expired')
  assert.equal(expired.bodyRef, undefined)
  assert.throws(() => roles.commit(active, 'replay', [{ ...fact('expiry'), expectedRevision: 1 }]), /expired/)
  await assert.rejects(roles.rebuild(active, () => {
    roles.commit(active, 'delete', [{ id: 'expiry', kind: 'delete', expectedRevision: 1, proofRef: 'deleted' }])
  }), /outdated/)
  assert.equal(roles.snapshot(active, 1).records[0]?.state, 'deleted')
})

test('P24/T66 staged domain handoff to a different implementation requires a decoder and all referenced evidence', async t => {
  const db1 = new SqliteStore()
  const db2 = new SqliteStore()
  t.after(() => { db1.close(); db2.close() })
  const source = new DomainStore(db1, accountId, 'role-state', 1)
  const target = new DomainStore(db2, accountId, 'role-state', 2)
  const before = new RoleManager(source, { accountId, environment })
  const local = environment()
  local.models = {}
  const after = new RoleManager(target, { accountId, environment: () => local, readyToReplace: () => true })
  const original = before.prepare(definition)
  const active = await before.activate(definition.roleId, original.bindingId, probe)
  const initial = [fact('old'), fact('new'), fact('early', 'receipt'), fact('required', 'wait')]
  before.commit(active, 'first', initial)
  before.commit(active, 'second', [{ id: 'old', expectedRevision: 1, kind: 'delete', proofRef: 'removed' }])
  const expected = before.snapshot(active)
  const copy = source.snapshot(undefined, 2)
  target.beginImport(copy.manifest, copy.digest)
  copy.chunks.forEach((chunk, i) => target.stageChunk(copy.digest, i, chunk))
  assert.throws(() => target.publish(copy.digest, view => after.verifyImport(
    view, expected.checksum, { ...program, schemaVersions: ['fact:1'] }, () => true,
  )), /schema/)
  assert.throws(() => target.publish(copy.digest, view => after.verifyImport(
    view, expected.checksum, program, record => record.kind !== 'wait',
  )), /evidence unavailable/)
  assert.throws(() => target.publish(copy.digest, view => after.verifyImport(
    view, 'wrong', program, () => true,
  )), /state mismatch/)
  assert.equal(target.head().commitSeq, 0)
  const received: string[] = []
  target.publish(copy.digest, view => after.verifyImport(view, expected.checksum, program, row => {
    received.push(row.bodyRef!)
    return true
  }))
  assert.deepEqual(received.sort(), ['early@1', 'new@1', 'required@1'])
  source.advanceFence(source.head(), 2)
  assert.throws(() => before.commit(active, 'late', [fact('late')]), /fence/)
  assert.throws(() => after.active(definition.roleId), /model/)
  const next = after.prepare(program)
  const receiver = await after.activate(next.definition.roleId, next.bindingId, probe)
  assert.deepEqual(after.commit(receiver, 'first', initial), { duplicate: true, position: 1 })
  assert.equal(after.snapshot(receiver).records.find(row => row.id === 'old')?.state, 'deleted')
  after.commit(receiver, 'pair', [
    { id: 'early', expectedRevision: 1, kind: 'consume', proofRef: 'received' },
    { id: 'required', expectedRevision: 1, kind: 'consume', proofRef: 'received' },
    fact('done'),
  ])
  assert.equal(after.snapshot(receiver).position, 3)
})
