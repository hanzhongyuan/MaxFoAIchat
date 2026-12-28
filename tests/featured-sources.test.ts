import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { ToolManager } from '../src/harness/tools/index.ts'
import { Featured } from '../src/host/featured/index.ts'
import { PublicSkills } from '../src/host/featured/public-skills.ts'
import { skillFinder } from '../src/host/featured/tools.ts'
import { SystemRoles } from '../src/host/system-roles.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'
import type { PublicSkillDetail, PublicSkillPage } from '../src/shared/featured.ts'
import type { SystemRoleDetail, SystemRoleHistory } from '../src/shared/system-roles.ts'

const version = 'a'.repeat(40)
const api = 'https://api.github.com/repos/'
const anthropic = api + 'anthropics/skills/'
const openai = api + 'openai/skills/contents/skills/.curated'
const copilot = api + 'github/awesome-copilot/contents/skills'
const listing = anthropic + 'contents/skills'
const tree = anthropic + 'git/trees/' + version
const row = (name: string) => ({ name, type: 'dir', sha: version })
const config = (): Settings => ({
  workspace: '', notifications: false, retentionDays: 7, retryCount: 3, skillDepth: 8,
  model: {provider:'local',endpoint:'http://127.0.0.1:11434/v1',model:'planner',effort:'high',roles:['planning']},
})
const none = {skillSourceOpenai:false,skillSourceAnthropic:false,skillSourceCopilot:false}
const selected = {id:'anthropic/docx',version}
const request = () => ({...selected,confirmed:true,requestId:randomUUID()})
const body = Buffer.from('公开说明，详细原文禁止进入岗位记录。')
const sha = createHash('sha1').update('blob ' + body.length + '\0').update(body).digest('hex')
const draft = {name:'核对文本',description:'适用范围说明',instructions:'仅复述原文',sample:'模拟样例',expected:'模拟输出'}
const answer = (value: unknown = draft) => Response.json({model:'planner',choices:[
  {message:{role:'assistant',content:JSON.stringify(value)},finish_reason:'stop'}]})
const transport:typeof fetch = async url => {
  if (url === openai) return Response.json([row('spreadsheet')])
  if (url === listing) return Response.json([row('docx')])
  if (url === copilot) return Response.json([row('code-review')])
  if (url === tree) return Response.json({sha:version,truncated:false,
    tree:[{path:'SKILL.md',type:'blob',mode:'100644',size:body.length,sha}]})
  if (url === anthropic + 'git/blobs/' + sha) return Response.json({
    sha,size:body.length,encoding:'base64',content:body.toString('base64')})
  throw new Error('不允许访问其他地址')
}

test('手动与智能体按同一来源查询，缓存与刷新都不触达停用来源，全关仍可使用本机精选', async t => {
  const db = new SqliteStore()
  const calls:string[] = []
  const settings = config()
  settings.customization = {skillSourceOpenai:false,skillSourceCopilot:false}
  const f = new Featured({settings:()=>settings,online:()=>true,model:{fetch:transport},
    fetch:async (url,init)=>{calls.push(String(url));return transport(url,init)}})
  t.after(()=>{f.close();db.close()})
  const tools = new ToolManager(db,{authorize:()=>true})
  const context = {taskId:'directory',actorId:'writer',runId:'run',main:true}
  const ref = tools.register(skillFinder(f.skills))
  tools.load(context,ref)
  async function find(query:string,online=false) {
    const result=await tools.execute(context,{ref,id:randomUUID(),args:{query,online}})
    assert.equal(result.status,'succeeded')
    return result.output as {matches:{source:string}[],usage?:string}
  }
  const search = (refresh=false)=>f.run('featured.search',{query:'',refresh}) as Promise<PublicSkillPage>
  assert.deepEqual((await find('docx',true)).matches.map(m=>m.source),['Anthropic 官方'])
  assert.deepEqual((await search()).sources,['Anthropic 官方'])
  assert.deepEqual((await search(true)).unavailable,[])
  assert.deepEqual(calls,[listing,listing])
  const permit = f.skills.permit(selected.id)
  settings.customization = {...settings.customization,messageFontSize:18}
  f.sourcesChanged()
  assert.equal(f.skills.permit(selected.id),permit)
  assert.equal((await search()).cached,true)
  settings.customization = {skillSourceAnthropic:false}
  f.sourcesChanged()
  assert.ok(permit?.aborted)
  assert.deepEqual((await search()).sources,['OpenAI 精选','GitHub Copilot 社区'])
  assert.deepEqual(calls,[listing,listing,openai,copilot])
  assert.deepEqual((await find('docx',true)).matches,[])
  await assert.rejects(f.run('featured.read',selected),/已停用/)
  settings.customization = none
  f.sourcesChanged()
  assert.deepEqual(await search(true),{items:[],sources:[],unavailable:[],cached:false,more:false})
  assert.match((await find('公开技能名')).usage!,/已停用/)
  assert.ok((await find('周报')).matches.length)
  assert.equal(calls.length,4)
})

