import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { cache, license, project, revision, verify } from './source.ts'

const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--from' || !args[1])) {
  throw new Error('用法 node scripts/evals/retail/download.ts [--from <目录>]')
}

async function download(path: string, size: number) {
  const url = `https://raw.githubusercontent.com/sierra-research/tau2-bench/${revision}/${path}`
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(45_000) })
  if (!response.ok || !response.body) throw new Error(`Retail ${path} HTTP ${response.status}`)
  const bytes = Buffer.alloc(size)
  let offset = 0
  for await (const chunk of response.body) {
    if (offset + chunk.length > size) throw new Error(`Retail ${path} 超出预期大小`)
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  if (offset !== size) throw new Error(`Retail ${path} 文件不完整`)
  return bytes
}

// A local copy of the same three public files can be used on an offline host.
async function read(path: string, size: number) {
  if (!args.length) return download(path, size)
  const raw = await readFile(join(args[1], basename(path)), 'utf8')
  const normalized = raw.replaceAll('\r\n', '\n').trimEnd() + (path === 'LICENSE' ? '\n' : '')
  return Buffer.from(normalized)
}

async function json(path: string, size: number, sha256: string) {
  const data = await read(path, size)
  if (createHash('sha256').update(data).digest('hex') !== sha256) throw new Error(`Retail ${path} 校验失败`)
  return JSON.parse(data.toString('utf8'))
}

const root = 'data/tau2/domains/retail/'
const tasks = await json(root + 'tasks.json', 328_166, '76e1fa649a359bef2d2fd30eae834b99d261d84e2e5d364856f6632fdf778dfd')
const db = await json(root + 'db.json', 2_811_616, '413a65160adbdb5fde0ffc0015c49b6d70250b10c18128de169b597af7766765')
const notice = await read('LICENSE', 1_072)
const data = Buffer.from(JSON.stringify(project(tasks, db)) + '\n')
verify(data, notice)
await mkdir(new URL('.', cache), { recursive: true })
await writeFile(license, notice)
await writeFile(cache, data)
console.log(`τ²-bench retail @ ${revision} · ${data.length} bytes · 任务快照和许可 SHA-256 已校验`)
