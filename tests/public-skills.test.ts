import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { PublicSkills } from '../src/host/featured/public-skills.ts'

const api = 'https://api.github.com/repos/'
const openai = api + 'openai/skills/contents/skills/.curated'
const anthropic = api + 'anthropics/skills/'
const docs = anthropic + 'contents/skills'
const copilot = api + 'github/awesome-copilot/contents/skills'
const version = 'a'.repeat(40), id = 'anthropic/docx'
const treeURL = anthropic + 'git/trees/' + version
const dir = (name: string, sha = version) => ({ name, sha, type: 'dir', git_url: 'https://other.invalid' })

type Reply = (signal?: AbortSignal | null) => Response | Promise<Response>
function fixture() {
  let now = 0
  const calls: { url: string, init?: RequestInit }[] = []
  const routes = new Map<string, Reply>()
  const set = (url: string, value: unknown) => routes.set(url, () => Response.json(value))
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, init })
    const route = routes.get(url)
    if (!route) throw new Error('offline')
    return route(init?.signal)
  }
  set(openai, [dir('notion-meeting-intelligence'), dir('spreadsheet'), dir('gh-address-comments')])
  set(docs, ['docx', 'xlsx', 'pdf', 'pptx', 'doc-coauthoring', 'canvas-design', 'internal-comms', 'webapp-testing']
    .map(name => dir(name)))
  set(copilot, [dir('code-review'), ...Array.from({ length: 40 }, (_, i) => dir('other-' + i))])
  function document(content: string | Buffer, extras: string[] = []) {
    const bytes = Buffer.from(content)
    const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
    const blobURL = anthropic + 'git/blobs/' + sha
    const file = { type: 'blob', path: 'SKILL.md', mode: '100644', size: bytes.length, sha, url: 'https://other.invalid' }
    const tree = { sha: version, truncated: false, tree: [file, ...extras.map(path => ({ path, type: 'tree' }))] }
    const blob = { sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64').replace(/.{60}/g, '$&\n') }
    set(treeURL, tree)
    set(blobURL, blob)
    return { blobURL, file, tree, blob }
  }
  const skills = new PublicSkills({ fetch, now: () => now })
  return { skills, calls, set, routes, document, advance: (ms: number) => { now += ms } }
}

test('public skills use only fixed anonymous endpoints, rank bilingual queries locally and cap the result list', async () => {
  const { skills, calls } = fixture()
  const page = await skills.search('')
  assert.deepEqual(page.sources, ['OpenAI 精选', 'Anthropic 官方', 'GitHub Copilot 社区'])
  assert.deepEqual(page.unavailable, [])
  assert.equal(page.cached, false)
  assert.equal(page.more, true)
  assert.equal(page.items.length, 36)
  assert.deepEqual(page.items.slice(0, 4).map(item => item.name), ['docx', 'xlsx', 'pptx', 'pdf'])
  for (const [query, name] of [
    ['帮我整理文档', 'docx'], ['Excel', 'xlsx'], ['做个表格', 'xlsx'], ['ＰＤＦ', 'pdf'],
    ['月报汇报', 'pptx'], ['演示', 'pptx'], ['写作', 'doc-coauthoring'], ['会议纪要', 'notion-meeting-intelligence'],
    ['设计海报', 'canvas-design'], ['代码审查', 'code-review'], ['测试', 'webapp-testing'], ['CODE REVIEW', 'code-review'],
  ]) {
    const hits = await skills.search(query)
    assert.equal(hits.cached, true)
    assert.equal(hits.more, false)
    assert.ok(hits.items.some(item => item.name === name), query)
  }
  assert.deepEqual((await skills.search('未匹配的私人关键词', true)).items, [])
  assert.deepEqual(calls.map(c => c.url), [openai, docs, copilot, openai, docs, copilot])
  for (const { init } of calls) {
    assert.equal(init?.method, 'GET')
    assert.equal(init?.body, undefined)
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.referrerPolicy, 'no-referrer')
    assert.equal(init?.redirect, 'error')
    assert.deepEqual([...new Headers(init?.headers).keys()], ['accept', 'user-agent'])
  }
})

test('exact multi-word names stay precise and short words only match complete tokens', async () => {
  const { skills, set, calls } = fixture()
  set(copilot, ['ad-campaign-analyzer', 'acreadiness-assess', 'doctor', 'readme', 'code-review', 'campaign-plan',
    'doc-review', 'doc-coauthoring-template', 'openai-docs', 'other-ad-tool'].map(name => dir(name)))
  const names = async (query: string) => (await skills.search(query)).items.map(item => item.name)
  assert.deepEqual(await names('doc-coauthoring'), ['doc-coauthoring'])
  assert.deepEqual(await names('AD campaign analyzer'), ['ad-campaign-analyzer'])
  assert.deepEqual(await names('ad campaign'), ['ad-campaign-analyzer'])
  assert.deepEqual(await names('ad'), ['ad-campaign-analyzer', 'other-ad-tool'])
  assert.ok(!(await names('doc')).includes('doctor'))
  assert.deepEqual(await names('meeting intelligence'), ['notion-meeting-intelligence'])
  assert.deepEqual(await names('a'), [])
  assert.deepEqual(await names('!'), [])
  assert.deepEqual(await names('月'), [])
  assert.equal((await names('会议纪要'))[0], 'notion-meeting-intelligence')
  assert.equal((await names('月报汇报'))[0], 'pptx')
  assert.equal((await names('代码审查'))[0], 'code-review')
  assert.equal(calls.length, 3)
})

