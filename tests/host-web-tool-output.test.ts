import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ContextBuilder, ContextUnavailable, createRuntimeContext } from '../src/harness/context/index.ts'
import type { ModelMessage } from '../src/harness/model/types.ts'
import { AgentLoop, type RunState } from '../src/harness/runtime/index.ts'
import { toolRef } from '../src/harness/tools/index.ts'
import { McpMarket } from '../src/host/mcp-market/index.ts'
import { projectToolOutput } from '../src/host/project-tool-output.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'

const ctx = { actorId:'writer', taskId:'report', runId:'setup', main:true }
const settings: Settings = {
  workspace:'.', notifications:false, retryCount:0, skillDepth:8, retentionDays:7,
  model:{provider:'demo',model:'',endpoint:'',effort:'default',roles:[]},
}
const name = 'web_search_exa'
const queries = ['团队协作 群聊','任务清单 分工','项目管理 进度','产品手册 审核','协同办公 模板']
type Row = {title:string, excerpt:string, url:string, publishedAt?:string}
type Output = {
  content:{type:string,text:string}[]
  source:{service:string, name:string, bindingRef:string, version:string}
  structuredContent:{results:Row[], sources:string[], checkedAt:string, evidence:{provider:string,tool:string,source:string}}
}

async function exercise(t:TestContext, turns:number) {
  const db = new SqliteStore()
  const searches:string[] = []
  const market = new McpMarket(db,{
    accountId:'owner',deviceId:'desktop',settings:()=>settings,online:()=>true,
    agents:()=>[{id:ctx.actorId,name:'小满',role:'调研',ownerId:'owner',ownerName:'本人',shared:false}],
    fetch:async(url,init)=>{
      assert.equal(String(url),'https://mcp.exa.ai/mcp?tools='+name)
      const {id,method,params} = JSON.parse(String(init?.body))
      const reply = (result:unknown)=>Response.json({jsonrpc:'2.0',id,result})
      if (method==='initialize') return reply({protocolVersion:'2025-06-18',capabilities:{tools:{}},
        serverInfo:{name:'exa-search-server',version:'3.7.0'}})
      if (method==='notifications/initialized') return new Response(null,{status:202})
      if (method==='tools/list') return reply({tools:[{name,inputSchema:{
        type:'object',properties:{query:{type:'string'}},required:['query'],
      }}]})
      assert.equal(method,'tools/call')
      assert.equal(params.name,name)
      searches.push(params.arguments.query)
      const results = Array.from({length:5},(_,i)=>{
        const suffix = searches.length+'-'+i
        return {
          title:'团队协作手册第'+suffix+'册',url:'https://docs.example.org/guide/'+suffix,
          ...(i % 2 && {publishedDate:'2026-12-10'}),
          text:'第'+suffix+'条说明。'+'群聊可以分派任务，各成员提交报告后由负责人核对成果与进度。'.repeat(14),
        }
      })
      return reply({content:[],structuredContent:{results}})
    },
  })
  t.after(()=>{market.close();db.close()})
  const tools = market.turnTools(ctx.actorId,ctx.taskId,()=>true)
  market.bind(tools,ctx,()=>true)
  await market.command('mcp.market.settings',{automatic:true,onlineSearch:false,weatherAccess:false,researchAccess:true})
  await market.command('mcp.market.install',{id:'exa-web',actorId:ctx.actorId})
  const [web] = tools.search(ctx,'',{name,service:'maxfo-addon-exa-web'})
  const options = {
    model:'mock',protocol:'chat',audience:['owner'],window:65_536,reserve:4096,acceptsTools:true,
    tools:()=>tools.definitions(ctx,[web.ref]),
  }
  const builder = new ContextBuilder(db,{authorize:()=>true})
  const project = projectToolOutput(tools)
  const adapter = createRuntimeContext(builder,{...options,projectToolOutput:project})
  const ledger = ()=>db.entries('harness.tools.operations.v1')
  let before = ledger()
  let state:Readonly<RunState>|undefined
  let seen:ModelMessage[] = []
  const loop = new AgentLoop(db,{
    tools,authorize:()=>true,
    context:s=>{
      before = ledger()
      state = s
      return adapter.context(s)
    },
    model:input=>{
      seen = adapter.prepare(input).messages
      const i = seen.filter(m=>m.role==='tool').length
      return i===turns ? {kind:'answer',text:'已核对。'} :
        {kind:'tools',calls:[{id:'search-'+i,ref:web.ref,args:{query:queries[i]}}]}
    },
  })
  const final = await loop.run({id:'work',actorId:ctx.actorId,taskId:ctx.taskId,prompt:'比较团队协作工具'})
  assert.equal(final.status,'candidate',final.reason)
  assert.ok(state)
  assert.deepEqual(searches,queries.slice(0,turns))
  assert.deepEqual(ledger(),before)
  assert.deepEqual(final.operations,state.operations)
  return {state,seen,tools,project,options,builder,web}
}

