import assert from 'node:assert/strict'
import {readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {fingerprint} from '../../../review/bridge.ts'

const root='artifacts/admin-journey'
const partial='integrated-viITtX'
const complete='integrated-4NjkIp'
const read=(dir,file)=>readFileSync(join(root,dir,file))
const get=(dir,file)=>JSON.parse(read(dir,file))
const original=get(partial,'scenario.json')
const failure=get(partial,'INCOMPLETE.json')
const retry=get(complete,'scenario.json')
const trace=get(complete,'trace.json')
assert.deepEqual(original.inputs,retry.inputs)
assert.deepEqual(original.scenarios,retry.scenarios)
assert.deepEqual(get(partial,'build.json'),get(complete,'build.json'))
assert.match(failure.error,/Timeout 600000ms exceeded/)
assert.equal(failure.results.length,24)
for(const sub of ['answers','captured'])assert.deepEqual(readdirSync(join(root,partial,'live',sub)),[])
assert.deepEqual(readdirSync(join(root,partial,'live','requests')),['01.json'])
assert.deepEqual(get(partial,'live/requests/01.json'),get(complete,'live/requests/01.json'))
assert.notEqual(get(partial,'failure/captured/01.json').id,get(complete,'failure/captured/01.json').id)
const oldAssignment=failure.actions.findLast(a=>a.action==='send')
assert.ok(oldAssignment.input.text===original.scenarios.scope.assignment)
assert.ok(oldAssignment.wall+600000<=failure.wall+1000)
const sameSet=[]
const ms={}
function profile(shot) {
  const manager=shot.views.owner.messages.filter(m=>m.manager)
  const first=shot.views.owner.messages[0]
  return {status:shot.views.owner.tasks.map(t=>t.status),queue:shot.diagnostic.requests.map(r=>r.status),
    replies:manager.length,supplements:shot.diagnostic.requests.map(r=>r.supplements?.length??0),
    firstMs:manager.length?manager[0].createdAt-first.createdAt:null}
}
for(const item of failure.results){
  const name=item.name
  const file=name+'.json'
  assert.equal(item.json,fingerprint(read(partial,file)))
  for(const who of ['owner','member'])if(item[who])assert.equal(item[who],fingerprint(read(partial,name+'-'+who+'.png')))
  const old=get(partial,file),fresh=get(complete,file)
  assert.ok(old.room.id!==fresh.room.id&&old.room.managerId!==fresh.room.managerId)
  assert.ok(old.room.memberIds.every(id=>!fresh.room.memberIds.includes(id)))
  if(old.phase==='sent')continue
  const {firstMs:a,...prior}=profile(old)
  const {firstMs:b,...current}=profile(fresh)
  assert.deepEqual(prior,current)
  if(old.phase==='repeat')ms[old.key]={partial:a,fresh:b}
  sameSet.push(name)
}
const local=ms=>new Date(ms+8*3600*1000).toISOString().replace('Z','+08:00')
console.log(JSON.stringify({
  partial,complete,partialTraceHash:fingerprint(read(partial,'INCOMPLETE.json')),
  oldAssignmentSentLocal:local(oldAssignment.wall),oldTimeoutLocal:local(failure.wall),freshStartLocal:local(retry.start.wall),
  timeoutToRestartMs:retry.start.wall-failure.wall,assignmentToRestartMs:retry.start.wall-oldAssignment.wall,
  freshWallMs:trace.end.wall-trace.start.wall,oldUnansweredRequests:1,oldChecks:failure.results.length,
  sourceAndBuildIdentical:true,sharedObservationNames:sameSet,firstPromptMs:ms
},null,2))

