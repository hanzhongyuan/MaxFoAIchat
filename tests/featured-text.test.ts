import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolManager, toolRef, type ToolArgs, type ToolExecutionContext } from '../src/harness/tools/index.ts'
import { textTools } from '../src/host/featured/text.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const tools = textTools()
const ctx: ToolExecutionContext = {
  taskId: 'text', actorId: 'reader', runId: 'run', main: false, operationId: 'op', effectId: 'eff',
  attempt: 1, requestId: 'req', signal: new AbortController().signal, deadline: Date.now() + 30_000,
}
const call = (name: string, args: ToolArgs) => tools.find(t => t.name === name)!.execute(args, ctx)
async function output(name: string, args: ToolArgs) {
  const res = await call(name, args)
  assert.ok(res.output && typeof res.output === 'object', res.code)
  assert.ok(Buffer.byteLength(JSON.stringify(res.output)) <= 64 * 1024)
  return res.output as Record<string, unknown>
}
async function refused(name: string, args: ToolArgs, code: string) {
  assert.deepEqual(await call(name, args), {outcome: 'not_started', code})
}

test('featured text tools have stable distinct read bindings and live, discoverable schemas', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const manager = new ToolManager(db, {authorize: () => true, exactNameLookup: true})
  const refs = tools.map(tool => manager.register(tool))
  assert.deepEqual(refs, textTools().map(toolRef))
  assert.equal(new Set(tools.map(tool => tool.bindingRef)).size, 4)
  assert.ok(tools.every(tool => tool.effect === 'read' && tool.service === 'maxfo.featured'))
  const [finder] = manager.definitions(ctx)
  let number = 0
  const run = (ref: string, args: ToolArgs) => manager.execute(ctx, {id: String(++number), ref, args})
  for (const [query, name] of [['按行读取', 'read_lines'], ['grep', 'search_text'],
    ['文本对比', 'diff_text'], ['replace preview', 'replace_preview']]) {
    const found = await run(finder.ref, {query})
    assert.equal(found.status, 'succeeded')
    const ref = tools.find(t => t.name === name)!
    assert.equal((found.output as {name: string}[])[0].name, name)
    assert.equal((await run(finder.ref, {name, service: ref.service})).status, 'succeeded')
  }
  const target = (name: string) => toolRef(tools.find(t => t.name === name)!)
  const replace = target('replace_preview')
  assert.deepEqual((await run(replace, {text: '甲', match: '甲', replacement: '乙'})).output,
    {changed: true, preview: '乙'})
  assert.equal((await run(replace, {text: '甲', replacement: '乙'})).reason, 'INVALID_ARGUMENTS')
  assert.equal((await run(replace, {text: '甲', replacement: '乙', match: '甲', endLine: 1})).reason, 'INVALID_ARGUMENTS')
  assert.equal((await run(target('read_lines'), {text: '', path: 'report.txt'})).reason, 'INVALID_ARGUMENTS')
  assert.equal((await run(target('diff_text'), {text: 'a'.repeat(200_001), newText: ''})).reason, 'INVALID_ARGUMENTS')
  assert.equal((await run(target('search_text'), {text: 'a', query: 'a\n'})).reason, 'INVALID_ARGUMENTS')
})

test('read_lines numbers mixed separators, preserves whitespace and resumes from the first omitted line', async () => {
  const text = '甲\r\n  乙 \r\n\n丙\r'
  assert.deepEqual(await output('read_lines', {text, startLine: 2, endLine: 4}), {
    totalLines: 5, lines: [{line: 2, text: '  乙 '}, {line: 3, text: ''}, {line: 4, text: '丙'}],
  })
  assert.deepEqual(await output('read_lines', {text: ''}), {totalLines: 0, lines: []})
  const page = await output('read_lines', {text: 'a\n'.repeat(200)})
  assert.equal(page.nextLine, 201)
  assert.equal((page.lines as unknown[]).length, 200)
  const sized = '中'.repeat(12_000)
  assert.equal((await output('read_lines', {text: sized + '\n' + sized})).nextLine, 2)
  await refused('read_lines', {text, startLine: 4, endLine: 3}, 'INVALID_LINE_RANGE')
  await refused('read_lines', {text, startLine: 0}, 'INVALID_LINE_RANGE')
  await refused('read_lines', {text: '中'.repeat(30_000)}, 'TEXT_OUTPUT_LIMIT')
})

