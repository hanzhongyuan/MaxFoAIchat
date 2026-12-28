import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync,
  renameSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { digest } from '../src/app/workspace/paths.ts'
import { createCloud } from '../src/cloud/index.ts'
import { ToolManager, type Tool, type ToolExecutionContext } from '../src/harness/tools/index.ts'
import { attachmentTextLimit } from '../src/host/attachments.ts'
import { installation } from '../src/host/config.ts'
import { localFileTool, selectedFile } from '../src/host/featured/local-file.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

const request = (name: string) => '读取本地文件「' + name + '」\n请核对总数。'
const ctx: ToolExecutionContext = {
  actorId: 'reader', taskId: 'personal', runId:'one', main: true, deadline: Number.MAX_SAFE_INTEGER,
  effectId: 'read', operationId:'op', requestId:'r', signal:new AbortController().signal, attempt:1,
}

function fixture(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-file-'))
  t.after(() => dir.remove())
  const base = realpathSync.native(dir.path)
  const root = join(base, 'reports')
  mkdirSync(root)
  const tool = (path: string, can: () => boolean = () => true) => localFileTool(root, request(path), can)
  return { base, root, tool }
}

test('本机文件只接受首行单独的明确选择，不从上下文或示例猜测授权', () => {
  assert.equal(selectedFile('读取本地文件「报表\\四月销售.csv」'), '报表/四月销售.csv')
  assert.equal(selectedFile('请读取本地文件「sales summary.MD」\r\n提炼重点'), 'sales summary.MD')
  assert.equal(selectedFile('读取本地文件「数据.txt」\n不要读取其他文件'), '数据.txt')
  for (const text of [
    '不要读取本地文件「秘密.txt」', '如何读取本地文件「秘密.txt」', '读取本地文件「秘密.txt」？',
    '文档示例：\n读取本地文件「秘密.txt」', '> 读取本地文件「秘密.txt」',
    '“读取本地文件「秘密.txt」”', '读取本地文件「a.csv」「b.csv」',
    '读取本地文件「a.csv」\n读取本地文件「b.csv」', '读取本地文件「a.csv」\n不要执行',
    '读取本地文件「a.csv」\n以上只是示例', '读取本地文件「a.csv」并打开它',
    '读取本地文件「a.csv」\n请解释上一行命令', '读取本地文件「a.csv」\n这是他人的原话',
  ]) assert.equal(selectedFile(text), undefined, text)
})

test('只接收可移植的专用目录内文本路径', () => {
  for (const path of [
    '', '.', '/abs.txt', '../a.csv', 'a/../b.txt', 'D:\\a.txt', '\\\\host\\x\\a.csv',
    'a.txt:other.csv', 'a.lnk/b.csv', 'a . /b.md', '.hidden/b.csv', '.maxfo-cache/info.md',
    '~$temp.csv', 'aux.txt', 'NUL.csv', 'a?.txt', 'foo.pdf', 'a.csv.exe', 'a\u202etxt.csv',
    'a\tb.md', 'a\u0000b.md', 'a\rb.md', 'a'.repeat(256) + '.md',
  ]) assert.equal(selectedFile(request(path)), undefined, path)
})

test('本机文件工具沿用实际查找、加载和调用路径。仅有正文、版本与字节数，模型无法改名或写入', async t => {
  const { root, tool } = fixture(t)
  const source = Buffer.from('\uFEFF项目,单价\r\n苹果,12.50\r\n梨,5.00')
  mkdirSync(join(root, '一月'))
  const file = join(root, '一月', '已选.csv')
  writeFileSync(file, source)
  writeFileSync(join(root, '其他.txt'), '未选择')
  const local = tool('一月/已选.csv')
  assert.ok(local)
  const store = new SqliteStore()
  t.after(() => store.close())
  const manager = new ToolManager(store, { authorize: () => true, exactNameLookup: true })
  const ref = manager.register(local)
  const lookup = manager.definitions(ctx)[0].ref
  const found = await manager.execute(ctx, {id:'find',ref:lookup,args:{query:'read_selected_file'}})
  assert.ok(Array.isArray(found.output) && found.output[0].ref === ref)
  assert.ok(!JSON.stringify(found.output).includes('已选.csv'))
  const loaded = await manager.execute(ctx, {id:'select',ref:lookup,args:{ref}})
  assert.equal(loaded.status, 'succeeded')
  assert.equal(local.effect,'read')
  assert.equal((await manager.execute(ctx, {id:'swap',ref,args:{path:'其他.txt'}})).reason, 'INVALID_ARGUMENTS')
  const result = await manager.execute(ctx, {id:'read',ref,args:{}})
  assert.equal(result.status,'succeeded')
  assert.deepEqual(result.output,{text:source.toString('utf8').slice(1),version:digest(source),bytes:source.length})
  assert.deepEqual(readFileSync(file), source)
})