test('the host reads one pinned SKILL.md, preserves the full body and only describes other dependencies', async () => {
  const { skills, document, calls } = fixture()
  const body = '# 文档\r\nSee [extra](https://other.invalid/) and scripts/make.py. Login with OAuth.\r\n' +
    '需要核对的材料。'.repeat(1200) + '\r\n最后一句。\r\n'
  const { blobURL } = document('---\r\nname: unrelated\r\ndescription: >-\r\n  整理\r\n  资料\r\nlicense: "MIT"\r\n' +
    'allowed-tools: Read\r\n---\r\n' + body, ['scripts', 'references', 'LICENSE.txt'])
  const page = await skills.search('docx')
  const item = page.items[0]
  assert.equal(item.id, id)
  assert.equal(item.version, version)
  assert.equal(item.url, 'https://github.com/anthropics/skills/tree/main/skills/docx')
  item.version = '0'.repeat(40)
  item.url = 'https://other.invalid'
  const detail = await skills.read(id, version)
  assert.equal(detail.name, 'docx')
  assert.equal(detail.description, '整理 资料')
  assert.equal(detail.license, 'MIT')
  assert.equal(detail.body, body)
  assert.equal(detail.version, version)
  assert.equal(detail.dependencies.length, 4)
  assert.match(detail.dependencies.join(' '), /脚本.*模板.*工具.*授权/)
  assert.deepEqual(calls.map(c => c.url), [openai, docs, copilot, treeURL, blobURL])
  document('普通文字说明，没有额外要求。')
  const plain = await skills.read(id, version)
  assert.equal(plain.license, undefined)
  assert.deepEqual(plain.dependencies, [])
  const raw = '---\n第一部分\n---\n请阅读[附录](./extra.md)。'
  document(raw, ['generate.py'])
  const extra = await skills.read(id, version)
  assert.equal(extra.body, raw)
  assert.match(extra.dependencies.join(' '), /脚本.*其他文件/)
})

test('only current indexed directory IDs and SHAs are readable, including across an in-flight refresh', async () => {
  const { skills, set, calls, routes, document } = fixture()
  await assert.rejects(skills.read(id, version), /重新选择/)
  assert.equal(calls.length, 0)
  set(docs, [dir('docx'), dir('bad', '../elsewhere'), dir('../path'), dir('a?b'), dir('x\\y'),
    { ...dir('wrong'), path: 'other/wrong' }, { ...dir('link'), type: 'symlink' }])
  const page = await skills.search('')
  assert.deepEqual(page.items.filter(item => item.source === 'Anthropic 官方').map(item => item.id), [id])
  for (const other of ['anthropic/../docx', 'anthropic/link', 'other/docx', 'https://other.invalid']) {
    await assert.rejects(skills.read(other, version), /重新选择/)
  }
  await assert.rejects(skills.read(id, '0'.repeat(40)), /重新选择/)
  assert.equal(calls.length, 3)
  const { tree } = document('旧版本')
  const waiting = Promise.withResolvers<Response>()
  routes.set(treeURL, () => waiting.promise)
  const ongoing = skills.read(id, version)
  set(docs, [dir('docx', 'b'.repeat(40))])
  const updated = await skills.search('docx', true)
  assert.equal(updated.items[0].version, 'b'.repeat(40))
  waiting.resolve(Response.json(tree))
  await assert.rejects(ongoing, /重新选择/)
  await assert.rejects(skills.read(id, version), /重新选择/)
  assert.equal(calls.length, 7)
})

test('failed catalogues retain a time-limited fallback, retry independently and disclose total outages', async () => {
  const { skills, advance, routes, calls, set } = fixture()
  routes.delete(copilot)
  const first = await skills.search('')
  assert.deepEqual(first.sources, ['OpenAI 精选', 'Anthropic 官方'])
  assert.deepEqual(first.unavailable, ['GitHub Copilot 社区'])
  set(copilot, [dir('reconnected')])
  advance(31_000)
  assert.equal((await skills.search('reconnected')).items[0].name, 'reconnected')
  assert.equal(calls.length, 4)
  routes.clear()
  advance(9 * 60_000)
  const fallback = await skills.search('docx')
  assert.equal(fallback.cached, true)
  assert.equal(fallback.items[0].id, id)
  assert.deepEqual(fallback.unavailable, fallback.sources)
  assert.equal(fallback.sources.length, 3)
  advance(60 * 60_000)
  const expired = await skills.search('')
  assert.equal(expired.cached, false)
  assert.equal(expired.unavailable.length, 3)
  assert.deepEqual(expired.sources, [])
  assert.deepEqual(expired.items, [])
  await assert.rejects(skills.read(id, version), /过期/)
  set(docs, [dir('online')])
  assert.equal((await skills.search('online', true)).items[0].name, 'online')
})

