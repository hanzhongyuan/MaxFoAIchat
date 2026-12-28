import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {existsSync,readFileSync,readdirSync} from 'node:fs'
import {fingerprint} from '../../review/bridge.ts'

const root='artifacts/admin-journey'
const base='scripts/scenarios/admin-journey'
function verify(name,script,args=[]) {
  const dir=join(root,name)
  const summary=JSON.parse(execFileSync(process.execPath,[join(base,script),...args,dir],{encoding:'utf8'}))
  const hash=file=>fingerprint(readFileSync(join(dir,file)))
  return {name,scenario:hash('scenario.json'),trace:hash('trace.json'),summary}
}
const browser=['run-Gq5dQJ','run-yWpdYr'].map(name=>verify(name,'verify.mjs'))
const comparison=['contrast-jskOZS','contrast-EjRJva'].map(name=>verify(name,'verify-contrast.mjs'))
const peers=['participants-BtBKeh','participants-aEvwxA'].map(name=>verify(name,'participants.mjs',['--verify']))
const [live,wall]=browser.map(r=>r.summary)
const web=browser.map(r=>fingerprint(readFileSync(join(root,r.name,'ui-hashes.json'))))
assert.equal(web[0],web[1])
assert.equal(live.clock,'shifted')
assert.equal(wall.clock,'wall')
assert.equal(wall.replay,browser[0].name)
assert.deepEqual(live.findings,wall.findings)
assert.deepEqual(live.requests.map(r=>r.answer),wall.requests.map(r=>r.answer))
for (const key of Object.keys(live.results)) {
  const consistent=({elapsedMs,realElapsedMs,firstFollowUpMs,...rest})=>rest
  assert.deepEqual(consistent(live.results[key]),consistent(wall.results[key]))
  assert.ok(wall.results[key].realElapsedMs>=600000)
}
for (const name of ['01','02','03','04']){
  for (const sub of ['requests','answers']){
    const hash=dir=>fingerprint(readFileSync(join(root,dir,sub,name+'.json')))
    assert.equal(hash(browser[0].name),hash(browser[1].name))
  }
}
assert.deepEqual(comparison[0].summary.matrix,comparison[1].summary.matrix)
assert.deepEqual(comparison[0].summary.retry,comparison[1].summary.retry)
for(const key of Object.keys(peers[0].summary.summary)){
  const stable=({firstMs,...rest})=>rest
  assert.deepEqual(stable(peers[0].summary.summary[key]),stable(peers[1].summary.summary[key]))
}
assert.ok(peers.every(p=>p.summary.models.length===0))
const entries=[...browser,...comparison,...peers]
const sources=entries.map(({name})=>JSON.parse(readFileSync(join(root,name,'scenario.json'))).inputs)
assert.deepEqual(sources[0],sources[1])
for(const path of ['src/app/automation/index.ts','src/app/projects/review.ts','src/host/desk.ts']){
  assert.equal(new Set(sources.map(inputs=>inputs[path])).size,1)
}
const evidence=entries.map(({name,scenario,trace})=>({name,scenario,trace}))
const debug=readdirSync(root).filter(d=>existsSync(join(root,d,'INCOMPLETE.json')))
console.log(JSON.stringify({evidence,debug,uiHash:web[0],live,wall,contrast:comparison.map(r=>r.summary),
  participants:peers.map(r=>r.summary)},null,2))