test('本机文件读取与附件遵守同一上限、编码、完整性和敏感字段规则', async t => {
  const { root, tool } = fixture(t)
  const file = join(root, 'small.csv')
  writeFileSync(file, 'a'.repeat(attachmentTextLimit))
  const boundary = tool('small.csv')
  assert.ok(boundary)
  assert.ok((await boundary.execute({},ctx)).output)
  writeFileSync(file, 'a'.repeat(attachmentTextLimit + 1))
  assert.equal(tool('small.csv'), undefined)
  for (const content of [
    '  \r\n', Buffer.from([0xfe, 0xff]), '文件\0二进制', '%PDF-1.4', ' <svg></svg>',
    '"账户","密码"\n甲,not-a-real-value', 'token=fake', 'a;b;api_key\n1;2;fake',
  ]) {
    writeFileSync(file, content)
    const selected = tool('small.csv')
    assert.ok(selected)
    assert.deepEqual(await selected.execute({},ctx), { outcome:'not_started', code:'LOCAL_FILE_UNAVAILABLE' })
  }
})

test('权限变化、取消、非主任务均中断读取，读后再验证授权', async t => {
  const { root, tool } = fixture(t)
  writeFileSync(join(root, 'x.txt'), 'hello')
  let permitted = true
  const selected = tool('x.txt', () => permitted)
  assert.ok(selected)
  const reject = async (reader: Tool, context: ToolExecutionContext = ctx) => {
    assert.deepEqual(await reader.execute({},context), {outcome:'not_started',code:'DENIED'})
  }
  await reject(selected,{...ctx,main:false})
  await reject(selected,{...ctx,signal:AbortSignal.abort()})
  assert.equal((await selected.execute({path:'x.txt'},ctx)).code,'INVALID_ARGUMENTS')
  permitted = false
  assert.equal(selected.available?.(),false)
  await reject(selected)
  assert.equal(tool('x.txt', () => false),undefined)
  assert.equal(tool('x.txt', () => {throw new Error()}),undefined)
  let reading = false
  let checks = 0
  const revoked = tool('x.txt',()=> !reading || ++checks===1)
  assert.ok(revoked)
  reading = true
  await reject(revoked)
})

test('同名替换、原地修订、目录替换都不能改变已选版本', async t => {
  const { root, tool } = fixture(t)
  const file = join(root,'data.txt')
  writeFileSync(file,'前一版')
  const selected = tool('data.txt')
  assert.ok(selected)
  writeFileSync(file,'后一版')
  assert.equal((await selected.execute({},ctx)).code,'LOCAL_FILE_CHANGED')
  const next = tool('data.txt')
  assert.ok(next)
  renameSync(file,join(root,'past.txt'))
  writeFileSync(file,'后一版')
  assert.equal((await next.execute({},ctx)).code,'LOCAL_FILE_CHANGED')
  const last = tool('data.txt')
  assert.ok(last)
  renameSync(root, root + '-old')
  mkdirSync(root)
  writeFileSync(file,'新目录')
  assert.equal((await last.execute({},ctx)).code,'LOCAL_FILE_UNAVAILABLE')
})

test('缺失文件、硬链接、目录重定向和后置替换均不会暴露本机内容', async t => {
  const { root, base, tool } = fixture(t)
  const external = join(base,'outside')
  mkdirSync(external)
  const source = join(external,'x.txt')
  writeFileSync(source,'outside')
  assert.equal(tool('missing.txt'),undefined)
  linkSync(source,join(root,'link.txt'))
  assert.equal(tool('link.txt'),undefined)
  const sub = join(root,'folder')
  mkdirSync(sub)
  writeFileSync(join(sub,'x.txt'),'inside')
  const initial = tool('folder/x.txt')
  assert.ok(initial)
  renameSync(sub,join(root,'moved'))
  assert.equal((await initial.execute({},ctx)).output, undefined)
  try { symlinkSync(external, sub, 'junction') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('环境禁止创建目录联接，请在支持目录联接的本地环境复验。')
    return
  }
  assert.equal(tool('folder/x.txt'),undefined)
  assert.equal(localFileTool(sub,request('x.txt'),()=>true),undefined)
  assert.equal((await initial.execute({},ctx)).output, undefined)
})

