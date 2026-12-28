import { mkdir, writeFile } from 'node:fs/promises'
import { corpus, questions, read, verify } from './source.ts'

export async function download(file: typeof questions, url: string, request = fetch) {
  const data = Buffer.alloc(file.bytes)
  let offset = 0
  // Large transfers can be cut short on the API route. Request bounded ranges of the same commit.
  while (offset < file.bytes) {
    const end = Math.min(file.bytes, offset + 1_048_576) - 1
    const response = await request(url, {
      redirect: 'error', signal: AbortSignal.timeout(90_000),
      headers: { Accept: 'application/vnd.github.raw+json', Range: `bytes=${offset}-${end}` },
    })
    const full = response.status === 200 && offset === 0
    if (!response.body || !(full || (response.status === 206 &&
      response.headers.get('content-range') === `bytes ${offset}-${end}/${file.bytes}`))) {
      throw new Error(`HTTP ${response.status} on ${file.name} at ${offset}`)
    }
    const limit = full ? file.bytes : end + 1
    const reader = response.body.getReader()
    while (true) {
      const { done, value: bytes } = await reader.read()
      if (done) break
      if (offset + bytes.length > limit) throw new Error(`ToolQA 文件过大 ${file.name}`)
      data.set(bytes, offset)
      offset += bytes.length
    }
    if (offset !== limit) throw new Error(`ToolQA 传输中断 ${file.name}`)
  }
  verify(file, data)
  return data
}

async function prepare(file: typeof questions) {
  try {
    read(file)
    console.log(`ToolQA 已校验缓存 ${file.name}`)
    return
  } catch {
    // Only this explicit preparation step can repair a missing or damaged cache.
  }
  const data = await download(file, file.api).catch(async error => {
    console.warn('ToolQA GitHub API 读取失败，改用同一提交的原始文件地址', error.message)
    return download(file, file.raw)
  })
  await mkdir(new URL('.', file.cache), { recursive: true })
  await writeFile(file.cache, data)
  console.log(`ToolQA 已下载并校验 ${file.name} ${data.length} bytes`)
}

if (import.meta.main) {
  await prepare(questions)
  await prepare(corpus)
}
