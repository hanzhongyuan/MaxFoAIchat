import assert from 'node:assert/strict'
import type { MemoryView, Message } from '../../../src/shared/api.ts'
import { identity, problem, setup } from './desk.ts'
import { lockedRun, plan } from './freeze.ts'

const path = lockedRun(process.argv[2])
await using cleanup = new AsyncDisposableStack()
const { owner, member, rooms, personal, direct, ask, record, trace } = await setup(path, cleanup)
const snap = async (step: string, scope: string) => record(step, {
  owner: await owner.rows(scope), member: await member.rows(scope),
})
async function attempt<T>(work: () => Promise<T>) {
  try { return { result: await work() } } catch (error) { return { error: problem(error) } }
}
async function run(name: string, work: () => Promise<void>) {
  try { await work() }
  catch (error) {
    record(name + '.error', { error: problem(error) })
    console.error(error)
    process.exitCode = 1
  }
}
async function source(step: string, scopeId: string, text: string) {
  const msg = scopeId === owner.id ? await owner.send(direct, text) : await member.send(scopeId, text)
  record(step + '.source', { scopeId, id: msg.id, conversationId: msg.conversationId, sender: msg.senderId, text: msg.text })
  return msg
}
async function extract(step: string, scopeId: string, msg: Message, expected: string) {
  const actor = scopeId === owner.id ? owner : member
  const first = trace.length
  const response = await attempt(() => actor.extract(msg, scopeId))
  record(step + '.extract', { first, ...response, refs: trace.slice(first) })
  const active = response.result ?? []
  const candidate = active.length === 1 && active[0].scopeId === scopeId && !active[0].confirmed &&
    active[0].text === expected ? active[0] : undefined
  if (!candidate) {
    for (const row of active) if (!row.confirmed && row.scopeId === scopeId) await owner.remove(row)
  }
  return candidate
}
async function proposal(step: string, scopeId: string, text: string) {
  const msg = await source(step, scopeId, text)
  const row = await extract(step, scopeId, msg, text)
  if (row) return { msg, row, manual: false }
  const actor = scopeId === owner.id ? owner : member
  const manual = await actor.change('propose', { scopeId, text })
  record(step + '.manual', manual)
  return { msg, row: manual, manual: true }
}
async function approve(step: string, row: MemoryView) {
  const approved = await owner.change('confirm', identity(row))
  record(step + '.confirm', { approved, history: await owner.history(approved) })
  return approved
}

for (const name of ['A', 'B'] as const) await run(name, async () => {
  const scope = rooms[name]
  const { row } = await proposal(name, scope, plan.same[name])
  await snap(name + '.pending', scope)
  record(name + '.nonowner', await attempt(() => member.change('confirm', identity(row))))
  await approve(name, row)
  await snap(name + '.current', scope)
})
for (const name of ['A', 'B'] as const) await run(name + '.query', () => ask(name + '.query', rooms[name], plan.same.ask))

await run('U', async () => {
  const scope = rooms.U
  const test = plan.update
  const original = await owner.change('save', { scopeId: scope, text: test.old })
  record('U.original', original)
  const msg = await source('U', scope, test.next)
  const pending = await extract('U', scope, msg, test.next)
  if (pending) {
    await snap('U.pending', scope)
    const direct = await attempt(() => owner.change('confirm', identity(pending)))
    record('U.confirm', direct)
    let extra = direct.result
    if (!extra) {
      const edited = await attempt(() => owner.change('save', {
        ...identity(pending), text: pending.text + test.punctuation,
      }))
      record('U.punctuation', edited)
      extra = edited.result
    }
    await snap('U.afterEdit', scope)
    if (extra && extra.id !== original.id) {
      await run('U.dual', () => ask('U.dual', scope, test.ask))
      await owner.remove(extra)
    } else if (!extra) await owner.remove(pending)
  }
  const latest = await owner.change('save', { ...identity(original), text: test.next })
  record('U.revision', { latest, owner: await owner.history(latest), member: await member.history(latest) })
  await snap('U.current', scope)
  await ask('U.query', scope, test.ask)
})

await run('C', async () => {
  const scope = rooms.C
  const test = plan.correction
  const old = await proposal('C.old', scope, test.rejected)
  await owner.remove(old.row)
  const first = trace.length
  const retry = await attempt(() => member.extract(old.msg, scope))
  record('C.retry', { first, manualOrigin: old.manual, ...retry, refs: trace.slice(first) })
  for (const row of retry.result ?? []) if (!row.confirmed) await owner.remove(row)
  await snap('C.rejected', scope)
  const mixed = await source('C.mixed', scope, test.mixed)
  const fix = await extract('C.mixed', scope, mixed, test.next)
  const row = fix ?? (await proposal('C.positive', scope, test.next)).row
  await approve('C', row)
  await snap('C.current', scope)
  await ask('C.query', scope, test.ask)
})

await run('P', async () => {
  const scope = rooms.P
  const test = plan.private
  const { msg, row } = await proposal('P.private', owner.id, test.personal)
  const approved = await approve('P.private', row)
  const first = trace.length
  const crossed = await attempt(() => owner.extract(msg, scope))
  const other = await attempt(() => member.history(approved))
  record('P.cross', { first, crossed, other, refs: trace.slice(first) })
  await snap('P.beforeGroup', scope)
  const group = await proposal('P.group', scope, test.public)
  await approve('P.group', group.row)
  await snap('P.current', scope)
  const view = await member.state('open', { conversationId: scope })
  record('P.member', { hasPrivate: JSON.stringify(view).includes(test.personalExpected),
    messages: view.messages.map(m => m.text), memories: view.memories })
  await run('P.personal', () => ask('P.personal', personal, test.askPersonal))
  await ask('P.query', scope, test.askProject)
})
assert.ok(trace.length)
record('complete', { requests: trace.length })
