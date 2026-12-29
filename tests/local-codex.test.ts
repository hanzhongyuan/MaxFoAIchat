import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { Completion } from '../src/harness/model/codec.ts'
import { prepareHTTP } from '../src/harness/model/transport.ts'
import type { ModelRequest } from '../src/harness/model/types.ts'
import { createCodexAdapter, macCodexCandidates } from '../src/host/local-codex.ts'

type Run = Parameters<typeof createCodexAdapter>[0]
function answer(receive: (line: string) => void, text: string) {
  receive(JSON.stringify({type: 'thread.started', thread_id: 'ignored'}))
  receive(JSON.stringify({type: 'turn.started'}))
  receive(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', phase: 'commentary', text: '进度说明'}}))
  receive(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text}}))
  receive(JSON.stringify({type: 'turn.completed'}))
}

const input = (overrides: object = {}): RequestInit => ({
  method: 'POST', body: JSON.stringify({
    model: 'codex-default', messages: [{role: 'user', content: '测试消息'}], ...overrides,
  }),
})
const functionSpec = {type: 'function', function: {name: 'check', parameters: {type: 'object'}}}

test('Codex availability uses login status only and does not disclose its output', async () => {
  let args: string[] = [], dir = '', stdin = ''
  const adapter = createCodexAdapter(async (argv, ctx) => {
    args = argv
    dir = ctx.cwd
    stdin = ctx.input
    ctx.receive('private login status')
    return true
  })
  assert.equal(await adapter.available(), true)
  assert.equal(await adapter.status(), 'ready')
  assert.deepEqual(args.slice(-2), ['login', 'status'])
  assert.equal(args.includes('exec'), false)
  assert.equal(stdin, '')
  assert.equal(existsSync(dir), false)
  assert.equal(await createCodexAdapter(async () => false).available(), false)
  assert.equal(await createCodexAdapter(async () => { throw new Error('hidden') }).available(), false)
})

test('Codex status distinguishes missing installs and unsupported systems from failed login checks', async () => {
  for (const [result, expected] of [
    ['missing', 'missing'], ['unsupported', 'unsupported'], [false, 'unavailable'],
  ] as const) {
    const adapter = createCodexAdapter(async (_, ctx) => {
      ctx.receive('private diagnostic')
      return result
    })
    assert.equal(await adapter.status(), expected)
    assert.equal(await adapter.available(), false)
  }
  const failed = createCodexAdapter(async () => { throw new Error('private diagnostic') })
  assert.equal(await failed.status(), 'unavailable')
})

test('Codex status discards late success and redetects after a user has logged in', async t => {
  const timeout = new AbortController()
  const clock = t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  let calls = 0
  const adapter = createCodexAdapter(async (_, ctx) => {
    calls++
    if (calls === 1) timeout.abort()
    ctx.receive('private identity')
    return true
  })
  assert.equal(await adapter.status(), 'unavailable')
  clock.mock.restore()
  assert.equal(await adapter.status(), 'ready')
  assert.equal(calls, 2)
})

test('Codex discovery failure cannot validate an otherwise complete turn', async () => {
  for (const failure of ['missing', 'unsupported'] as const) {
    const adapter = createCodexAdapter(async (_, ctx) => {
      answer(ctx.receive, 'discarded')
      return failure
    })
    const response = await adapter.complete(input())
    assert.equal(response.status, 502)
    assert.deepEqual(await response.json(), {error: {code: 'codex_incomplete'}})
  }
})

test('Codex model input stays on stdin, default model stays unset and only a final JSON answer is returned', async () => {
  let path = '', args: string[] = [], prompt = '', files: string[] = []
  const result = '{"valid":true,"summary":"已核对"}'
  const adapter = createCodexAdapter(async (argv, ctx) => {
    args = argv
    path = ctx.cwd
    files = readdirSync(path)
    prompt = ctx.input
    answer(ctx.receive, result)
    return true
  })
  const response = await adapter.complete(input())
  const data = await response.json()
  assert.equal(response.status, 200)
  assert.equal(data.choices[0].message.content, result)
  assert.equal(data.choices[0].finish_reason, 'stop')
  assert.equal(args.includes('--model'), false)
  assert.equal(args.includes('--effort'), false)
  assert.equal(args.at(-1), '-')
  assert.ok(prompt.includes('测试消息'))
  assert.ok(!args.join(' ').includes('测试消息'))
  for (const value of ['--ignore-user-config', '--no-read-memories', '--no-subagents', '--ephemeral', '--json']) {
    assert.ok(args.includes(value))
  }
  for (const name of ['shell_tool', 'plugins', 'apps', 'hooks', 'browser_use', 'memories']) {
    assert.equal(args[args.indexOf(name) - 1], '--disable')
  }
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only')
  assert.equal(args[args.indexOf('--web-search') + 1], 'disabled')
  assert.deepEqual(files, [])
  assert.equal(existsSync(path), false)
})

