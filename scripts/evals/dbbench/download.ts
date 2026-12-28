import { mkdir, writeFile } from 'node:fs/promises'
import { api, bytes, cache, revision, url, verify } from './source.ts'

// Only the pinned JSONL file is fetched. The evaluator itself never goes online.
async function download(source: string) {
  const response = await fetch(source, {
    signal: AbortSignal.timeout(30_000), redirect: 'error',
    headers: { Accept: 'application/vnd.github.raw+json' },
  })
  if (!response.ok || !response.body) throw new Error(`DBBench HTTP ${response.status}`)
  const data = Buffer.alloc(bytes)
  let size = 0
  for await (const chunk of response.body) {
    if (size + chunk.length > bytes) throw new Error('DBBench dev.jsonl 超出预期大小')
    data.set(chunk, size)
    size += chunk.length
  }
  verify(data.subarray(0, size))
  return data
}

const data = await download(api).catch(error => {
  console.warn('DBBench GitHub API 未成功，改用同一提交的原始文件地址', error.message)
  return download(url)
})
await mkdir(new URL('.', cache), { recursive: true })
await writeFile(cache, data)
console.log(`DBBench dev.jsonl @ ${revision} · ${data.length} bytes · SHA-256 已校验`)
