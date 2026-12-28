import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ContextBuilder, ContextUnavailable, createRuntimeContext } from '../src/harness/context/index.ts'
import type { ModelMessage } from '../src/harness/model/types.ts'
import { AgentLoop, type RunState } from '../src/harness/runtime/index.ts'
import { createTextStats, toolRef } from '../src/harness/tools/index.ts'
import { McpMarket } from '../src/host/mcp-market/index.ts'
import { projectToolOutput } from '../src/host/project-tool-output.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'

const ctx = { actorId:'tester', taskId:'project', runId:'mock', main:true }
const settings: Settings = {
  workspace:'.', notifications:false, retryCount:0, skillDepth:8, retentionDays:7,
  model:{provider:'demo',model:'',endpoint:'',effort:'default',roles:[]},
}
const excerpt = '群内多人协作，支持智能体派工、互相复核与人工审查。'

async function exercise(t: TestContext) {
  const db = new SqliteStore()
  const market = new McpMarket(db, {
    accountId:'owner', deviceId:'desktop', settings:()=>settings, online:()=>true,
    agents:()=>[{id:ctx.actorId,ownerId:'owner',ownerName:'本人',shared:false,name:'小满',role:'调研'}],
    fetch:async url=>{
      if (String(url).endsWith('/readme')) {
        const text = '# 功能\n- ' + excerpt + '\n- 支持多人共同编辑。'
        return Response.json({type:'file', encoding:'base64', size:Buffer.byteLength(text),content:Buffer.from(text).toString('base64')})
      }
      const items = Array.from({length:4},(_,i)=>({
        private:false, full_name:'demo/chat-'+i, html_url:'https://github.com/demo/chat-'+i,
        updated_at:'2026-12-20T12:00:00Z', stargazers_count:12+i, license:{spdx_id:'MIT'},
        description:'适用于对话、分工和群聊的智能体协作软件。'.repeat(5),
      }))
      return Response.json({items,total_count:items.length,incomplete_results:true})
    },
  })
  t.after(()=>{market.close();db.close()})
  const tools = market.turnTools(ctx.actorId,ctx.taskId,()=>true)
  market.bind(tools,ctx,()=>true)
  await market.command('mcp.market.settings',{automatic:true,onlineSearch:false,researchAccess:true,weatherAccess:false})
  await market.command('mcp.market.install',{actorId:ctx.actorId,id:'github-projects'})
  const [github] = tools.search(ctx,'',{name:'search_projects'})
  const stat = tools.register(createTextStats())
  const options = {
    model:'mock',protocol:'chat',audience:['owner'],window:65_536,reserve:4_096,acceptsTools:true,
    tools:()=>tools.definitions(ctx,[github.ref,stat]),
  }
  const builder = new ContextBuilder(db,{authorize:()=>true})
  const project = projectToolOutput(tools)
  const adapter = createRuntimeContext(builder,{...options, projectToolOutput:project})
  let seen: ModelMessage[] = []
  let state: Readonly<RunState> | undefined
  const loop = new AgentLoop(db,{
    tools,authorize:()=>true,context:s=>{state=s;return adapter.context(s)},
    model:input=>{
      const prepared = adapter.prepare(input)
      if (prepared.messages.at(-1)?.role === 'user') return {kind:'tools',calls:[
        {id:'research',ref:github.ref,args:{topic:'ai-chat',limit:4,includeReadme:true}},
        {id:'count',ref:stat,args:{text:'测试'}},
      ]}
      seen = prepared.messages
      return {kind:'answer',text:'已核对。'}
    },
  })
  const final = await loop.run({id:'work',actorId:ctx.actorId,taskId:ctx.taskId,prompt:'核对四款软件'})
  assert.equal(final.status,'candidate',final.reason)
  assert.ok(state)
  assert.deepEqual(state.operations,final.operations)
  return {tools, github, builder, options, seen, project, state}
}

test('模型只接收一次 GitHub 项目说明及完整结构，账本和原消息均保留，其他工具不变', async t=>{
  const {tools,builder,options,seen,project,state} = await exercise(t)
  const before = state.messages.find(msg=>msg.callId==='research')!
  const after = seen.find(msg=>msg.callId==='research')!
  const original = JSON.parse(before.content)
  const compact = JSON.parse(after.content)
  assert.equal(before.content.split(excerpt).length-1,8)
  assert.equal(after.content.split(excerpt).length-1,4)
  assert.deepEqual(compact.output.structuredContent,original.output.structuredContent)
  assert.deepEqual(compact.output.source,original.output.source)
  assert.match(compact.output.content[0].text,/功能未经试用/)
  assert.match(compact.output.content[0].text,/搜索结果不完整/)
  assert.deepEqual(tools.inspect(ctx,state.operations[0].id)?.output,original.output)
  assert.deepEqual(seen.find(msg=>msg.callId==='count'),state.messages.find(msg=>msg.callId==='count'))
  const raw = await createRuntimeContext(builder,options).context(state)
  assert.deepEqual(raw.find(msg=>msg.callId==='research'),before)
  const size = (messages:readonly ModelMessage[])=>Buffer.byteLength(JSON.stringify(messages))
  const saved = size(raw)-size(seen)
  assert.ok(saved>1500)
  t.diagnostic('模拟四个项目的完整消息 ' + size(raw) + ' 字节，去重后 ' + size(seen) + ' 字节')
  const tight = {...options,window:options.reserve + size(seen) + Buffer.byteLength(JSON.stringify(options.tools())) + 1024}
  await assert.rejects(createRuntimeContext(builder,tight).context(state), err=>
    err instanceof ContextUnavailable && err.gaps.some(g=>g.blocking&&g.reason==='capacity'))
  const fit = createRuntimeContext(builder,{...tight,projectToolOutput:project})
  assert.deepEqual(await fit.context(state),seen)
  before.content = after.content
  await assert.rejects(fit.context(state),{name:'ContextUnavailable'})
})

test('同名手动服务、非成功回执、失配账本和附加正文不做去重',async t=>{
  const {tools,github,project,state} = await exercise(t)
  const op = state.operations[0]
  const result = op.result!
  const output = JSON.parse(state.messages.find(msg=>msg.callId==='research')!.content).output
  assert.ok(project(state,result))
  assert.equal(project(state,{...result,status:'failed'}),undefined)
  assert.equal(project(state,{...result,id:'other'}),undefined)
  const manual = {...github,bindingRef:'local.alias',inputSchema:{}}
  manual.ref = toolRef(manual)
  const spoof = {...result,ref:manual.ref,output:{...output,source:{...output.source,bindingRef:manual.bindingRef}}}
  assert.equal(projectToolOutput({selected:()=>[manual],inspect:()=>spoof})(state,spoof),undefined)
  const selected = ()=>tools.selected(ctx)
  output.content[0].text += '\n附加说明，尚未进入结构化结果。'
  const extended = {...result,output}
  assert.equal(projectToolOutput({selected,inspect:()=>extended})(state,extended),undefined)
  assert.equal(projectToolOutput({selected:()=>[],inspect:()=>result})(state,result),undefined)
})