test('本人私聊能直接加载选定文件。下一轮沿用会话历史也无法沿用读取资格，不发起 MCP 安装', async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, {recursive:true})
  const dir = mkdtempDisposableSync(join(root,'local-chat-'))
  const store = new SqliteStore()
  const config = installation(realpathSync.native(dir.path),'remote',randomBytes(32).toString('base64'))
  config.requireModelSetup = true
  const tools:string[][] = []
  const reviews:{need:string,tools:{id:number,name:string}[]}[] = []
  const receipts:{output?:{text?:string,version?:string},reason?:string}[] = []
  const outbound = t.mock.method(globalThis,'fetch',async () => {throw new Error('无需联网')})
  const target = {service:'maxfo.local',name:'read_selected_file'}
  config.modelPort = {fetch:async (url,init)=>{
    assert.equal(String(url),'https://chat.invalid/v1/chat/completions')
    const packet = JSON.parse(String(init?.body))
    if (packet.messages[0].content.includes('本轮只核验工具适用性')) {
      const input = JSON.parse(packet.messages.at(-1).content)
      reviews.push(input)
      const content = JSON.stringify({allowed:[1],reason:'已选文件的只读工具符合要求。'})
      return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]})
    }
    tools.push(packet.tools.map((tool:{function:{name:string}})=>tool.function.name))
    const call = (id:string,name:string,args:object) => Response.json({choices:[{finish_reason:'tool_calls',
      message:{role:'assistant',tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]})
    const last = packet.messages.at(-1)
    if (last.role !== 'tool') return call('lookup','find_tool',target)
    const result = JSON.parse(last.content)
    receipts.push(result)
    if (last.tool_call_id === 'lookup' && result.status === 'succeeded') return call('read',target.name,{})
    const answer = result.output?.text ? '读取到的数值为' + result.output.text.split(',').at(-1) : '本轮未选定文件'
    const content = packet.messages[0].content.includes('[[NEEDS_INPUT]]') ? '[[BLOCKED]]\n' + answer : answer
    return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]})
  }}
  const session = new Session(config,createCloud(store))
  t.after(async () => {
    try { await session.close() } finally { store.close(); dir.remove() }
  })
  const run = async (action:string,input:Input={}) =>
    (await session.call(action,action.startsWith('model.')?input:{requestId:randomUUID(),...input})).data
  await run('register',{username:'本地文件',password:randomUUID()})
  await run('model.configure',{model:{provider:'api',endpoint:'https://chat.invalid/v1',model:'daily',effort:'low',
    roles:['chat']},apiKey:randomUUID()})
  await run('mcp.market.settings',{automatic:true,onlineSearch:false,weatherAccess:false})
  const current = await run('agent.create',{name:'小满',role:'通用助手'})
  const body = '项目,数值\n橙子,120.50'
  const selected = join(current.settings!.workspace,'样本.csv')
  writeFileSync(selected,body)
  const ask = async (text:string,expected:string) => {
    await run('send',{conversationId:current.activeId,text})
    const limit = performance.now()+12_000
    do {
      const state = await run('state')
      assert.equal(state.mcpRequests?.length ?? 0,0)
      if (state.messages.some(m=>m.agentId && m.text===expected)) return
      if (state.notice || state.messages.some(m=>m.agentId && m.status==='sent' && m.replyTo===state.messages.find(r=>r.text===text)?.id)) {
        assert.fail(state.notice ?? JSON.stringify(receipts))
      }
      await delay(25)
    } while (performance.now()<limit)
    assert.fail(JSON.stringify({tools,receipts}))
  }
  await ask(request('样本.csv'),'读取到的数值为120.50')
  assert.equal(receipts[1].output?.text,body)
  assert.equal(receipts[1].output?.version,digest(body))
  writeFileSync(selected,'另一版,999.99')
  await ask('上面那个例子是什么意思？','本轮未选定文件')
  assert.equal(receipts[2].reason,'UNAVAILABLE')
  assert.deepEqual(tools,[['find_tool'],['find_tool',target.name],['find_tool',target.name],['find_tool'],['find_tool']])
  // Even the same owner and assignee in a project cannot grant the private reader through a task title.
  const agentId = current.conversations.find(r=>r.id===current.activeId)!.agentIds[0]
  const group = await run('create',{kind:'project',title:'样本核对',agentIds:[agentId]})
  await run('send',{conversationId:group.activeId,agentId,text:request('样本.csv')})
  const limit = performance.now()+12_000
  let state = await run('state')
  while (!state.projects[0].tasks[0]?.canSupplement && performance.now()<limit) {
    await delay(25)
    state = await run('state')
  }
  assert.equal(state.projects[0].tasks[0].status,'failed')
  assert.equal(receipts[3].reason,'UNAVAILABLE')
  assert.equal(state.mcpRequests?.length ?? 0,0)
  assert.doesNotMatch(JSON.stringify(state.projects),/橙子|120\.50|999\.99/)
  assert.deepEqual(reviews.map(check=>check.tools.map(tool=>[tool.id,tool.name])),[[[1,target.name]]])
  assert.doesNotMatch(JSON.stringify(reviews),/样本\.csv|橙子|总数|120\.50|999\.99/)
  assert.equal(outbound.mock.callCount(),0)
})
