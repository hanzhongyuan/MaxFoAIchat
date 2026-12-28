import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { PublicSkills } from '../src/host/featured/public-skills.ts'

const limited = () => new Response(null, { status: 429 })
const name = 'doc-coauthoring', sha = 'f'.repeat(40)
const api = 'https://api.github.com/repos/anthropics/skills/'
const entry = { name, sha, type: 'dir', url: 'https://other.invalid', body: 'private text' }
const listings: typeof fetch = async url => String(url) === api + 'contents/skills' ? Response.json([entry]) : limited()

async function fixture(t: TestContext) {
  await mkdir('.cache', { recursive: true })
  const cacheDirectory = await mkdtemp(join('.cache', 'public-directory-'))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  const online = new PublicSkills({ cacheDirectory, now: () => 100, fetch: listings })
  await online.search('private keyword')
  return { cacheDirectory, now: () => 86_400_000, fetch: async () => limited() }
}

test('a new desktop session reuses only the public directory, never queries, instructions, or remote URLs', async t => {
  const options = await fixture(t)
  assert.deepEqual(await readdir(options.cacheDirectory), ['anthropic.json'])
  const disk = join(options.cacheDirectory, 'anthropic.json')
  assert.deepEqual(JSON.parse(await readFile(disk, 'utf8')), {
    format: 1, at: 100, source: 'anthropic', entries: [{ name, sha }],
  })
  let online = false, calls = 0
  const skills = new PublicSkills({ ...options, fetch: async url => {
    calls++
    assert.ok(String(url).startsWith('https://api.github.com/repos/'))
    assert.ok(!String(url).includes('private'))
    if (online) return Response.json([])
    if (String(url).includes('openai/')) throw new Error('offline')
    return limited()
  } })
  const restored = await skills.search('写作')
  assert.equal(restored.cached, true)
  assert.deepEqual(restored.sources, ['Anthropic 官方（上次目录）'])
  assert.deepEqual(restored.unavailable, ['OpenAI 精选', 'Anthropic 官方', 'GitHub Copilot 社区'])
  assert.equal(restored.items[0].version, sha)
  assert.equal(restored.items[0].url, 'https://github.com/anthropics/skills/tree/main/skills/' + name)
  await skills.search('private keyword')
  assert.equal(calls, 3)
  await assert.rejects(skills.read('anthropic/' + name, sha), /限制了访问/)
  online = true
  const current = await skills.search('', true)
  assert.deepEqual(current.items, [])
  assert.equal(current.cached, false)
  await assert.rejects(skills.read('anthropic/' + name, sha), /重新选择/)
  assert.deepEqual((await new PublicSkills(options).search('')).items, [])
})

test('a restored listing still requires a matching tree and verified SKILL.md from the official source', async t => {
  const options = await fixture(t)
  const bytes = Buffer.from('本次说明。')
  const blob = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
  const file = { type: 'blob', mode: '100644', size: bytes.length, sha: blob, path: 'SKILL.md' }
  let valid = true
  const skills = new PublicSkills({ ...options, fetch: async url => {
    if (url === api + 'git/trees/' + sha) return Response.json({ sha, truncated: false, tree: [file] })
    if (url === api + 'git/blobs/' + blob) return Response.json({ sha: blob, size: bytes.length,
      encoding: 'base64', content: (valid ? bytes : Buffer.alloc(bytes.length)).toString('base64') })
    throw new Error('directory unavailable')
  } })
  const item = (await skills.search(name)).items[0]
  assert.equal((await skills.read(item.id, item.version)).body, bytes.toString())
  valid = false
  await assert.rejects(skills.read(item.id, item.version), /无法核对/)
})

test('已关闭的来源不访问网络或恢复磁盘目录，重新开启后才允许回退到旧目录', async t => {
  const options = await fixture(t)
  const customization = {skillSourceOpenai:false,skillSourceAnthropic:false,skillSourceCopilot:false}
  const calls:string[] = []
  const skills = new PublicSkills({...options,settings:()=>({customization}),fetch:async url=>{
    calls.push(String(url))
    return limited()
  }})
  assert.deepEqual((await skills.search('',true)).items,[])
  assert.deepEqual(calls,[])
  customization.skillSourceAnthropic=true
  const restored=await skills.search('')
  assert.equal(restored.items[0].id,'anthropic/'+name)
  assert.deepEqual(restored.sources,['Anthropic 官方（上次目录）'])
  customization.skillSourceAnthropic=false
  assert.deepEqual((await skills.search('')).items,[])
  await assert.rejects(skills.read(restored.items[0].id,sha),/停用/)
  assert.deepEqual(calls,[api+'contents/skills'])
})

test('unreadable or invalid cache, missing directory, and malformed online data never invent results', async t => {
  const options = await fixture(t)
  const disk = join(options.cacheDirectory, 'anthropic.json')
  for (const reply of [() => Response.json({}), () => new Response(null, { status: 404 }),
    () => Response.redirect('https://other.invalid/')]) {
    const empty = new PublicSkills({ ...options, fetch: async () => reply() })
    assert.deepEqual((await empty.search('')).items, [])
  }
  const corrupt = JSON.stringify({ format: 1, at: 100, source: 'anthropic', entries: [{ name: '../bad', sha }] })
  for (const text of [corrupt, '{', 'x'.repeat(300_000)]) {
    await writeFile(disk, text)
    const page = await new PublicSkills(options).search('')
    assert.equal(page.cached, false)
    assert.deepEqual(page.items, [])
  }
  const readOnly = new PublicSkills({ cacheDirectory: disk, fetch: listings })
  assert.equal((await readOnly.search(name)).items[0].name, name)
  assert.deepEqual((await new PublicSkills({ fetch: options.fetch }).search('')).items, [])
})
