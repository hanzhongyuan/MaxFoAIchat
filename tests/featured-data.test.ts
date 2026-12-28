import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ToolManager, type ToolArgs } from '../src/harness/tools/index.ts'
import { dataTools } from '../src/host/featured/data.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const context = { taskId: 'sample', actorId: 'analyst', runId: 'first', main: true }
const direct = { ...context, operationId: 'read', effectId: 'read', requestId: 'read',
  attempt: 1, signal: new AbortController().signal, deadline: Date.now() + 60_000 }
const run = (name: string, args: ToolArgs) => dataTools().find(t => t.name === name)!.execute(args, direct)
const expectError = async (name: string, args: ToolArgs, code: string) =>
  assert.deepEqual(await run(name, args), { outcome: 'not_started', code })

test('All three local data tools are discoverable, schema checked and usable through ToolManager', async t => {
  const db = new SqliteStore(':memory:')
  t.after(() => db.close())
  const manager = new ToolManager(db, { authorize: () => true })
  const refs = new Map(dataTools().map(tool => {
    assert.equal(tool.effect, 'read')
    assert.equal(tool.service, 'maxfo.featured')
    assert.equal(tool.bindingRef, 'maxfo.featured.' + tool.name)
    return [tool.name, manager.register(tool)]
  }))
  const [finder] = manager.definitions(context)
  const samples = [
    { name: 'csv_summary', query: 'CSV 数值汇总', args: { text: '品名,数量\n甲,2\n乙,3' } },
    { name: 'json_query', query: 'JSON Pointer', args: { text: '{"items":[{"name":"甲"}]}', pointer: '/items/0/name' } },
    { name: 'table_to_markdown', query: 'Markdown table', args: { text: '甲\t2\n乙\t3', header: false, format: 'tsv' } },
  ]
  for (const { name, query, args } of samples) {
    const ref = refs.get(name)!
    const found = await manager.execute(context, { id: 'find-' + name, ref: finder.ref, args: { query } })
    assert.ok(Array.isArray(found.output))
    assert.equal(found.output[0].ref, ref)
    manager.load(context, ref)
    const result = await manager.execute(context, { id: name, ref, args })
    assert.equal(result.status, 'succeeded')
    assert.deepEqual(result.output, (await run(name, args)).output)
    const bad = await manager.execute(context, { id: 'bad-' + name, ref, args: { ...args, filename: 'ignored' } })
    assert.equal(bad.reason, 'INVALID_ARGUMENTS')
  }
})

test('CSV ignores header, blank and malformed rows and reports physical lines after quoted newlines', async () => {
  const text = '\uFEFF名称,金额,单价\r\n"甲, ""A""\r\n店",.1,1e1\r\n\r\n乙,0.2,\r\n丙,缺,0\r\n坏行,100\r\n丁,"5"x,80'
  const { output } = await run('csv_summary', { text })
  assert.deepEqual(output, {
    format: 'csv', rows: 3, skippedRows: 2,
    columns: [
      { index: 1, name: '名称', numeric: 0, nonNumeric: 3, missing: 0, sum: null, average: null, min: null, max: null },
      { index: 2, name: '金额', numeric: 2, nonNumeric: 1, missing: 0, sum: 0.3, average: 0.15, min: 0.1, max: 0.2 },
      { index: 3, name: '单价', numeric: 2, nonNumeric: 0, missing: 1, sum: 10, average: 5, min: 0, max: 10 },
    ],
    warnings: [
      { line: 5, column: 3, message: '缺失值' },
      { line: 6, column: 2, message: '非数值，未计入该列汇总' },
      { line: 7, message: '应有 3 列，实际有 2 列，已跳过整行' },
      { line: 8, message: '闭合引号后有多余字符，已跳过整行' },
    ],
    warningCount: 4,
  })
})

test('CSV counts all issues even when warning examples are capped and skips unsupported magnitudes', async () => {
  const text = '1\n' + '未知\n'.repeat(25) + '1e500\n1e-500\n99999999999999999999\n-0.5\n"未闭合'
  const { output } = await run('csv_summary', { text, header: false })
  assert.ok(output && typeof output === 'object' && 'warnings' in output && Array.isArray(output.warnings))
  assert.equal(output.warnings.length, 20)
  assert.deepEqual({ ...output, warnings: [] }, {
    format: 'csv', rows: 30, skippedRows: 1, warnings: [], warningCount: 29,
    columns: [{ index: 1, name: '列 1', numeric: 2, nonNumeric: 28, missing: 0, sum: 0.5, average: 0.25, min: -0.5, max: 1 }],
  })
  await expectError('csv_summary', { text: 'n\n9007199254740991\n1' }, 'CSV_SUM_OUT_OF_RANGE')
})

