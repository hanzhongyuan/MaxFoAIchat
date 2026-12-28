import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { bytes, cache, readData, revision, verify } from './source.ts'

const path = 'data/TableEval-test.jsonl'
const raw = `https://raw.githubusercontent.com/wenge-research/TableEval/${revision}/${path}`
const contents = `https://api.github.com/repos/wenge-research/TableEval/contents/${path}?ref=${revision}`

async function download(url: string) {
  const data = Buffer.alloc(bytes)
  let offset = 0
  while (offset < bytes) {
    const end = Math.min(bytes, offset + 6 * 1024 * 1024) - 1
    const response = await fetch(url, {
      headers: { Accept: 'application/vnd.github.raw+json', Range: `bytes=${offset}-${end}` },
      redirect: 'error', signal: AbortSignal.timeout(300_000),
    })
    const full = response.status === 200 && offset === 0
    if (!response.body || !(full || (response.status === 206 &&
      response.headers.get('content-range') === `bytes ${offset}-${end}/${bytes}`))) {
      throw new Error(`TableEval HTTP ${response.status} at ${offset}`)
    }
    const limit = full ? bytes : end + 1
    for await (const chunk of response.body) {
      if (offset + chunk.length > limit) throw new Error('TableEval 文件过大')
      data.set(chunk, offset)
      offset += chunk.length
    }
    if (offset !== limit) throw new Error('TableEval 传输中断')
    console.log(`TableEval ${offset}/${bytes}`)
  }
  verify(data)
  return data
}

async function prepare() {
  try {
    readData()
    console.log('TableEval 已校验缓存')
    return
  } catch {
    // Only this explicit preparation command can replace a missing or damaged cache.
  }
  const data = await download(contents).catch(error => {
    console.warn('TableEval 读取失败，改用同一提交的原始文件地址', error.message)
    return download(raw)
  })
  await mkdir(new URL('.', cache), { recursive: true })
  const temp = new URL(cache.href + '.' + randomUUID() + '.tmp')
  await writeFile(temp, data, { flag: 'wx', mode: 0o600 })
  await rename(temp, cache)
  console.log(`TableEval ${path} @ ${revision} · SHA-256 已校验`)
}

await prepare()
