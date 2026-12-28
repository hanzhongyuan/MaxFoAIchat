import { mkdir, writeFile } from 'node:fs/promises'
import { bytes, cache, revision, verify } from './source.ts'

const path = 'data/cruxeval.jsonl'
const repo = 'facebookresearch/cruxeval'

async function download(url: string) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30_000), redirect: 'error',
    headers: { Accept: 'application/vnd.github.raw+json' },
  })
  if (!response.ok || !response.body) throw new Error(`CRUXEval HTTP ${response.status}`)
  const data = Buffer.alloc(bytes)
  let size = 0
  for await (const chunk of response.body) {
    if (size + chunk.length > bytes) throw new Error('CRUXEval 数据超过预期大小')
    data.set(chunk, size)
    size += chunk.length
  }
  verify(data.subarray(0, size))
  return data
}

// Fetch only the pinned JSONL dataset. Never fetch a Python module or an evaluator.
const data = await download(`https://raw.githubusercontent.com/${repo}/${revision}/${path}`).catch(error => {
  console.warn('CRUXEval 原始文件地址未成功，改用同一提交的 GitHub API', error.message)
  return download(`https://api.github.com/repos/${repo}/contents/${path}?ref=${revision}`)
})
await mkdir(new URL('.', cache), { recursive: true })
await writeFile(cache, data)
console.log(`CRUXEval ${path} @ ${revision} · ${data.length} bytes · SHA-256 已校验`)
