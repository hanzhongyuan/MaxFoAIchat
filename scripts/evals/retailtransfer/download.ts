import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { load as baseline } from '../retail/source.ts'
import { cache, project, revision, verify } from './source.ts'

const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--from' || !args[1])) {
  throw new Error('用法 node scripts/evals/retailtransfer/download.ts [--from <目录>]')
}
baseline()

// Same raw files and digests as retail/download.ts. No executable upstream files.
async function read(name: 'tasks.json' | 'db.json', size: number, digest: string) {
  let data: Buffer
  if (args.length) {
    data = Buffer.from((await readFile(join(args[1], name), 'utf8')).replaceAll('\r\n', '\n').trimEnd())
  } else {
    const url = 'https://raw.githubusercontent.com/sierra-research/tau2-bench/' + revision + '/data/tau2/domains/retail/' + name
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(45_000) })
    if (!response.ok || !response.body) throw new Error(name + ' HTTP ' + response.status)
    data = Buffer.alloc(size)
    let n = 0
    for await (const chunk of response.body) {
      if (n + chunk.length > size) throw new Error(name + ' 超出预期长度')
      data.set(chunk, n)
      n += chunk.length
    }
    if (n !== size) throw new Error(name + ' 数据不完整')
  }
  if (createHash('sha256').update(data).digest('hex') !== digest) throw new Error(name + ' 校验失败')
  return JSON.parse(data.toString('utf8'))
}

const tasks = await read('tasks.json', 328_166, '76e1fa649a359bef2d2fd30eae834b99d261d84e2e5d364856f6632fdf778dfd')
const db = await read('db.json', 2_811_616, '413a65160adbdb5fde0ffc0015c49b6d70250b10c18128de169b597af7766765')
const snapshot = Buffer.from(JSON.stringify(project(tasks, db)) + '\n')
verify(snapshot)
await mkdir(new URL('.', cache), { recursive: true })
await writeFile(cache, snapshot)
console.log('零售迁移快照已校验', revision, snapshot.length, 'bytes')
