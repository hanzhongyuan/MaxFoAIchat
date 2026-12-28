import { sample as fresh } from '../longmem-fresh/plan.ts'
import assert from 'node:assert/strict'
import { readFileSync, mkdirSync } from 'node:fs'
import { writeNew } from '../../review/bridge.ts'
import { resolve } from 'node:path'
import { cache, sample as earlier, sha256, source, type Input, type Key } from '../longmem/data.ts'
import { loadTrials } from '../retrieval-pressure/cases.ts'

import { sample as additional } from '../longmem-additional/plan.ts'
import { holdout } from '../retrieval-pressure/holdout.ts'

import { sample as unseen } from '../longmem-unseen/plan.ts'

export const root = resolve(import.meta.dirname, '../../..')
export const directory = resolve(root, 'artifacts/lme-holdout')
const excluded = {
  possibleContact: [136,145,171,365,393,416,428,78,95,475],
  healthOrSupport: [127,140,35,69,91,447],
  unrelatedTechnicalHistory: [62,96],
  thirdPartyChild: [74],
  specialistTopics: [249,285],
  nameChange: [292],
}
type Raw = {
  question_id: string, question_type: string, question: string, question_date: string,
  haystack_dates: string[], haystack_session_ids: string[],
  haystack_sessions: { role: 'user' | 'assistant', content: string, has_answer?: boolean }[][],
  answer: string | number, answer_session_ids: string[]
}
function load(strip: boolean): Raw[] {
  const bytes = readFileSync(resolve(cache, source.filename))
  assert(bytes.length === source.size && sha256(bytes) === source.sha256)
  const raw = JSON.parse(bytes.toString('utf8'), (k, v) =>
    strip && ['answer', 'answer_session_ids', 'has_answer'].includes(k) ? undefined : v)
  assert.equal(raw.length, 500)
  return raw
}


type Turn = { content: string }
const instant = (date: string) => date.replace(/ \([A-Za-z]+\)/, '')
const family = (id: string) => id.replace(/_abs$/, '')
const digest = (turns: Turn[]) => sha256(JSON.stringify(turns.map(t => t.content.trim())))
const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')
const turnKeys = (groups: Turn[][]) => groups.flat().map(t => sha256(normalize(t.content)))

