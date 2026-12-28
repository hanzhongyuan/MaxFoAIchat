import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolManager, toolRef, type ToolArgs, type ToolExecutionContext } from '../src/harness/tools/index.ts'
import { materialTools } from '../src/host/featured/material-tools.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const ctx: ToolExecutionContext = {
  actorId:'reader', taskId:'task', runId:'run', main:true, requestId:'request', operationId:'op', effectId:'effect',
  attempt:1, signal:new AbortController().signal, deadline:Date.now()+60_000,
}

function fixture(text: string) {
  let reads = 0
  const input = {current:{text, version:'v1'} as {text:string, version:string} | undefined}
  const tools = materialTools(async signal => {
    assert.equal(signal, ctx.signal)
    reads++
    return input.current
  })
  const call = async (name: string, args: ToolArgs = {}) => tools.find(t => t.name === 'material_' + name)!.execute(args, ctx)
  const run = async (name: string, args: ToolArgs = {}) => {
    const {output, code} = await call(name, args)
    assert.ok(output && typeof output === 'object', code)
    assert.ok(Buffer.byteLength(JSON.stringify(output)) <= 16 * 1024)
    return output as Record<string, unknown>
  }
  return {input, tools, run, call, reads:() => reads}
}

test('材料工具由宿主绑定，受工具目录授权和参数限制，不能透传正文、路径或链接', async t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  let reads = 0
  const tools = materialTools(async () => ({text:'授权材料', version:'read-' + ++reads}))
  const manager = new ToolManager(store, {authorize:() => true, exactNameLookup:true})
  const refs = tools.map(tool => manager.register(tool))
  assert.deepEqual(refs, materialTools(async () => undefined).map(toolRef))
  assert.deepEqual(tools.map(t => t.name), ['material_read','material_find','material_table'])
  const [find] = manager.definitions(ctx)
  for (const [i, tool] of tools.entries()) {
    assert.equal(tool.service, 'maxfo.material')
    assert.equal(tool.effect, 'read')
    const loaded = await manager.execute(ctx, {id:'find'+i, ref:find.ref, args:{service:tool.service, name:tool.name}})
    assert.equal(loaded.status, 'succeeded')
    const bad = await manager.execute(ctx, {id:'bad'+i, ref:refs[i], args:{path:'other.csv', text:'替换正文'}})
    assert.equal(bad.reason, 'INVALID_ARGUMENTS')
    assert.equal((await tool.execute({url:'https://example.invalid'}, ctx)).code, 'INVALID_ARGUMENTS')
  }
  assert.equal(reads, 0)
  for (const id of ['first', 'second']) {
    const got = await manager.execute(ctx, {id, ref:refs[0], args:{}})
    assert.equal(got.status, 'succeeded')
    assert.deepEqual(got.output, {available:true, version:'read-' + reads,
      totalLines:1, lines:[{line:1, column:1, text:'授权材料'}], truncated:false})
  }
  assert.equal(reads, 2)
})

test('按原始行号分页，不切断 Unicode 字符，长行可接续，版本变化或取消授权不复用前页', async () => {
  const long = '😀'.repeat(2000)
  const {run, input, reads} = fixture('第一行\r\n' + long + '末尾\r第三行\n')
  const first = await run('read', {limit:1})
  assert.equal(first.totalLines, 4)
  assert.deepEqual(first.lines, [{line:1, column:1, text:'第一行'}])
  assert.equal(first.truncated, true)
  assert.equal(first.nextStart, 2)
  const second = await run('read', {version:first.version, start:first.nextStart})
  assert.deepEqual(second.lines, [{line:2, column:1, text:long}])
  assert.equal(second.nextStart, 2)
  assert.equal(second.nextColumn, 2001)
  const tail = await run('read', {start:second.nextStart, column:second.nextColumn, version:second.version})
  assert.deepEqual(tail.lines, [{line:2, column:2001, text:'末尾'}, {line:3, column:1, text:'第三行'}, {line:4, column:1, text:''}])
  assert.equal(tail.truncated, false)
  input.current = {text:'新版正文', version:'v2'}
  const stale = await run('read', {version:first.version})
  assert.equal(stale.available, false)
  assert.equal(stale.version, 'v2')
  assert.doesNotMatch(JSON.stringify(stale), /新版正文|第一行/)
  input.current = undefined
  assert.match(String((await run('read')).notice), /没有已授权/)
  assert.equal(reads(), 5)
})

test('关键词只做字面查找，返回首个命中的字符列和有限上下文，未命中时结果为空', async () => {
  const {run} = fixture('😀.*.*\n普通文字\n' + '甲'.repeat(500) + '.*末尾')
  const first = await run('find', {keyword:'.*', limit:1})
  assert.deepEqual(first.matches, [{line:1, column:2, fromColumn:1, text:'😀.*.*', excerpt:false}])
  assert.equal(first.nextStart, 3)
  const next = await run('find', {keyword:'.*', start:first.nextStart})
  assert.deepEqual(next.matches, [{line:3, column:501, fromColumn:401, text:'甲'.repeat(100)+'.*末尾', excerpt:true}])
  assert.deepEqual((await run('find', {keyword:'不存在'})).matches, [])
})

