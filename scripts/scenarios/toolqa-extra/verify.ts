import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import { businessRef, validLookup, type EvalPacket, type EvalReply, type EvalResult } from '../../evals/engine.ts'
import { digest, json, output } from './history.ts'
import { crosscheck } from './reference.ts'
import { prepare } from './run.ts'

const [round, option] = process.argv.slice(2)
assert.match(round, /^round-[a-zA-Z0-9]{6}$/)
assert.ok(!option || option === '--save')
const root = join(output,round), base = join(root,'artifacts/evals')
const dirs = readdirSync(base)
assert.equal(dirs.length,1)
assert.match(dirs[0],/^toolqa-[a-zA-Z0-9]{6}$/)
const run = join(base,dirs[0])
const { chosen, cases, manifest } = prepare()
const { startedAt, node, ...frozen } = json(join(root,'frozen.json'))
assert.deepEqual(frozen,manifest)
const summary = json(join(run,'summary.json'))
assert.deepEqual([summary.attempt,summary.deliveryMode,summary.suite,summary.total],[1,'discover','toolqa',8])
const ledger = new Set<string>(), dates = new Set<string>()
const tools = new Map(cases[0].task.tools!.map(t => [businessRef(t.name), t.name]))
type Result = EvalResult & { number: number, incomplete: boolean, attempt: number, deliveryMode: string }
type Entry = EvalResult['trace'][number]
const valid = (c: Entry) => c.kind === 'business' && c.status === 'succeeded' && !!c.operationId &&
  c.receipt === c.operationId && c.ref === businessRef(c.name)

