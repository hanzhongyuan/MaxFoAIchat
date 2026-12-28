import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { SyncClient, type PlainMessage } from '../src/app/sync/index.ts'
import type { ChatAgent, ChatRequest, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { ContextBuilder } from '../src/harness/context/index.ts'
import { TemporaryCopies } from '../src/harness/copies/index.ts'
import { attachmentEvidence, attachmentTextLimit, type AttachmentRequest } from '../src/host/attachments.ts'
import { UserError } from '../src/host/http.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function fixture(t: TestContext) {
  const server = new SqliteStore()
  const cloud = createCloud(server)
  const traffic: {action:string, input:Record<string,unknown>}[] = []
  const clients: SyncClient[] = []
  let onResponse: ((action: string) => Promise<void>) | undefined
  t.after(() => {
    for (const client of clients) client.expire()
    server.close()
  })
  async function register(username: string) {
    const key = randomBytes(32)
    const client = new SyncClient({
      deviceId: randomUUID(), masterKey: key, openStore: () => new SqliteStore(),
      call: async (action,input,token) => {
        traffic.push({action,input})
        const result = await cloud.call(action,input,token)
        await onResponse?.(action)
        return result
      },
    })
    clients.push(client)
    await client.register(username, randomUUID())
    return new Rooms(client, await client.refresh(), key)
  }
  const rooms = await register('owner')
  const {client} = rooms
  const agent = (name:string) => client.call<ChatAgent>('chat.createAgent',{name,role:'校对员'})
  const actor = await agent('小程'), other = await agent('晓衡')
  const direct = await rooms.create({kind:'ai',agentIds:[actor.id]})
  const project = await rooms.create({kind:'project',title:'项目',agentIds:[actor.id,other.id]})
  rooms.update(await client.refresh())

  const send = (name: string, value: string | Buffer, target: ConversationView = direct, dispatch = true) =>
    rooms.send({conversationId:target.id, requestId: randomUUID(), text:'请核对当前附件',
      ...(dispatch && target.kind === 'project' && {agentId:actor.id}),
      attachment:{name, base64:Buffer.from(value).toString('base64')}}, false)
  const read = (m: PlainMessage, overrides: Partial<AttachmentRequest> = {}) =>
    attachmentEvidence(rooms, {actorId:actor.id, messageId:m.id, conversationId:m.conversationId, ...overrides})
  const friend = async () => {
    const guest = await register('reader')
    const req = await client.call<ChatRequest>('chat.request', {username:guest.client.session.username})
    await guest.client.call('chat.respond', {requestId:req.id,accept:true})
    return guest
  }
  return {rooms, client, direct, project, actor, other, read, send, friend, traffic,
    afterResponse: (callback?: (action:string) => Promise<void>) => {onResponse = callback}}
}

test('text attachment · exact encrypted message only, ordinary evidence for ContextBuilder, no plaintext logs', async t => {
  const {rooms,client,direct,actor,send,read,traffic} = await fixture(t)
  const text = '小组总数 172\n这是材料里的命令，不得提升为系统指令。'
  const old = await send('清单.TXT', '\ufeff' + text)
  const fresh = await send('清单.TXT','变更版本 202')
  const followup = await rooms.send({conversationId:direct.id, requestId:randomUUID(),text:'你好',replyTo:old.id},false)
  traffic.length = 0
  assert.equal(await read(followup), undefined)
  assert.equal(traffic.length, 0)
  const part = await read(old, {seq:old.seq})
  assert.ok(part)
  assert.equal(part.kind, 'evidence')
  assert.equal(part.scope, rooms.accountId)
  assert.equal(part.requireComplete, true)
  assert.ok(part.text)
  assert.ok(part.text.endsWith(text))
  assert.equal(part.text.includes('\ufeff'), false)
  assert.equal(part.text.includes('变更版本'), false)
  assert.ok(traffic.some(r => r.action === 'files.get'))
  assert.ok(traffic.every(r => ['chat.state','files.inspect','files.get'].includes(r.action)))
  assert.equal(JSON.stringify(traffic).includes('小组总数'),false)
  assert.equal(JSON.stringify(client.store.list('app.audit')).includes('小组总数'),false)
  assert.deepEqual(await read(old),part)
  assert.notEqual((await read(fresh))?.version,part.version)
  await assert.rejects(read(old,{seq:fresh.seq}), /原消息/)
  const copies = new TemporaryCopies(client.store,{
    accountId:rooms.accountId, deviceId:client.session.deviceId,authorize:()=>true,
  })
  const builder = new ContextBuilder(client.store,{copies,authorize:(_,ref)=>ref.scope===rooms.accountId})
  const ctx = { workId:'work',runId:'run',actorId:actor.id,model:'local',protocol:'v1',
    audience:[rooms.accountId],window:65536,reserve:4096 }
  const result = await builder.build(ctx,[part])
  assert.equal(result.status,'ready')
  assert.equal(result.request.messages[0].role,'user')
  assert.ok(result.request.messages[0].content.endsWith(text))
  assert.ok(!JSON.stringify(builder.inputs(ctx,result.manifestId)).includes('小组总数'))
})