test('search_text finds literals without regex, with Unicode columns, numbered context and pagination', async () => {
  const args = {text: '前言\r\n😀.*[x]与.*[x]\n后记\n.*[X]\n.*[x]', query: '.*[x]'}
  assert.deepEqual(await output('search_text', {...args, limit: 1}), {
    totalLines: 5, nextLine: 5, matches: [{line: 2, column: 2, text: '😀.*[x]与.*[x]',
      before: [{line: 1, text: '前言'}], after: [{line: 3, text: '后记'}]}],
  })
  assert.deepEqual(await output('search_text', {...args, startLine: 5, context: 0}), {
    totalLines: 5, matches: [{line: 5, column: 1, text: '.*[x]', before: [], after: []}],
  })
  assert.deepEqual((await output('search_text', {...args, query: '^.*$'})).matches, [])
  await refused('search_text', {...args, query: ''}, 'INVALID_SEARCH_TEXT')
  await refused('search_text', {...args, context: 4}, 'INVALID_SEARCH_LIMIT')
})

test('diff_text reports minimal line edits with old and new coordinates, including repeated and empty lines', async () => {
  const diff = (text: string, newText: string) => output('diff_text', {text, newText})
  assert.deepEqual(await diff('甲\n乙\n甲\n尾', '甲\n甲\n丙\n尾\n'), {
    added: 2, removed: 1, lineEndingsOnly: false, changes: [
      {kind: 'remove', oldLine: 2, text: '乙'}, {kind: 'add', newLine: 3, text: '丙'},
      {kind: 'add', newLine: 5, text: ''},
    ],
  })
  assert.deepEqual((await diff('', '首行')).changes, [{kind: 'add', newLine: 1, text: '首行'}])
  assert.deepEqual((await diff('首行', '')).changes, [{kind: 'remove', oldLine: 1, text: '首行'}])
  assert.deepEqual(await diff('a\r\nb', 'a\nb'), {changes: [], added: 0, removed: 0, lineEndingsOnly: true})
  assert.deepEqual(await diff('', ''), {changes: [], added: 0, removed: 0, lineEndingsOnly: false})
})

test('diff_text bounds quadratic work and output after trimming common ends', async () => {
  const prefix = 'same\n'.repeat(10_000), suffix = '\nend'.repeat(10_000)
  const small = await output('diff_text', {text: prefix + 'A' + suffix, newText: prefix + 'B' + suffix})
  assert.deepEqual(small.changes, [
    {kind: 'remove', oldLine: 10_001, text: 'A'}, {kind: 'add', newLine: 10_001, text: 'B'},
  ])
  await refused('diff_text', {text: 'x\n'.repeat(1001), newText: 'y\n'.repeat(1001)}, 'DIFF_TOO_COMPLEX')
  await refused('diff_text', {text: '', newText: 'y\n'.repeat(500)}, 'TEXT_OUTPUT_LIMIT')
})

test('replace_preview keeps literal replacement syntax, untouched mixed line endings and exact range boundaries', async () => {
  const text = '名字\r\n名字\r标记\n尾'
  const preview = (args: ToolArgs) => output('replace_preview', {text, replacement: '$&$1', ...args})
  assert.deepEqual(await preview({startLine: 2, match: '名字'}), {changed: true, preview: '名字\r\n$&$1\r标记\n尾'})
  assert.deepEqual(await preview({startLine: 2, endLine: 3}), {changed: true, preview: '名字\r\n$&$1\n尾'})
  assert.deepEqual(await preview({match: '名字\r标记', replacement: ''}), {changed: true, preview: '名字\r\n\n尾'})
  assert.deepEqual(await preview({match: '尾', replacement: '尾'}), {changed: false, preview: text})
  await refused('replace_preview', {text, match: '名字', replacement: ''}, 'AMBIGUOUS_MATCH')
  await refused('replace_preview', {text: 'aaa', match: 'aa', replacement: ''}, 'AMBIGUOUS_MATCH')
  await refused('replace_preview', {text, startLine: 3, match: '名字', replacement: ''}, 'MATCH_NOT_FOUND')
  await refused('replace_preview', {text, startLine: 5, replacement: ''}, 'INVALID_LINE_RANGE')
  await refused('replace_preview', {text, replacement: ''}, 'MISSING_TARGET')
  await refused('replace_preview', {text, match: '', replacement: 'x'}, 'INVALID_REPLACEMENT')
  await refused('replace_preview', {text, match: '尾', replacement: 'x'.repeat(70_000)}, 'TEXT_OUTPUT_LIMIT')
})