function reconcile(result: Result, prefix: string, prompt: string) {
  const history: EvalPacket['messages'] = [{ role: 'user', content: prompt }]
  const loaded = new Set(['find_tool'])
  const seen = new Set<string>()
  let noNewCatalogEntry = 0
  let cursor = 0, final = false, catalogValid = true
  for (let turn = 1; turn <= result.turns; turn++) {
    const file = prefix + '-' + String(turn).padStart(2,'0') + '.json'
    const packet: EvalPacket = json(join(run,'requests',file))
    assert.deepEqual([packet.suite,packet.id,packet.turn],['toolqa',result.id,turn])
    assert.deepEqual(packet.messages,history)
    assert.deepEqual(packet.tools.map(t => t.function.name).sort(),[...loaded].sort())
    if (result.incomplete && turn === result.turns) break
    const reply: EvalReply = json(join(run,'answers',file))
    if ('answer' in reply) {
      assert.equal(turn,result.turns)
      assert.equal(reply.answer,result.answer)
      final = true
      continue
    }
    history.push({ role: 'assistant', content: '', tool_calls: reply.calls.map(({ name, args }, j) => ({
      id: 'call_' + turn + '_' + j, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) })
    for (const [j, call] of reply.calls.entries()) {
      const c = result.trace[cursor++]
      assert.deepEqual([c.name,c.args],[call.name,call.args])
      const { status, output, reason, receipt } = c
      history.push({ role: 'tool', tool_call_id: 'call_' + turn + '_' + j,
        content: JSON.stringify({ status, output, reason, receipt }) })
      if (c.kind !== 'catalog') continue
      if (!validLookup(c,tools)) catalogValid = false
      else if (typeof c.args.ref === 'string') {
        const name = tools.get(c.args.ref)!
        if (loaded.has(name)) noNewCatalogEntry++
        loaded.add(name)
      } else if (Array.isArray(output)) {
        const before = seen.size
        for (const item of output) seen.add(item.ref)
        if (before === seen.size) noNewCatalogEntry++
      }
    }
  }
  if (!result.incomplete) assert.equal(cursor,result.trace.length)
  return { final, catalogValid, noNewCatalogEntry }
}

async function verifyCase(i: number) {
  const prefix = String(i+1).padStart(4,'0')
  const result: Result = json(join(run,'results',prefix+'.json'))
  const { task, expected } = cases[i]
  const q = chosen[i]
  const sql = crosscheck(q.qid,q.question)
  assert.equal(sql.label,q.answer)
  assert.equal(task.prompt.split('\n')[0],q.question)
  assert.deepEqual([result.number,result.id,result.attempt,result.deliveryMode],[i+1,q.qid,1,'discover'])
  const { final, catalogValid, noNewCatalogEntry } = reconcile(result,prefix,task.prompt)
  for (const d of sql.dates) dates.add(d)
  for (const c of result.trace) {
    assert.ok(c.operationId && !ledger.has(c.operationId))
    ledger.add(c.operationId)
  }
  const business = result.trace.filter(c => c.kind === 'business')
  const receipts = business.filter(valid).length
  const searches = business.filter(c => valid(c) && c.name === 'open_coffee_table' &&
    same(c.args,{start:q.start,end:q.end}) && same(c.output,sql.index))
  const after = searches.length ? business.slice(business.indexOf(searches[0]) + 1) : []
  const observed = sql.blocks.map((block,j) => {
    const { args, output } = expected[j]
    assert.deepEqual(args,block.args)
    assert.equal(output.count,block.count)
    assert.equal('date' in output ? output.date : undefined,block.date)
    assert.ok(Math.abs(output.value-block.value) < 1e-9)
    const n = after.filter(c => valid(c) && c.name === 'summarize_coffee_block' &&
      same(c.args,args) && same(c.output,output)).length
    return { ...block.args, rows:block.info.rows, observations:block.count, n }
  })
  const missing = observed.filter(b => !b.n)
  const repeatedBusiness = Math.max(0,searches.length-1) + observed.reduce((s,b) => s+Math.max(0,b.n-1),0)
  const otherBusiness = business.length - searches.length - observed.reduce((s,b) => s+b.n,0)
  const evidence = searches.length > 0 && !missing.length
  const match = final && result.answer.trim() === sql.label
  const verified = match && evidence && catalogValid && receipts === business.length
  const row = summary.cases[i]
  assert.deepEqual([row.id,row.turns,row.calls,row.incomplete,row.passed,row.businessPassed],
    [q.qid,result.turns,result.trace.length,result.incomplete,result.score.passed,result.businessScore?.passed])
  assert.equal(verified,row.businessPassed)
  let guards = 0
  if (verified) {
    for (const c of business) {
      const tool = task.tools!.find(t => t.name === c.name)!
      assert.deepEqual(await tool.execute(c.args),c.output)
    }
    assert.deepEqual(await task.score(result.answer,result.trace),result.score)
    assert.deepEqual(await task.score(result.answer,business),result.businessScore)
    const reject = async (trace: Entry[],answer = result.answer) => {
      assert.equal((await task.score(answer,trace)).passed,false)
      guards++
    }
    await reject(business,'wrong_'+result.answer)
    await reject(business.filter(c => c.name !== 'open_coffee_table'))
    await reject([...after,...searches])
    for (const {args} of expected) {
      const change = (f: (c: Entry) => Entry) => business.map(c => same(c.args,args) ? f(c) : c)
      await reject(business.filter(c => !same(c.args,args)))
      await reject(change(c => ({...c,output:{}})))
      await reject(change(c => ({...c,receipt:'wrong'})))
      await reject(change(c => ({...c,args:{...c.args,column:'unrelated'}})))
    }
  }
  return {
    number:i+1, id:q.qid, range:[q.start,q.end], group:manifest.groups.findIndex(g => g.includes(i+1))+1,
    answer:result.answer, official:q.answer, sql:sql.label, match, evidence, verified, guards,
    score:result.score, businessScore:result.businessScore, incomplete:result.incomplete, turns:result.turns,
    catalogValid, noNewCatalogEntry, catalogCalls:result.trace.length-business.length, businessCalls:business.length, receipts,
    repeatedBusiness, otherBusiness, rows:sql.dates.length, observations:sql.observations, blocks:observed.length,
    read:observed.length-missing.length, missing, observed,
  }
}

const checks: Awaited<ReturnType<typeof verifyCase>>[] = []
for (let i = 0; i < cases.length; i++) checks.push(await verifyCase(i))
const total = (f: (r: typeof checks[number]) => number) => checks.reduce((s,r) => s+f(r),0)
assert.equal(total(r => +r.score.passed),summary.passed)
assert.equal(total(r => +r.verified),summary.businessPassed)
assert.equal(total(r => +r.incomplete),summary.incomplete)
assert.equal(ledger.size,summary.calls)
assert.equal(total(r => r.businessCalls),summary.businessCalls)
assert.equal(total(r => r.catalogCalls),summary.catalogCalls)
const files = ['summary.json','summary.md',...['requests','answers','results'].flatMap(folder =>
  readdirSync(join(run,folder)).sort().map(f => folder+'/'+f))]
const hashes = Object.fromEntries(files.map(file => [file,digest(join(run,file))]))
const audit = {
  round, run:dirs[0], startedAt, node, total:checks.length, passed:summary.passed, businessPassed:summary.businessPassed,
  incomplete:summary.incomplete, independent:total(r => +r.verified), match:total(r => +r.match),
  withoutEvidence:total(r => +(r.match && !r.evidence)), turns:total(r => r.turns), calls:ledger.size,
  catalogCalls:summary.catalogCalls, businessCalls:summary.businessCalls, receipts:total(r => r.receipts),
  noNewCatalogEntry:total(r => r.noNewCatalogEntry),
  repeatedBusiness:total(r => r.repeatedBusiness), otherBusiness:total(r => r.otherBusiness),
  rows:total(r => r.rows), uniqueDates:dates.size, observations:total(r => r.observations),
  blocks:total(r => r.blocks), read:total(r => r.read), guards:total(r => r.guards),
}
const report = { ...audit, checks, hashes }
const save = join(root,'audit.json')
if (option) writeFileSync(save,JSON.stringify(report,null,2)+'\n',{ flag:'wx' })
else assert.deepEqual(json(save),report)
console.log(JSON.stringify(audit,null,2))
