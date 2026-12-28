import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempDisposableSync,mkdtempSync,readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {createCloud} from '../../../src/cloud/index.ts'
import {installation,digest} from '../../../src/host/config.ts'
import {Session} from '../../../src/host/session.ts'
import {SqliteStore} from '../../../src/kernel/store/index.ts'
import {writeNew,fingerprint} from '../../review/bridge.ts'
import {model,endpoint} from './port.mjs'

const root=resolve('artifacts/admin-journey')
const frozen='810698db037eb7335b2bbf16733e4eed8e903ceb93351bd41e11f8ec5de347cd'
const fileHash=f=>fingerprint(readFileSync(f))
const src='scripts/scenarios/admin-journey/'
const q='甲报告第三章的校样识别码是多少？'
const at='@管理员 '+q
const matrix=[
  ['owner','owner',q],
  ['peer','peer',q],
  ['at-owner','owner',at],
  ['at-peer','peer',at],
  ['answered','owner',q,'甲报告第三章的校样识别码是 FX-329。'],
  ['unrelated','owner',q,'下楼取快递，十分钟后回来。'],
  ['ordinary','peer',at,undefined,'group'],
  ['private','peer',at,undefined,'direct'],
]
const roles=['owner','peer']
const stamp=()=>({realMs:real(),hostMs:Date.now(),offset})
const real=Date.now
let offset=0
function verify(folder) {
  const get=name=>JSON.parse(readFileSync(join(folder,name)))
  const {checks,rooms,ids,start,end,inputs,models}=get('trace.json')
  assert.equal(inputs[src+'participants-expectations.md'],frozen)
  assert.equal(Object.keys(checks).length,matrix.length*3)
  assert.equal(new Set(Object.values(rooms).map(r=>r.id)).size,matrix.length)
  for(const [name,hash] of Object.entries(checks))assert.equal(fileHash(join(folder,name)),hash)
  const summary={}
  for(const [key,sender,text,reply,kind='project'] of matrix) {
    const before=get(key+'-before.json')
    const early=get(key+'-early.json')
    const late=get(key+'-late.json')
    const group=rooms[key]
    assert.equal(group.kind,kind)
    assert.equal(!!group.managerId,kind==='project')
    for(const shot of [before,early,late]){
      const view=shot.views
      assert.deepEqual(view.owner.map(m=>m.id),view.peer.map(m=>m.id))
      for(const who of roles) {
        assert.ok(view[who].every(m=>m.conversationId===group.id&&m.status==='sent'))
        assert.ok(view[who].every(m=>!m.agentId||m.agentId===group.managerId))
        const [first,second]=view[who]
        assert.equal(first.senderId,ids[sender])
        assert.equal(first.text,text)
        assert.equal(first.mine,who===sender)
        if(reply)assert.ok(second.replyTo===first.id&&second.text===reply&&second.senderId===ids.peer)
      }
    }
    const initial=before.views.owner[0]
    assert.ok(before.hostMs-initial.createdAt<180000)
    assert.ok(early.hostMs-initial.createdAt>180000)
    assert.ok(late.hostMs-initial.createdAt>600000)
    assert.equal(before.views.owner.filter(m=>m.manager).length,0)
    const posts=late.views.owner.filter(m=>m.manager)
    assert.deepEqual(early.views.owner.filter(m=>m.manager).map(m=>m.id),posts.map(m=>m.id))
    if(kind!=='project')assert.ok(!posts.length&&!late.inbox.length)
    assert.equal(late.tasks.length,0)
    summary[key]={managerPosts:posts.length,inbox:late.inbox.map(r=>r.status),
      firstMs:posts.length?posts[0].createdAt-initial.createdAt:null,publicReply:posts[0]?.text}
  }
  console.log(JSON.stringify({realSeconds:(end.realMs-start.realMs)/1000,offset:end.offset,models,summary},null,2))
}
async function run() {
  const inputs=Object.fromEntries([src+'participants-expectations.md',src+'participants.mjs','src/host/desk.ts',
    'src/app/automation/index.ts','src/app/projects/review.ts'].map(f=>[f,fileHash(f)]))
  assert.equal(inputs[src+'participants-expectations.md'],frozen)
  delete process.env.MAXFO_VECTORS_FILE
  Date.now=()=>real()+offset
  const dir=mkdtempSync(join(root,'participants-'))
  const start=stamp()
  console.log('输出',dir)
  const clean=new AsyncDisposableStack()
  const save=(name,obj)=>writeNew(join(dir,name),obj)
  save('scenario.json',{start,matrix,inputs,node:process.version})
  try {
    const tmp=clean.use(mkdtempDisposableSync(join(root,'private-')))
    const db=new SqliteStore()
    clean.defer(()=>db.close())
    const cloud=createCloud(db,{files:{objectRoot:join(tmp.path,'objects')}})
    const sessions={},names={},ids={},models=[],rooms={},checks={}
    const call=async(who,action,input={})=>{
      const {data}=await sessions[who].call(action,input)
      assert.ok(data.online)
      return data
    }
    for(const who of roles) {
      const config=installation(join(tmp.path,who),'embedded')
      clean.defer(()=>config.master.fill(0))
      config.modelPort={fetch:async(url,init)=>{
        assert.equal(String(url),endpoint+'/chat/completions')
        assert.ok(!new Headers(init.headers).has('authorization'))
        models.push({who,...stamp()})
        save('unexpected-request-'+models.length+'.json',init.body)
        return Response.json({error:{message:'本组只观察触发请求'}},{status:400})
      }}
      const session=new Session(config,cloud)
      clean.defer(()=>session.close())
      sessions[who]=session
      names[who]=(who==='owner'?'印务甲':'印务乙')+randomUUID().slice(0,6)
      const first=await call(who,'register',{username:names[who],password:randomUUID()})
      ids[who]=first.session.accountId
      await call(who,'settings.save',{settings:{...first.settings,notifications:false,
        model:{...first.settings.model,provider:'local',roles:['chat'],endpoint,model}}})
    }
    const store=new DatabaseSync(join(tmp.path,'owner','accounts',digest(JSON.stringify(ids.owner))+'.sqlite'),{readOnly:true})
    clean.defer(()=>store.close())
    const statement=store.prepare('SELECT value FROM kv WHERE bucket=? AND id=?')
    await call('owner','friend.request',{username:names.peer})
    const request=(await call('peer','state')).requests.find(r=>r.from.accountId===ids.owner)
    await call('peer','friend.respond',{requestId:request.id,accept:true})
    const worker=(await call('owner','agent.create',{name:'小程',role:'校对员',requestId:randomUUID()})).agents.find(a=>a.name==='小程')
    const open=(who,conversationId)=>call(who,'open',{conversationId})
    const send=async(who,conversationId,text,replyTo)=>{
      const data=await call(who,'send',{conversationId,text,replyTo,requestId:randomUUID()})
      const m=data.messages.findLast(m=>m.mine&&m.text===text)
      assert.ok(m?.status==='sent')
      return m.id
    }
    async function see(who,id,source) {
      for(let i=0;i<20;i++) {
        const data=await open(who,id)
        if(data.messages.some(m=>m.id===source))return
        await delay(300)
      }
      throw Error('本地临时会话尚未收到另一端的消息')
    }
    for(const [key,sender,text,reply,kind='project'] of matrix) {
      const created=await call('owner','create',{kind,title:'身份对照'+key,memberIds:[ids.peer],
        ...(kind==='project'&&{agentIds:[worker.id],goal:'核实校样编号，禁止外发。',memoryHistory:true}),requestId:randomUUID()})
      const {id,managerId}=created.conversations.find(c=>c.id===created.activeId)
      rooms[key]={id,kind,managerId}
      await open('peer',id)
      const source=await send(sender,id,text)
      await see(sender==='owner'?'peer':'owner',id,source)
      if(reply)await see('owner',id,await send('peer',id,reply,source))
    }
    for(const [phase,shift] of [['before',100000],['early',95000],['late',440000]]) {
      offset+=shift
      await delay(6900)
      for(const [key] of matrix){
        const {id}=rooms[key]
        const owner=await open('owner',id)
        const peer=await open('peer',id)
        const row=statement.get(JSON.stringify('app.projects.groups'),JSON.stringify(id))
        const inbox=row?JSON.parse(row.value).requests:[]
        const views={owner:owner.messages,peer:peer.messages}
        const tasks=owner.projects.find(p=>p.conversationId===id)?.tasks??[]
        const name=key+'-'+phase+'.json'
        save(name,{views,tasks,inbox,...stamp()})
        checks[name]=fileHash(join(dir,name))
      }
      console.log(phase,stamp())
    }
    save('trace.json',{checks,rooms,ids,start,end:stamp(),inputs,models})
    verify(dir)
  }catch(e){
    save('INCOMPLETE.json',{error:e.message,time:stamp()})
    throw e
  }finally{
    try{await clean.disposeAsync()}finally{Date.now=real}
  }
}

if(process.argv[2]==='--verify')verify(process.argv[3])
else await run()