test('Codex tool suggestions pass through the real model codec, honoring aliases, effort and SSE framing', async () => {
  const request: ModelRequest = {
    requestId: 'request', workId: 'job', actorId: 'user', messages: [{role: 'user', content: '帮我计数'}],
    config: {
      model: 'model-v1', provider: 'openai-compatible', reasoningEffort: 'medium',
      baseURL: 'http://127.0.0.1:0/codex/v1', stream: true,
    },
    tools: [{name: '字数统计', ref: 'local.count@v2', inputSchema: {type: 'object'}, description: '计数'}],
  }
  let path = '', args: string[] = [], alias = ''
  const adapter = createCodexAdapter(async (argv, ctx) => {
    args = argv
    path = argv[argv.indexOf('--output-schema') + 1]
    alias = JSON.parse(readFileSync(path, 'utf8')).properties.calls.items.properties.name.enum[0]
    answer(ctx.receive, JSON.stringify({answer: '', calls: [{name: alias, arguments: '{"text":"一句话"}'}]}))
    return true
  })
  const transport = prepareHTTP(request, request.messages, {fetch: (_, init) => adapter.complete(init!)}, Date.now)
  const response = new Completion()
  const outcome = await transport.send(response, new AbortController().signal, 'tx')
  assert.equal(outcome.status, 'ok')
  assert.equal(response.finish, 'tool_calls')
  if (outcome.status === 'ok') {
    assert.equal(outcome.calls?.[0].ref, 'local.count@v2')
    assert.deepEqual(outcome.calls?.[0].args, {text: '一句话'})
  }
  assert.match(alias, /^tool_[a-f0-9]+$/)
  assert.equal(args[args.indexOf('--model') + 1], 'model-v1')
  assert.equal(args[args.indexOf('--effort') + 1], 'medium')
  assert.equal(existsSync(path), false)
})

test('Windows CLI generic diagnostics are ignored only before turn.started', async () => {
  const diagnostic = JSON.stringify({type: 'item.completed', item: {type: 'error', message: 'private'}})
  const probe = (startup: boolean) => createCodexAdapter(async (_, ctx) => {
    ctx.receive('{"type":"thread.started"}')
    if (startup) { ctx.receive(diagnostic); ctx.receive(diagnostic) }
    ctx.receive('{"type":"turn.started"}')
    if (!startup) ctx.receive(diagnostic)
    ctx.receive('{"type":"item.completed","item":{"type":"agent_message","text":"READY"}}')
    ctx.receive('{"type":"turn.completed"}')
    return true
  }).complete(input())
  const success = await probe(true)
  assert.equal(success.status, 200)
  assert.equal((await success.json()).choices[0].message.content, 'READY')
  const failure = await probe(false)
  assert.equal(failure.status, 502)
  assert.deepEqual(await failure.json(), {error: {code: 'codex_incomplete'}})
})

test('Codex rejects undeclared tools, malformed arguments, incomplete turns and CLI side effects', async () => {
  const cases: Run[] = [
    async (_, ctx) => { answer(ctx.receive, '{"answer":"fake","calls":[{"name":"check","arguments":"{}"}]}'); return true },
    async (_, ctx) => { answer(ctx.receive, '{"answer":"","calls":[{"name":"other","arguments":"{}"}]}'); return true },
    async (_, ctx) => { answer(ctx.receive, '{"answer":"","calls":[{"name":"check","arguments":"[]"}]}'); return true },
    async (_, ctx) => { ctx.receive('{"type":"item.started","item":{"type":"command_execution"}}'); return true },
    async (_, ctx) => { ctx.receive('{"type":"item.completed","item":{"type":"agent_message","text":"late"}}'); return true },
    async (_, ctx) => { ctx.receive('{"type":"turn.failed","error":{"message":"private"}}'); return true },
    async (_, ctx) => { answer(ctx.receive, '{"answer":"late","calls":[]}'); return false },
    async () => { throw new Error('private') },
  ]
  for (const run of cases) {
    const reply = await createCodexAdapter(run).complete(input({tools: [functionSpec]}))
    assert.equal(reply.status, 502)
    assert.deepEqual(await reply.json(), {error: {code: 'codex_incomplete'}})
  }
})