export function checkSelection() {
  const raw = load(true)
  const prior = new Set([...earlier.map(r => r[1]), ...additional.map(r => r[2]), ...unseen.map(r => r[1]), ...fresh.map(r => r[1])].map(family))
  // These functions only reconstruct old sample identities and distractors. No retrieval.
  const { trials, selection } = loadTrials()
  const reserved = holdout()
  const frozen = readFileSync(resolve(root, 'artifacts/retrieval-pressure/holdout-commitment.json'))
  assert.deepEqual(reserved.commitment, JSON.parse(frozen.toString('utf8')))
  const queries = new Set([...trials.map(t => t.query), ...reserved.sample.map(c => c.row.question),
    ...raw.filter(r => prior.has(family(r.question_id))).map(r => r.question)].map(normalize))
  const used = raw.filter(r => queries.has(normalize(r.question)))
  for (const r of used) prior.add(family(r.question_id))
  const ids = new Set(used.flatMap(r => r.haystack_session_ids))
  const seen = new Set(used.flatMap(r => r.haystack_sessions.map(digest)))
  const extras = new Set([...trials.flatMap(t =>
    Object.values(Object.groupBy(t.distractors, d => d.key.split('t')[0])).map(v => digest(v!))),
    ...reserved.sample.flatMap(c => c.added.map(s => s.fp))])
  const turns = new Set(used.flatMap(r => turnKeys(r.haystack_sessions)))
  for (const row of raw) {
    row.haystack_sessions.forEach((s, i) => {
      if (!extras.has(digest(s))) return
      ids.add(row.haystack_session_ids[i])
      for (const key of turnKeys([s])) turns.add(key)
    })
  }
  const types = [...new Set(raw.map(r => r.question_type))].sort()
  const target = raw.filter(r => !r.question_id.endsWith('_abs'))
  const newQuery = target.filter(r => !prior.has(family(r.question_id)) && !queries.has(normalize(r.question)))
  const current = newQuery.filter(r => r.haystack_dates.every(d => instant(d) <= instant(r.question_date)))
  const disjoint = current.filter(r => r.haystack_sessions.every((s, i) =>
    !seen.has(digest(s)) && !extras.has(digest(s)) && !ids.has(r.haystack_session_ids[i])))
  const pool = disjoint.filter(r => turnKeys(r.haystack_sessions).every(t => !turns.has(t)))
  const noContact = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z]{2,}|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/i


  const withExplicitContact = pool.filter(r => [r.question,...r.haystack_sessions.flat().map(t=>t.content)].some(t=>noContact.test(t)))
  const chosen = pool.filter(r => !Object.values(excluded).flat().includes(raw.indexOf(r)+1) &&
    !withExplicitContact.includes(r) && r.question_type !== 'single-session-preference')
  const priorCounts = { questions: queries.size, families: prior.size, sessionIds: ids.size,
    transcripts: new Set([...seen,...extras]).size, normalizedTurns: turns.size }
  for (const r of chosen) {
    assert(!queries.has(normalize(r.question)) && !prior.has(family(r.question_id)))
    assert(r.haystack_session_ids.every(id => !ids.has(id)))
    assert(r.haystack_sessions.every(s => !seen.has(digest(s)) && !extras.has(digest(s))))
    assert(turnKeys(r.haystack_sessions).every(t=>!turns.has(t)))
    queries.add(normalize(r.question))
    prior.add(family(r.question_id))
    for (const id of r.haystack_session_ids) ids.add(id)
    for (const s of r.haystack_sessions) seen.add(digest(s))
    for (const t of turnKeys(r.haystack_sessions)) turns.add(t)
  }
  assert.deepEqual(chosen.map(r=>raw.indexOf(r)+1), numbers)
  const counts = [target,newQuery,current,disjoint,pool,chosen].map(rows =>
    ({ total: rows.length, ...Object.fromEntries(types.map(t => [t, rows.filter(r => r.question_type === t).length])) }))
  return {
    pressureSha256: selection.sampleSha256, holdoutSha256: reserved.commitment.fullPlanSha256,
    priorCounts, excluded, withExplicitContact:withExplicitContact.map(r=>raw.indexOf(r)+1),
    overlap:{ questions:0, families:0, ids:0, transcripts:0, normalizedTurns:0 },
    stages:Object.fromEntries(['answerable','newQuery','noFuture','freshSessions','freshTurns','chosen']
      .map((name,i) => [name,counts[i]])),
    sample: chosen.map(r=>({ number:raw.indexOf(r)+1, id:r.question_id, type:r.question_type,
      sessions:r.haystack_sessions.length, turns:r.haystack_sessions.flat().length })),
  }
}

// Locked from stripped histories and question types. No answer, label or rank filter.
export const numbers = [73,85,92,97,103,104,106,108,111,116,245,277,287,304,312,313,316,321,442,443,481,483,485,489]
export const live = [73,92,442,443,85,97,104,111,245,287,312,313]
export const arms = ['default','session','budget'] as const
export const slots = live.flatMap((number,i)=>arms.map((arm,j)=>({
  code: 'r'+sha256('maxfo-holdout-v1/'+number+'/'+arm).slice(0,9),
  reader:1+((i+j)%4), number, arm,
}))).sort((a,b)=>a.code.localeCompare(b.code))
export const groups = [1,2,3,4].map(reader=>slots.filter(s=>s.reader===reader).map(s=>s.code))

