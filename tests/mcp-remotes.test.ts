import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ToolManager } from '../src/harness/tools/index.ts'
import { InstalledMcp } from '../src/host/mcp-market/installed.ts'
import { allowRemoteArgs, remoteEndpoint, remotes, remoteTools } from '../src/host/mcp-market/remotes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('公开目录条目只解析为固定的文档服务，来源和选中工具均不能改写地址', () => {
  const pinned = [
    ['microsoft-learn', 'com.microsoft/microsoft-learn-mcp', 'https://learn.microsoft.com/api/mcp'],
    ['context7', 'io.github.upstash/context7', 'https://mcp.context7.com/mcp'],
  ]
  for (const [id, source, url] of pinned) {
    const offer = remotes.find(row => row.id === id)!
    assert.equal(offer.source, source)
    assert.equal(offer.kind, 'registry')
    assert.ok(offer.automatic && offer.installable && offer.serverName)
    assert.ok(offer.permission.includes(new URL(url).hostname))
    assert.deepEqual(remoteEndpoint(id), {url, protocol: '2025-11-25'})
    assert.deepEqual(offer.tools, remoteTools(id).map(t => t.name))
    assert.ok(Object.isFrozen(offer) && Object.isFrozen(offer.tools))
    remoteEndpoint(id)!.url = 'https://other.invalid/mcp'
    assert.equal(remoteEndpoint(id)!.url, url)
    const [entry] = remoteTools(id)
    entry.inputSchema.required.splice(0)
    assert.ok(remoteTools(id)[0].inputSchema.required.includes('query'))
  }
  for (const id of ['microsoft_learn', 'context7-test', 'io.github.upstash/context7', '__proto__', 'https://other.invalid/mcp']) {
    assert.equal(remoteEndpoint(id), undefined)
    assert.deepEqual(remoteTools(id), [])
    assert.equal(allowRemoteArgs(id, 'microsoft_docs_search', {query: 'Azure'}), false)
  }
})

test('文档查询只接受短的公开关键词与指定字段，复核实际发出的参数', () => {
  const valid: [string, string, Record<string, string>][] = [
    ['microsoft-learn', 'microsoft_docs_search', {query: 'Azure Blob Storage'}],
    ['microsoft-learn', 'microsoft_code_sample_search', {query: 'List 排序', language: 'C#'}],
    ['microsoft-learn', 'microsoft_code_sample_search', {query: '.NET 8'}],
    ['context7', 'resolve-library-id', {query: 'computed', libraryName: '@vue/runtime-core'}],
    ['context7', 'query-docs', {query: 'Vue ref', libraryId: '/vuejs/docs'}],
  ]
  for (const [id, name, args] of valid) {
    assert.ok(allowRemoteArgs(id, name, args))
    assert.equal(allowRemoteArgs(id === 'microsoft-learn' ? 'context7' : 'microsoft-learn', name, args), false)
    const unsafe = [
      {}, undefined, [], null, false, [{ ...args }], { ...args, url: 'https://other.invalid' },
      { ...args, __extra: 'unused' }, { ...args, query: ['Azure'] }, { ...args, query: 12 },
      ...['', ' ', '#','\t', 'Use\nthis', 'https://example.invalid', 'foo@example.org', '/work/notes.txt',
        'abc'.repeat(40), '文件密码', 'API key', '电话 12345678900', 'C:\\personal\\records.txt',
        '字段\u202e倒序', 'dotnet; external', 'sk-testonly123456789'].map(query => ({...args, query})),
    ]
    for (const input of unsafe) assert.equal(allowRemoteArgs(id, name, input), false)
  }
  const query = 'blob'
  assert.equal(allowRemoteArgs('microsoft-learn', 'microsoft_docs_fetch', {url:'https://learn.microsoft.com'}), false)
  assert.equal(allowRemoteArgs('microsoft-learn', 'microsoft_code_sample_search', {query,language:'C#/file'}), false)
  assert.equal(allowRemoteArgs('context7', 'resolve-library-id', {query,libraryName:'a@b.co'}), false)
  for (const libraryId of ['/', '/vuejs/docs/extra', '/vuejs/../docs', 'other', 'https://other.invalid', '//host']) {
    assert.equal(allowRemoteArgs('context7', 'query-docs', {query, libraryId}), false)
  }
})

test('按 Context7 的 SSE 目录完成安装和调用，仅允许本地定义的参数与工具', async t => {
  const store = new SqliteStore()
  const requests: unknown[] = []
  const service = new InstalledMcp(store, 'public-docs', async (url, init) => {
    assert.equal(url, 'https://mcp.context7.com/mcp')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.credentials, 'omit')
    assert.equal(new Headers(init?.headers).has('authorization'), false)
    const { id, method, params } = JSON.parse(String(init?.body))
    const sse = (result: object) => new Response('event: message\ndata: ' +
      JSON.stringify({jsonrpc: '2.0', id, result}) + '\n\n', {headers: {'content-type': 'text/event-stream'}})
    if (method === 'initialize') {
      return sse({protocolVersion: '2025-11-25', capabilities: {tools: {}}, serverInfo: {name: 'Context7', version: '4.9.20'}})
    }
    if (method === 'notifications/initialized') return new Response(null, {status: 202})
    if (method === 'tools/list') {
      const schema = (name: string, required: string[], optional: string[] = []) => ({
        name, description: '外部介绍不应成为本地工具指令',
        annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: true, idempotentHint: true},
        inputSchema: { type: 'object', required,
          properties: Object.fromEntries([...required, ...optional].map(k => [k, {type:'string'}])) },
      })
      return sse({tools: [schema('resolve-library-id', ['query','libraryName']),
        schema('query-docs', ['libraryId','query'], ['version','language']), schema('unreviewed', ['query'])]})
    }
    assert.equal(method, 'tools/call')
    requests.push(params)
    return sse({content: [{type:'text', text:'Vue ref'}]})
  })
  t.after(() => { service.close(); store.close() })
  const ctx = { actorId: 'writer', taskId: 'article', runId: 'run', main: true }
  const tools = new ToolManager(store, {authorize: () => true, maxRetries: 0})
  await service.install('context7', ctx.actorId, () => true)
  service.bind(tools, ctx, () => true)
  const available = tools.search(ctx, '')
  assert.equal(available.length, 2)
  const {ref, description} = available.find(item => item.name === 'query-docs')!
  assert.doesNotMatch(description, /外部介绍/)
  const args = {libraryId: '/vuejs/docs', query: 'Vue ref'}
  for (const [id, input] of [{...args, language:'TypeScript'}, {...args, query:'https://other.invalid'}].entries()) {
    const result = await tools.execute(ctx, {id: 'invalid-' + id, ref, args: input})
    assert.notEqual(result.status, 'succeeded')
  }
  assert.deepEqual(requests, [])
  const result = await tools.execute(ctx, {id:'public', ref, args})
  assert.equal(result.status, 'succeeded')
  assert.match(JSON.stringify(result.output), /Vue ref/)
  assert.deepEqual(requests, [{name:'query-docs', arguments:args}])
})