test('CSV 复用引号、空行和异常行规则，记录号与物理行号分开，汇总不回显整份数据', async () => {
  const {run} = fixture('\uFEFF品名,金额\r\n"甲, ""A""\r\n店",0.1\r\n\r\n缺列\r\n乙,0.2\r\n甲店,')
  const first = await run('table', {limit:1})
  assert.equal(first.format, 'csv')
  assert.equal(first.totalRows, 4)
  assert.deepEqual(first.header, ['品名','金额'])
  assert.deepEqual(first.rows, [{row:1, line:2, cells:['甲, "A"\n店','0.1']}])
  assert.deepEqual(first.skippedLines, [5])
  assert.equal(first.nextStart, 3)
  const second = await run('table', {start:first.nextStart, version:first.version})
  assert.deepEqual(second.rows, [{row:3, line:6, cells:['乙','0.2']}, {row:4, line:7, cells:['甲店','']}])
  const summary = await run('table', {action:'summary'})
  assert.equal(summary.version, 'v1')
  assert.equal(summary.rows, 3)
  assert.equal(summary.skippedRows, 1)
  assert.ok(Array.isArray(summary.columns))
  assert.equal(summary.columns[1].sum, 0.3)
  assert.equal(summary.columns[1].missing, 1)
  assert.doesNotMatch(JSON.stringify(summary), /甲店|缺列|乙/)
})

test('TSV 可无表头，按列或全表筛选，并按记录号续查', async () => {
  const {run} = fixture('甲\t一\n乙\t甲\n"甲\t乙"\t三')
  const args = {action:'filter', keyword:'甲', header:false}
  const all = await run('table', args)
  assert.deepEqual(all.header, ['列 1','列 2'])
  assert.equal(all.format, 'tsv')
  assert.equal(all.matchedRows, 3)
  const one = await run('table', {...args, column:1, limit:1})
  assert.equal(one.matchedRows, 2)
  assert.equal(one.nextStart, 3)
  const next = await run('table', {...args, column:1, start:one.nextStart})
  assert.deepEqual(next.rows, [{row:3, line:3, cells:['甲\t乙','三']}])
  assert.match(String((await run('table', {...args, column:3})).notice), /超出/)
})

test('限制输入、输出及参数，含敏感字段和超限表格不交出正文或不完整统计', async () => {
  const {call, run, reads, input} = fixture('a\nb')
  for (const args of [{start:0}, {limit:51}, {action:'filter'}, {action:'summary', start:1},
    {action:'filter', keyword:'a', column:0}, {action:'rows', keyword:'a'}, {format:'xlsx'}]) {
    assert.equal((await call('table', args)).code, 'INVALID_ARGUMENTS')
  }
  assert.equal((await call('find', {keyword:'a\nb'})).code, 'INVALID_ARGUMENTS')
  assert.equal(reads(), 0)
  for (const text of [' \n\t', 'password=not-shared', '\n姓名,"api_key"\n用户,not-shared', 'a'.repeat(200_001)]) {
    input.current = {text, version:'v2'}
    const result = await run('read')
    assert.equal(result.available, false)
    assert.doesNotMatch(JSON.stringify(result), /not-shared/)
  }
  input.current = {text:'说明,金额\n'+'甲'.repeat(5000)+',2', version:'wide'}
  const wide = await run('table')
  assert.equal(wide.truncated, true)
  assert.match(String(wide.notice), /material_read/)
  input.current = {text:'n\n'+'1\n'.repeat(10_001), version:'v3'}
  const over = await run('table', {action:'summary'})
  assert.equal(over.available, false)
  assert.equal(over.columns, undefined)
  input.current = {text:'n\n'+'缺\n'.repeat(25)+'1', version:'v4'}
  const capped = await run('table', {action:'summary'})
  assert.equal(capped.warningCount, 25)
  assert.equal(capped.truncated, true)
  assert.match(String(capped.notice), /前 20/)
})

test('读取中止后不交付资料，权限异常不向模型转发错误正文', async () => {
  const stop = new AbortController()
  const [reader] = materialTools(async signal => {
    assert.equal(signal, stop.signal)
    stop.abort()
    return {text:'不可返回', version:'v1'}
  })
  await assert.rejects(async () => reader.execute({}, {...ctx, signal:stop.signal}), {name:'AbortError'})
  const [denied] = materialTools(async () => { throw new Error('文件路径或凭据') })
  const result = await denied.execute({}, ctx)
  assert.match(JSON.stringify(result), /权限/)
  assert.doesNotMatch(JSON.stringify(result), /文件路径或凭据/)
})
