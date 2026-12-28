import { mkdir, writeFile } from 'node:fs/promises'
import { cacheFile, keys, revision, selectSamples } from './data.ts'

const repo = 'google-research/google-research'
const path = `${revision}/instruction_following_eval/data/input_data.jsonl`

async function readPublicFile(url: string) {
  const response = await fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status} at ${url}`)
  return response.text()
}

async function download() {
  let content: string
  try {
    content = await readPublicFile(`https://raw.githubusercontent.com/${repo}/${path}`)
  } catch {
    // The raw file host may be unavailable. Read the same revision's JSON payload without executing page scripts.
    console.warn('无法直连原始文件，将读取 GitHub 文件页中的原始行。')
    const page = await readPublicFile(`https://github.com/${repo}/blob/${path}`)
    const embedded = page.match(/<script type="application\/json" data-target="react-app\.embeddedData">([\s\S]*?)<\/script>/)
    const lines = embedded && JSON.parse(embedded[1]).payload?.['codeViewBlobLayoutRoute.StyledBlob']?.rawLines
    if (!Array.isArray(lines)) throw new Error('GitHub 文件页缺少 IFEval 原始行')
    content = lines.join('\n')
  }
  const selected = selectSamples(content)
  await mkdir(new URL('./', cacheFile), { recursive: true })
  await writeFile(cacheFile, selected, 'utf8')
  console.log(`IFEval 已校验并缓存 ${keys.length} 道题，版本 ${revision}`)
}

if (import.meta.main) await download()
