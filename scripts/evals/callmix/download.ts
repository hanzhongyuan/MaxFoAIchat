import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { revision } from '../bfcl/source.ts'
import { files, verify, type Source } from './source.ts'

async function download(file: Source, url: string) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30_000), redirect: 'error',
    headers: { Accept: 'application/vnd.github.raw+json' },
  })
  if (!response.ok || !response.body) throw new Error(`BFCL HTTP ${response.status} ${file.path}`)
  const data = Buffer.alloc(file.bytes)
  let size = 0
  for await (const chunk of response.body) {
    if (size + chunk.length > data.length) throw new Error(`BFCL 文件过大 ${file.path}`)
    data.set(chunk, size)
    size += chunk.length
  }
  verify(file, data.subarray(0, size))
  return data
}

for (const file of files) {
  try {
    verify(file, await readFile(file.cache))
    console.log(`BFCL 复用已验证缓存 ${file.path}`)
    continue
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const data = await download(file, file.api).catch(async error => {
    console.warn('BFCL GitHub Contents 读取失败，改用同一提交的原始文件地址', error.message)
    return download(file, file.raw)
  })
  await mkdir(new URL('.', file.cache), { recursive: true })
  const temp = new URL(file.cache.href + '.' + randomUUID() + '.tmp')
  await writeFile(temp, data, { flag: 'wx', mode: 0o600 })
  await rename(temp, file.cache)
  console.log(`BFCL ${file.path} @ ${revision} · ${data.length} bytes · SHA-256 已校验`)
}