test('五轮 Exa 检索在默认窗口内完成，标题、摘录与链接仅展示一次，原消息和工具账本不变',async t=>{
  const {state,seen,tools,builder,options} = await exercise(t,queries.length)
  const raw = await createRuntimeContext(builder,{...options,window:160_000}).context(state)
  for (const {id,call,result} of state.operations) {
    const before = raw.find(m=>m.callId===call.id)!
    const after = seen.find(m=>m.callId===call.id)!
    const original = JSON.parse(before.content).output as Output
    const compact = JSON.parse(after.content).output
    assert.ok(result)
    assert.equal(result.status,'succeeded')
    assert.deepEqual(tools.inspect(ctx,id),result)
    assert.deepEqual(result.output,original)
    const {sources,results,evidence,checkedAt} = original.structuredContent
    assert.equal(evidence.provider,'exa-web')
    assert.equal(evidence.tool,name)
    assert.equal(new Date(checkedAt).toISOString(),checkedAt)
    assert.deepEqual(compact,{source:original.source,content:original.content,structuredContent:{evidence,checkedAt}})
    assert.equal(results.length,5)
    assert.deepEqual(sources,results.map(row=>row.url))
    for (const {title,excerpt,url} of results) {
      for (const value of [title,excerpt,url]) {
        assert.equal(before.content.split(value).length-1,value===url?3:2)
        assert.equal(after.content.split(value).length-1,1)
      }
    }
  }
  const bytes = (messages:readonly ModelMessage[])=>Buffer.byteLength(JSON.stringify(messages))
  t.diagnostic('五次查询共 25 条资料，模型消息由 '+bytes(raw)+' 字节减至 '+bytes(seen)+' 字节')
  assert.ok(bytes(seen)<bytes(raw)*0.6)
  await assert.rejects(createRuntimeContext(builder,options).context(state),err=>
    err instanceof ContextUnavailable && err.gaps.some(g=>g.blocking&&g.reason==='capacity'))
})

test('Exa 额外正文、未展示字段、来源不符及同名手工工具均保留原始回执',async t=>{
  const {state,tools,web,project} = await exercise(t,1)
  const result = state.operations[0].result!
  assert.ok(project(state,result))
  assert.equal(project(state,{...result,id:'different-operation'}),undefined)
  assert.equal(project(state,{...result,status:'failed'}),undefined)
  const alter:((out:Output)=>void)[] = [
    out=>{out.content[0].text+='\n新补充说明。'},
    out=>{out.content.push({type:'text',text:'附加段落'})},
    out=>{Object.assign(out.structuredContent,{additional:'其他资料'})},
    out=>{Object.assign(out.structuredContent.results[0],{author:'新增作者'})},
    out=>{out.structuredContent.results[0].excerpt='修订过的摘录'},
    out=>{out.structuredContent.sources.reverse()},
    out=>{out.structuredContent.evidence.source='https://other.example.org/mcp'},
    out=>{out.source.bindingRef='wrong-binding'},
  ]
  for (const change of alter) {
    const output = structuredClone(result.output) as Output
    change(output)
    const changed = {...result,output}
    // Return the same changed result from inspect so the comparison exercises the payload checks.
    const view = projectToolOutput({selected:()=>tools.selected(ctx),inspect:()=>changed})
    assert.equal(view(state,changed),undefined)
  }
  const alias = {...web,inputSchema:{},bindingRef:'local.copy'}
  alias.ref = toolRef(alias)
  const output = structuredClone(result.output) as Output
  output.source.bindingRef = alias.bindingRef
  const manual = {...result,ref:alias.ref,output}
  assert.equal(projectToolOutput({selected:()=>[alias],inspect:()=>manual})(state,manual),undefined)
})