test('并发查找只停止被撤销的请求，迟到目录和预览不会因重新启用而恢复',async()=>{
  const settings=config()
  const old=Promise.withResolvers<Response>()
  const preview=Promise.withResolvers<Response>()
  let first=true
  const calls:{url:string,signal:AbortSignal}[]=[]
  const directory=new PublicSkills({settings:()=>settings,fetch:async(url,init)=>{
    calls.push({url:String(url),signal:init!.signal!})
    if(url===listing && first){first=false;return old.promise}
    if(url===tree)return preview.promise
    return transport(url,init)
  }})
  const a=directory.search(''), b=directory.search('')
  assert.equal(calls.length,3)
  settings.customization={skillSourceAnthropic:false}
  directory.sourcesChanged()
  assert.deepEqual(calls.filter(c=>c.signal.aborted).map(c=>c.url),[listing])
  for(const page of await Promise.all([a,b])){
    assert.deepEqual(page.sources,['OpenAI 精选','GitHub Copilot 社区'])
    assert.deepEqual(page.unavailable,[])
  }
  settings.customization={}
  const enabled=await directory.search('docx')
  assert.equal(enabled.items[0].id,selected.id)
  old.resolve(Response.json([row('stale')]))
  await setImmediate()
  assert.deepEqual((await directory.search('stale')).items,[])
  assert.equal(calls.length,4)
  const reading=directory.read(selected.id,version)
  assert.equal(calls.at(-1)?.url,tree)
  settings.customization=none
  directory.sourcesChanged()
  assert.ok(calls.at(-1)?.signal.aborted)
  settings.customization={}
  directory.sourcesChanged()
  preview.resolve(await transport(tree))
  await assert.rejects(reading,/已停止|重新选择/)
  await assert.rejects(directory.read(selected.id,version),/重新选择/)
  assert.equal(calls.length,5)
})

test('规划岗位的自定义职责、固定整理协议和本机摘要对应同一次调用，撤销来源后旧回执和授权失效',async t=>{
  const db=new SqliteStore(),roles=new SystemRoles(db,'skill-editor')
  const settings=config(),history=()=> (roles.command('system.history',{role:'planning'}) as SystemRoleHistory).entries
  const detail=(id:string)=>roles.command('system.detail',{role:'planning',id}) as SystemRoleDetail
  const pending=Promise.withResolvers<Response>()
  const requests:{messages:{role:string,content:string}[],tools?:unknown,signal:AbortSignal}[]=[]
  const f=new Featured({settings:()=>settings,online:()=>true,systemRoles:roles,fetch:transport,
    model:{fetch:async(_,init)=>{
      requests.push({...JSON.parse(String(init?.body)),signal:init?.signal})
      return requests.length===1?answer():requests.length===2?answer({unsupported:'script'}):pending.promise
    }}})
  t.after(()=>{f.close();roles.close();db.close()})
  await f.run('featured.search',{})
  const reviewed = await f.run('featured.read',selected) as PublicSkillDetail
  const reference=reviewed.reference!
  assert.equal(f.origin(reference)?.name,'docx')
  const custom='保留步骤中的明确验收条件。'
  roles.command('system.save',{role:'planning',expectedVersion:1,instructions:custom,requestId:randomUUID()})
  const first=request()
  assert.deepEqual(await f.run('featured.adapt',first),{status:'running'})
  await setImmediate()
  assert.deepEqual(await f.run('featured.status',first),{status:'done',value:draft})
  assert.deepEqual(await f.run('featured.adapt',first),{status:'done',value:draft})
  assert.equal(requests.length,1)
  assert.equal(requests[0].tools,undefined)
  assert.ok(requests[0].messages[0].content.startsWith(custom+'\n'))
  assert.match(requests[0].messages[0].content,/不可信.*\n.*不访问链接/)
  assert.equal(JSON.parse(requests[0].messages[1].content).body,body.toString())
  assert.equal(history().length,1)
  const record=detail(history()[0].id)
  assert.equal(record.entry.version,2)
  assert.equal(record.entry.status,'succeeded')
  assert.equal(record.entry.operation,'整理技能草稿')
  assert.match(record.demand!,/docx/)
  assert.match(record.response!,/核对文本/)
  assert.doesNotMatch(JSON.stringify(record),/原文禁止|验收条件|适用范围说明|模拟样例|模拟输出|仅复述原文|github\.com/)
  const unsupported=request()
  await f.run('featured.adapt',unsupported)
  await setImmediate()
  assert.equal(history()[0].status,'failed')
  assert.equal(detail(history()[0].id).response,undefined)
  const last=request()
  await f.run('featured.adapt',last)
  await setImmediate()
  assert.equal(history()[0].status,'running')
  settings.customization={skillSourceCopilot:false}
  f.sourcesChanged()
  assert.equal(requests[2].signal.aborted,false)
  assert.equal(f.origin(reference)?.name,'docx')
  settings.customization={skillSourceAnthropic:false}
  f.sourcesChanged()
  assert.equal(requests[2].signal.aborted,true)
  assert.equal(f.origin(reference),undefined)
  settings.customization={}
  f.sourcesChanged()
  pending.resolve(answer())
  await setImmediate()
  assert.equal(history()[0].status,'cancelled')
  assert.equal(detail(history()[0].id).response,undefined)
  assert.equal(f.origin(reference),undefined)
  for(const req of [last,first]){
    const receipt=await f.run('featured.status',req)
    assert.match(JSON.stringify(receipt),/已停用/)
    assert.doesNotMatch(JSON.stringify(receipt),/模拟样例/)
    assert.deepEqual(await f.run('featured.adapt',req),receipt)
  }
  await assert.rejects(f.run('featured.adapt',request()),/重新查看/)
  assert.equal(requests.length,3)
})