test('Codex rejects invalid models and foreign credentials before starting a process', async () => {
  let called = 0
  const adapter = createCodexAdapter(async () => { called++; return true })
  for (const request of [
    input({model: '--flag'}), input({reasoning_effort: 'custom'}), input({tools: [functionSpec, functionSpec]}),
    input({messages: [{role: ['user'], content: 'wrong'}]}), input({reasoning_effort: ['low']}), input({stream: 1}),
    input({messages: [{role: 'user', content: [{type: 'image_url'}]}]}),
    {...input(), method: 'GET'}, {...input(), headers: {authorization: 'Bearer fixture'}},
  ]) assert.equal((await adapter.complete(request)).status, 400)
  await assert.rejects(adapter.complete({...input(), signal: AbortSignal.abort()}), {name: 'AbortError'})
  assert.equal(called, 0)
})

test('Codex cancellation discards a late answer and cleans the temporary workspace', async () => {
  const abort = new AbortController()
  let path = '', cancelled = false
  const adapter = createCodexAdapter(async (_, ctx) => {
    path = ctx.cwd
    abort.abort(new Error('private'))
    cancelled = ctx.signal.aborted
    answer(ctx.receive, 'too late')
    return true
  })
  await assert.rejects(adapter.complete({...input(), signal: abort.signal}), {name: 'AbortError'})
  assert.ok(cancelled && path && !existsSync(path))
})

const query = {
  query: '查询公开文档', model: 'codex-default', effort: 'default', signal: new AbortController().signal,
}
const sourced = '参见[文档](https://docs.example.org/manual)。'
const search = {id: 'one', type: 'web_search', query: '公开文档'}
const completed = (item: object) => ({type: 'item.completed', item})
const started = (item: object) => ({type: 'item.started', item})
const reconnectEvents = [
  ...Array.from({length: 4}, (_, i) => ({type: 'error', message: 'Reconnecting... ' + (i+1) + '/4'})),
  completed({type:'error',message:'Falling back from WebSockets to HTTPS transport. stream disconnected before completion: timed out'}),
]

test('Codex 同一轮重连并切换传输后接受新的完整回执，只启动一次，不泄露中途诊断', async () => {
  let calls = 0
  const adapter = createCodexAdapter(async (argv,ctx) => {
    calls++
    return transcript([completed({type:'agent_message',text:'interrupted'}),...reconnectEvents],
      '{"answer":"最终答案","calls":[]}')(argv,ctx)
  })
  const result = await adapter.complete(input({tools:[functionSpec]}))
  assert.equal(calls,1)
  assert.equal(result.status,200)
  const body = await result.json()
  assert.equal(body.choices[0].message.content,'最终答案')
  assert.doesNotMatch(JSON.stringify(body),/interrupted|Reconnecting|timed out/)
})

test('重连前的旧答案、真实报错、失败或缺失的最终事件不得冒充本轮成功', async () => {
  const final = completed({type:'agent_message',text:'new answer'})
  const done = {type:'turn.completed'}
  for(const tail of [
    [done], [final], [final,{type:'turn.failed'}],
    [{type:'error',message:'permission denied'},final,done],
    [completed({type:'error',message:'private'}),final,done],
    [completed({type:'command_execution'}),final,done],
    [completed({type:'agent_message',phase:'commentary',text:'in progress'}),done],
  ]) {
    const adapter = createCodexAdapter(async (_,ctx) => {
      for(const event of [{type:'thread.started'},{type:'turn.started'},
        completed({type:'agent_message',text:'stale'}), ...reconnectEvents, ...tail]) ctx.receive(JSON.stringify(event))
      return true
    })
    const result=await adapter.complete(input())
    assert.equal(result.status,502)
    assert.deepEqual(await result.json(), {error:{code:'codex_incomplete'}})
  }
})

function transcript(events: object[], text = sourced): Run {
  return async (_, ctx) => {
    for (const event of [
      {type: 'thread.started'}, {type: 'turn.started'}, ...events,
      completed({type: 'agent_message', text}), {type: 'turn.completed'},
    ]) ctx.receive(JSON.stringify(event))
    return true
  }
}