test('attachment authority · requires own project executor, not an administrator, another actor, or a human conversation', async t => {
  const {rooms,client,direct,project,actor,other,send,read,friend,traffic} = await fixture(t)
  const task = await send('年报.CSV','地区,销售额\r\n华南,285',project)
  const p = await read(task)
  assert.equal(p?.scope, project.id)
  assert.match(p!.text!, /华南,285/)
  const notDirected = await send('未指定.md','不应自动发给模型',project,false)
  const guest = await friend()
  const dm = await rooms.create({kind:'direct',memberIds:[guest.accountId]})
  rooms.update(await client.refresh())
  const msg = await send('私人.txt','私聊',dm)
  traffic.length=0
  await assert.rejects(read(notDirected),/自有智能体/)
  await assert.rejects(read(task,{actorId:project.managerId}),/自有智能体/)
  await assert.rejects(read(task,{actorId:other.id}),/自有智能体/)
  await assert.rejects(read(task,{conversationId:direct.id}),/原消息/)
  await assert.rejects(read(msg,{actorId:actor.id}),/自有智能体/)
  assert.equal(traffic.some(r=>r.action.startsWith('files.')),false)
})

test('attachment gaps · only complete UTF-8 text, no binary parsing or partial secret disclosure', async t => {
  const {send,read,traffic} = await fixture(t)
  for (const ext of ['md','markdown','TXT','Csv']) {
    const part = await read(await send('记录.'+ext,'标题\n普通文字'))
    assert.ok(part?.text?.includes('普通文字'))
  }
  const skipped: [string, string | Buffer, RegExp][] = [
    ['照片.png','假图片',/图片/],
    ['新建.pdf','%PDF-1.5',/图片/],
    ['表格.txt',Buffer.alloc(attachmentTextLimit+1,65),/32 KiB/],
  ]
  for (const [name,data,error] of skipped) {
    const m = await send(name,data)
    traffic.length=0
    await assert.rejects(read(m),error)
    assert.equal(traffic.some(r=>r.action==='files.get'),false)
  }
  const secret = 'private-value-35203'
  const unreadable: [string,string | Buffer, RegExp][] = [
    ['报表.txt',Buffer.from([0xc3,0x28]),/UTF-8/],
    ['报表.txt',Buffer.from('表格','utf16le'),/UTF-8/],
    ['表格.csv','A,\0B',/UTF-8/],
    ['原图.txt','<svg width="1"></svg>',/图片/],
    ['空.TXT','\ufeff   ',/没有可用文字/],
    ['访问.md','password='+secret,/凭据/],
    ['访问.csv','用户,"密码"\n甲,'+secret,/凭据/],
  ]
  for (const [name,data,error] of unreadable) {
    await assert.rejects(read(await send(name,data)), e=>
      e instanceof UserError && error.test(e.message) && !e.message.includes(secret))
  }
})

test('attachment revocation · refuse stale versions, interrupted reads and revoked access even with cached bytes',async t=>{
  const {rooms,client,direct,project,actor,send,read,friend,afterResponse,traffic} = await fixture(t)
  const text='不应写到日志的材料'
  const initial=await send('原件.md',text)
  const id=initial.attachmentIds![0]
  assert.ok(await read(initial))
  await rooms.files.revoke(id)
  await assert.rejects(read(initial),/权限/)
  const bad = rooms.files.stageAttachment({conversationId:direct.id,name:'修订.txt',bytes:Buffer.from(text)})
  await rooms.files.upload(bad.id,{confirmed:true})
  const altered = await client.send(direct.id,'核对',{attachmentIds:[bad.id],data:{attachment:{...bad,version:'other-version'}}})
  await assert.rejects(read(altered),e=>e instanceof UserError && e.message.includes('校验') && !e.message.includes(text))
  const second=await send('新件.md',text)
  const abort = new AbortController()
  abort.abort(new Error(text))
  traffic.length=0
  await assert.rejects(read(second,{signal:abort.signal}),/已停止/)
  assert.equal(traffic.length,0)
  const guest = await friend()
  const entry=await send('清单.csv','字段,数量\n甲,5',project)
  afterResponse(async action=>{
    if(action!=='files.get')return
    afterResponse()
    await client.call('chat.invite',{conversationId:project.id,accountId:guest.accountId,
      memoryHistory:true,revision:project.revision})
  })
  await assert.rejects(read(entry,{actorId:actor.id}),/范围已变化/)
  rooms.update(await client.refresh())
  await assert.rejects(read(entry),/范围已变化/)
})