function ordered(r: Raw) {
  return r.haystack_sessions.map((turns,i)=>({
    turns, date:r.haystack_dates[i], id:r.haystack_session_ids[i],
  })).sort((a,b)=>instant(a.date).localeCompare(instant(b.date))).map((s,i)=>({
    ...s, session:i+1,
  }))
}
export function inputs(): Input[] {
  const raw = load(true)
  return numbers.map(n=>{
    const r=raw[n-1]
    return { question:r.question,date:r.question_date,
      turns:ordered(r).flatMap(({date,session,turns})=>turns.map(({role,content},j)=>({
        key:'s'+session+'t'+(j+1),date,session,role,content,
      }))) }
  })
}
// Offline evidence is opened only after selection and packet fingerprints are frozen.
// Full reference text is read only after sealing all independent replies.
export function keys(answers: boolean): Key[] {
  const bytes=readFileSync(resolve(cache,source.filename))
  assert.equal(sha256(bytes),source.sha256)
  const raw:Raw[]=JSON.parse(bytes.toString('utf8'),(k,v)=>!answers && k==='answer'?undefined:v)
  return numbers.map(number=>{
    const r=raw[number-1], parts=ordered(r)
    const sessions=parts.filter(s=>r.answer_session_ids.includes(s.id)).map(s=>s.session)
    const evidence=parts.flatMap(({session,turns})=>turns.flatMap((t,j)=>
      t.has_answer?['s'+session+'t'+(j+1)]:[]))
    assert(sessions.length===r.answer_session_ids.length && evidence.length>0)
    return { number,id:r.question_id,type:r.question_type,answer:answers?String(r.answer):'',sessions,evidence }
  })
}
export const files = [
  'scripts/scenarios/lme-holdout/plan.ts','scripts/scenarios/longmem/data.ts',
  'scripts/scenarios/longmem/score.ts','scripts/scenarios/longmem-additional/plan.ts',
  'scripts/scenarios/longmem-unseen/plan.ts','scripts/scenarios/longmem-fresh/plan.ts',
  'scripts/scenarios/longmem-fresh/assessment.ts','artifacts/verification/longmem-pairs-v2/formats.mjs',
  'scripts/scenarios/retrieval-pressure/cases.ts','scripts/scenarios/retrieval-pressure/holdout.ts',
  'scripts/scenarios/longmem-additional/engine.ts','scripts/scenarios/longmem-fresh/plus-engine.ts',
  'src/harness/memory/view.ts','src/harness/rag/rank.ts','src/host/library.ts',
  'src/host/embeddings.ts','src/harness/context/index.ts','src/harness/context/optimizer.ts',
  'src/harness/context/render.ts','src/harness/context/runtime.ts','src/harness/context/policy.ts',
]
export const hashes = (paths:string[])=>Object.fromEntries(paths.map(f=>[f,sha256(readFileSync(resolve(root,f)))]))
function design() {
  const selection=checkSelection()
  assert.equal(new Set(slots.map(s=>s.code)).size,36)
  for (const reader of [1,2,3,4]) {
    const mine=slots.filter(s=>s.reader===reader)
    assert.equal(new Set(mine.map(s=>s.number)).size,9)
    for (const arm of arms) assert.equal(mine.filter(s=>s.arm===arm).length,3)
  }
  for (const n of live) assert(numbers.includes(n))
  return {
    source,selection,live,slots,groups,
    population: 'Native cleaned Oracle histories only. Exclude earlier answer families, 120 pressure and 100 reserved queries, native/distractor sessions, repeated normalized turns, future histories, abstention, open preference, contact and screened topics. No replacement.',
    allocation: 'Purposive blind subset by question and source size before ranking. Four two-session, four three-or-more-session and four one-session. Three readers per question. Each of four readers gets three of each arm and the same question at most once.',
    retrieval: 'Built-in embeddings, production k=5 cosine weighting, default limit=10. Session appends remaining user turns chronologically from sessions in default results. Budget takes the longest unbroken ranked prefix fitting the session arm character cap per question. No splitting, skipping, filler or transferring unused allowance. Also report one next whole turn beyond cap offline as sensitivity.',
    cost: 'Unicode code points across all message contents including memory labels, dates, roles, system and question. Excludes JSON envelope. Report realized cost and unused headroom. Unlabelled shares of complete memory turns and their rendered characters are noise proxies only.',
    primaryRetrieval: 'Full delivery of all has_answer turns. Also report partial recall, answer-session coverage, top ten keys, policy gaps, lost evidence, and paired gains/losses.',
    primaryAnswer: 'Frozen longmem/score.ts strict first reply and strict with full delivery. No manual credit. Report frozen formats.mjs via assessment.ts separately including full-delivery intersection. One response per packet, no retries.',
    pairing: 'Fresh in-memory product database per blind request. Same prompts and immutable default prefix. No sample IDs, ranks or labels in requests. Reject if actual request differs from offline fingerprint.',
    runtime:{node:process.version,icu:process.versions.icu},hashes:hashes(files),
  }
}
export const planPath=resolve(directory,'plan.json')
export function checkPlan() {
  const bytes=readFileSync(planPath)
  const {registeredAt,...plan}=JSON.parse(bytes.toString('utf8'))
  assert(Number.isFinite(Date.parse(registeredAt)))
  assert.deepEqual(plan,design())
  return sha256(bytes)
}
if (import.meta.main) {
  if (process.argv[2]==='--freeze') {
    mkdirSync(directory,{recursive:true})
    const plan=design()
    writeNew(planPath,{registeredAt:new Date().toISOString(),...plan})
    console.log(plan.selection.stages)
  }
  console.log('plan',checkPlan())
}