test('Only explicit Codex web search uses live search, passing the query alone and counting completed searches once', async () => {
  let path = '', prompt = '', args: string[] = [], files: string[] = []
  const adapter = createCodexAdapter(async (argv, ctx) => {
    args = argv
    path = ctx.cwd
    prompt = ctx.input
    files = readdirSync(path)
    return transcript([started(search), completed(search), completed(search),
      completed({id: 'two', type: 'tool_call', tool: 'web_search'})])(argv, ctx)
  })
  const request = {...query, model: 'model-a', effort: 'high', history: 'private', tools: ['private']}
  assert.deepEqual(await adapter.webSearch(request), {text: sourced, searches: 2})
  assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)!), {query: query.query})
  assert.ok(!prompt.includes('private') && !args.join(' ').includes(query.query))
  assert.deepEqual(files, [])
  assert.equal(existsSync(path), false)
  assert.equal(args[args.indexOf('--web-search') + 1], 'live')
  assert.equal(args[args.indexOf('--model') + 1], 'model-a')
  assert.equal(args[args.indexOf('--effort') + 1], 'high')
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only')
  assert.equal(args[args.indexOf('standalone_web_search') - 1], '--enable')
  for (const name of ['shell_tool', 'plugins', 'hooks', 'multi_agent', 'code_mode', 'incremental_tools']) {
    assert.equal(args[args.indexOf(name) - 1], '--disable')
  }
  assert.ok(args.includes('--ephemeral') && args.includes('--ignore-user-config'))
  assert.equal(args.includes('--output-schema'), false)
  const normal = await adapter.complete(input({web: true, web_search: 'live'}))
  assert.equal(args[args.indexOf('--web-search') + 1], 'disabled')
  assert.equal(args.includes('standalone_web_search'), false)
  assert.equal(normal.status, 502)
})

test('Web search rejects guessed answers, opaque exec calls, incomplete events and unsourced answers', async () => {
  const call = (events: object[], text?: string) => createCodexAdapter(transcript(events, text)).webSearch(query)
  await assert.rejects(call([]), /未收到.*搜索/)
  await assert.rejects(call([started(search)]), /未收到.*搜索/)
  for (const invalid of [
    {id: 'one', type: 'tool_call', tool: 'exec'}, {id: 'one', type: 'command_execution'},
    {...search, status: 'failed'}, {...search, error: 'private'}, {...search, id: ''},
  ]) await assert.rejects(call([completed(invalid)]), /未能核实.*联网搜索/)
  for (const answer of ['没有来源', 'https://', 'file:///tmp/private', 'https://user:pw@docs.example.org']) {
    await assert.rejects(call([completed(search)], answer), /来源网址/)
  }
  await assert.rejects(createCodexAdapter(async () => {throw new Error('private')}).webSearch(query),
    error => error instanceof Error && !error.message.includes('private'))
})

test('Malformed or cancelled Codex web searches do not launch a process', async () => {
  let runs = 0
  const adapter = createCodexAdapter(async () => { runs++; return true })
  for (const invalid of [{query: ' '}, {model: '--flag'}, {effort: 'other'}]) {
    await assert.rejects(adapter.webSearch({...query, ...invalid}))
  }
  await assert.rejects(adapter.webSearch({...query, signal: AbortSignal.abort()}), {name: 'AbortError'})
  assert.equal(runs, 0)
})

test('macOS Codex 候选发现优先官方应用与原生二进制，解析 npm 包装器直指架构二进制且去重', () => {
  const home = '/Users/demo'
  const appBin = '/Applications/Codex.app/Contents/Resources/codex'
  const nvmLink = home + '/.nvm/versions/node/v24.19.0/bin/codex'
  const nvmWrapper = home + '/.nvm/versions/node/v24.19.0/lib/node_modules/@openai/codex/bin/codex.js'
  const nvmNative = home + '/.nvm/versions/node/v24.19.0/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex'
  const brewBin = '/opt/homebrew/bin/codex'
  const brewTarget = '/opt/homebrew/Cellar/codex/0.1.0/bin/codex'
  const files = new Set([appBin, nvmLink, nvmWrapper, nvmNative, brewBin, brewTarget])
  const links: Record<string, string> = { [nvmLink]: nvmWrapper, [brewBin]: brewTarget }
  const found = macCodexCandidates({
    home, arch: 'arm64', pathEnv: '/usr/bin:/bin',
    exists: p => files.has(p),
    isFile: p => files.has(p),
    readdir: p => p === home + '/.nvm/versions/node' ? ['v24.14.0', 'v24.19.0'] : [],
    realpath: p => links[p] ?? p,
  })
  assert.deepEqual(found, [appBin, brewTarget, nvmNative])
  assert.equal(found.includes(nvmWrapper), false)
})