test('Markdown supports TSV, auto headings, embedded delimiters and escaped cell content', async () => {
  assert.deepEqual(await run('table_to_markdown', { text: '甲\t"乙|丙"\n"丁\n戊"\t"""<b>"" & \\\\*" ', header: false }),
    { output: { format: 'tsv', rows: 2, columns: 2,
      markdown: '| 列 1 | 列 2 |\n| --- | --- |\n| 甲 | 乙\\|丙 |\n| 丁<br>戊 | "&lt;b&gt;" &amp; ' + '\\'.repeat(5) + '* |' } })
  assert.deepEqual(await run('table_to_markdown', { text: '"含\t符号",B\n"a,b",2' }),
    { output: { format: 'csv', rows: 1, columns: 2, markdown: '| 含\t符号 | B |\n| --- | --- |\n| a,b | 2 |' } })
  await expectError('table_to_markdown', { text: 'A,B\n"a\nb",2\nc' }, 'TABLE_INVALID_ROW_LINE_4')
  await expectError('table_to_markdown', { text: 'A,B\n"bad' }, 'TABLE_INVALID_ROW_LINE_2')
})

test('Table limits apply to nonempty records, columns, input characters and encoded output bytes', async () => {
  await expectError('csv_summary', { text: ' \r\n' }, 'TABLE_EMPTY')
  await expectError('csv_summary', { text: '1\n'.repeat(10002) }, 'TABLE_TOO_MANY_ROWS')
  await expectError('csv_summary', { text: ','.repeat(64) + 'n' }, 'TABLE_TOO_MANY_COLUMNS')
  await expectError('table_to_markdown', { text: '1\n'.repeat(202) }, 'TABLE_TOO_MANY_ROWS')
  await expectError('table_to_markdown', { text: '\t'.repeat(32) + 'n' }, 'TABLE_TOO_MANY_COLUMNS')
  await expectError('table_to_markdown', { text: '中'.repeat(22000) }, 'OUTPUT_TOO_LARGE')
  for (const { name } of dataTools()) await expectError(name, { text: 'x'.repeat(200001) }, 'INVALID_SIZE')
})

test('JSON Pointer resolves only own keys, including empty, escaped and numeric object keys', async () => {
  const text = '{"":{"a/b":{"~key":[false,null,0]}},"~1":"~","01":1,"__proto__":"own","s":"[{\\"a\\":}]"}'
  for (const [pointer, value] of [['//a~1b/~0key/0', false], ['//a~1b/~0key/1', null], ['//a~1b/~0key/2', 0],
    ['/~01', '~'], ['/01', 1], ['/__proto__', 'own'], ['/s', '[{"a":}]']]) {
    assert.deepEqual(await run('json_query', { text, pointer }), { output: { pointer, value } })
  }
  assert.deepEqual(await run('json_query', { text: 'null' }), { output: { pointer: '', value: null } })
  await expectError('json_query', { text, pointer: '/constructor' }, 'JSON_POINTER_NOT_FOUND')
  await expectError('json_query', { text, pointer: '//a~1b/~0key/3' }, 'JSON_POINTER_NOT_FOUND')
  for (const pointer of ['/01', '/-', '/length']) await expectError('json_query', { text: '[1]', pointer }, 'INVALID_ARRAY_INDEX')
  for (const pointer of ['$.items[0]', '/~2', '/~', '/'.repeat(2049)]) {
    await expectError('json_query', { text, pointer }, 'INVALID_JSON_POINTER')
  }
})

test('JSON rejects ambiguous, invalid, overly deep and unrepresentable results without leaking partial output', async () => {
  await expectError('json_query', { text: '{"a":1,"\\u0061":2}', pointer: '/a' }, 'JSON_DUPLICATE_KEY')
  await expectError('json_query', { text: '{"a":1,}' }, 'INVALID_JSON')
  await expectError('json_query', { text: '['.repeat(49) + ']'.repeat(49) }, 'JSON_TOO_DEEP')
  for (const text of ['1e500', '9007199254740993']) await expectError('json_query', { text }, 'NUMBER_OUT_OF_RANGE')
  const text = JSON.stringify({ large: '中'.repeat(5500), small: 42 })
  await expectError('json_query', { text }, 'OUTPUT_TOO_LARGE')
  assert.deepEqual(await run('json_query', { text, pointer: '/small' }), { output: { pointer: '/small', value: 42 } })
})
