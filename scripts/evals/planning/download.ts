import { mkdir, writeFile } from 'node:fs/promises'
import { revision, sources, verify, type Source } from './source.ts'

async function download(file: Source, url: string) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(90_000), redirect: 'error',
    headers: { Accept: 'application/vnd.github.raw+json' },
  })
  if (!response.ok || !response.body) throw new Error(`BIG-bench HTTP ${response.status} ${file.path}`)
  const data = Buffer.alloc(file.bytes)
  const reader = response.body.getReader()
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (size + value.length > data.length) {
      await reader.cancel()
      throw new Error(`BIG-bench 文件过大 ${file.path}`)
    }
    data.set(value, size)
    size += value.length
  }
  verify(file, data.subarray(0, size))
  return data
}

for (const file of sources) {
  const data = await download(file, file.api).catch(error => {
    console.warn('BIG-bench GitHub API 未成功，改用同一提交的原始文件地址', error.message)
    return download(file, file.raw)
  })
  await mkdir(new URL('.', file.cache), { recursive: true })
  await writeFile(file.cache, data)
  console.log(`BIG-bench ${file.path} @ ${revision} · ${file.bytes} bytes · SHA-256 已校验`)
}
