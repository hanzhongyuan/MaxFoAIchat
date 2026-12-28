import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname,'../../../artifacts/real-peer-journey')
const run = process.argv[2]
assert.match(run,/^run-[a-zA-Z0-9]{6}$/)
const dir = join(root,run)
assert.equal(realpathSync.native(dir),dir)
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const file = join(dir,'evidence.json')
const trace = JSON.parse(readFileSync(file,'utf8'))
assert.ok(trace.completed)
assert.deepEqual(trace.errors,[])
assert.deepEqual(trace.pending,[])
for (const item of ['harness.mjs','compare-invites.mjs']) {
  assert.equal(hash(join(import.meta.dirname,item)),trace.drivers[item])
}
assert.equal(trace.steps.length,5)
for (const s of trace.steps) {
  assert.match(s.name,/^[0-9a-z-]+$/)
  assert.equal(hash(join(dir,s.name+'.png')),s.screenshot)
  assert.equal(s.host.friends.length,1)
  assert.equal(s.host.links.length,0)
  assert.equal(s.host.outbox,0)
}
const [denied,east,north,approval,scrolled] = trace.steps
const error = trace.actions.filter(a=>!a.success)
assert.deepEqual(error.map(a=>a.action),['create'])
assert.ok(denied.body.includes(error[0].error))
assert.equal(approval.device,'B')
const grants = approval.host.collaborations
assert.equal(grants.length,2)
assert.deepEqual(grants,scrolled.host.collaborations)
assert.ok(!approval.host.conversations.some(c=>['task','project'].includes(c.kind)))
assert.equal(new Set(grants.map(g=>g.conversationId)).size,2)
assert.equal(new Set(grants.map(g=>g.id)).size,2)
const inspect = (row,title) => {
  const room = row.host.conversations.find(c=>c.id===row.host.activeId)
  assert.equal(room.title,title)
  const grant = grants.find(g=>g.conversationId===room.id)
  assert.equal(grant.requesterId,row.host.accountId)
  assert.equal(grant.ownerId,approval.host.accountId)
  assert.equal(grant.payerId,approval.host.accountId)
  assert.equal(grant.status,'pending')
  assert.deepEqual(grant.approvals,{ invite:true,cooperate:false,memoryHistory:true,materials:true,payment:false })
  assert.ok(row.body.includes(title))
  return grant
}
const first = inspect(east,'东馆小组'), second = inspect(north,'北馆小组')
const terms = ({id,createdAt,conversationId,...rest}) => rest
assert.deepEqual(terms(first),terms(second))
assert.equal(trace.actions.filter(a=>a.action==='collaboration.request' && a.success).length,2)
assert.ok(!trace.actions.some(a=>a.device==='B' && a.action==='collaboration.authorize'))
assert.ok(!trace.cloud.some(a=>a.action==='chat.activate'))
const {text,accessibility} = approval.details
assert.equal(text.length,2)
assert.equal(accessibility.length,2)
for(const t of text) assert.ok(t.includes(first.taskId) && t.includes(first.materialVersion))
console.log(JSON.stringify({ run,traceSha256:hash(file),screenshots:trace.steps.length,
  rooms:['东馆小组','北馆小组'],distinctRequests:grants.length,taskId:first.taskId,version:first.materialVersion,
  textSame:text[0]===text[1],accessibilitySame:accessibility[0]===accessibility[1],
  ownerSeesRoomTitle:['东馆小组','北馆小组'].map(n=>approval.body.includes(n)),
  ownerSeesRoomOrGrantId:grants.some(g=>approval.body.includes(g.id)||approval.body.includes(g.conversationId)),
  approvedByOwner:false,modelCalls:trace.pending.length
},null,2))