test('oversized responses are stopped during streaming and invalid trees never trigger blob downloads', async () => {
  const { skills, routes, set, document, calls } = fixture()
  let cancelled = false
  routes.set(openai, () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(300_000)) },
    cancel() { cancelled = true },
  })))
  routes.set(copilot, () => Response.redirect('https://other.invalid'))
  assert.deepEqual((await skills.search('')).unavailable, ['OpenAI 精选', 'GitHub Copilot 社区'])
  assert.equal(cancelled, true)
  const { tree, file } = document('plain')
  for (const invalid of [{ ...tree, truncated: true }, { ...tree, sha: 'f'.repeat(40) },
    { ...tree, tree: [] }, { ...tree, tree: [file, file] }, { ...tree, tree: [{ ...file, mode: '120000' }] },
    { ...tree, tree: [{ ...file, type: 'commit' }] }, { ...tree, tree: [{ ...file, sha: '../path' }] }]) {
    set(treeURL, invalid)
    await assert.rejects(skills.read(id, version), /无法核对/)
  }
  set(treeURL, { ...tree, tree: [{ ...file, size: 128 * 1024 + 1 }] })
  await assert.rejects(skills.read(id, version), /128 KiB/)
  assert.ok(calls.slice(3).every(call => call.url === treeURL))
})

test('skill reads reject malformed data, mismatched Git content and binary text, with safe network errors', async () => {
  const { skills, routes, set, document } = fixture()
  await skills.search('docx')
  const { blob, blobURL } = document('hello')
  for (const error of [{ sha: '1'.repeat(40) }, { encoding: 'raw' }, { size: 15 }, { content: 'abc@' },
    { content: Buffer.from('world').toString('base64') }, { content: blob.content + '!' }]) {
    set(blobURL, { ...blob, ...error })
    await assert.rejects(skills.read(id, version), /无法核对/)
  }
  for (const bytes of [Buffer.from([0xff]), Buffer.from('x\0y'), Buffer.from('   ')]) {
    document(bytes)
    await assert.rejects(skills.read(id, version), /无法核对/)
  }
  routes.set(treeURL, () => { throw new Error('private transport diagnostics') })
  await assert.rejects(skills.read(id, version), { message: '暂时无法读取公开技能，请检查网络后重试' })
  routes.set(treeURL, () => new Response('', { status: 429 }))
  await assert.rejects(skills.read(id, version), /限制了访问/)
  routes.set(treeURL, () => new Response('', { status: 404 }))
  await assert.rejects(skills.read(id, version), /重新选择/)
})

test('concurrent lookups share requests, one cancellation leaves the other reader and its cache intact', async () => {
  const { skills, routes, calls } = fixture()
  const controller = new AbortController()
  const waiting = Promise.withResolvers<Response>()
  routes.set(docs, () => waiting.promise)
  const first = skills.search('文档', false, controller.signal)
  const other = skills.search('docx')
  controller.abort()
  await assert.rejects(first, /已停止/)
  waiting.resolve(Response.json([dir('docx')]))
  assert.equal((await other).items[0].id, id)
  assert.equal((await skills.search('docx')).cached, true)
  await assert.rejects(skills.read(id, version, controller.signal), /已停止/)
  await assert.rejects(skills.search('', true, controller.signal), /已停止/)
  assert.equal(calls.length, 3)
})

test('aborting the last reader cancels transport and allows an immediate clean retry', async () => {
  const { skills, calls, set, routes } = fixture()
  const offline = Promise.withResolvers<Response>()
  const controller = new AbortController()
  routes.set(docs, () => offline.promise)
  const loading = skills.search('docx', false, controller.signal)
  controller.abort()
  await assert.rejects(loading, /已停止/)
  assert.equal(calls[1].init?.signal?.aborted, true)
  set(docs, [dir('docx')])
  assert.equal((await skills.search('docx')).items[0].id, id)
  offline.resolve(Response.json([dir('outdated')]))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal((await skills.search('docx')).items[0].id, id)
  assert.equal(calls.length, 6)

  const reading = new AbortController()
  routes.set(treeURL, signal => new Promise((_, reject) =>
    signal?.addEventListener('abort', () => reject(new Error('transport stopped')), { once: true })))
  const pending = skills.read(id, version, reading.signal)
  reading.abort()
  await assert.rejects(pending, /已停止/)
  assert.equal(calls.length, 7)
})
