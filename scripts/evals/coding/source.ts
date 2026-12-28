import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

export const revision = '190faf16d175b5847b0af05d937872b1fb395942'
export const cache = new URL('../../../.cache/evals/coding/cruxeval.jsonl', import.meta.url)
export const bytes = 186_873
const sha256 = '8368b81047dc5014e4caf5a2f97604eff7644e0ecd7415e3ceeb184bbc2e0c96'

export function verify(data: Uint8Array) {
  if (data.length !== bytes || createHash('sha256').update(data).digest('hex') !== sha256) {
    throw new Error('CRUXEval 校验失败，请运行 node scripts/evals/coding/download.ts 重新下载。')
  }
}

export function loadLines() {
  if (!existsSync(cache)) throw new Error('CRUXEval 尚未缓存，请运行 node scripts/evals/coding/download.ts。')
  const data = readFileSync(cache)
  verify(data)
  return data.toString('utf8').split('\n')
}
