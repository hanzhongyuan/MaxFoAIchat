import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

export const revision = 'd1e4a10db08c87075c78972e48ecc182be03e2d5'
export const url = `https://raw.githubusercontent.com/THUDM/AgentBench/${revision}/data/dbbench/dev.jsonl`
export const api = `https://api.github.com/repos/THUDM/AgentBench/contents/data/dbbench/dev.jsonl?ref=${revision}`
export const cache = new URL('../../../.cache/evals/dbbench/dev.jsonl', import.meta.url)
export const bytes = 188_018
const sha256 = 'eb941c58a7a5651357b19e46aa05070f6cd5a7d83ce70cefd24aa3581e1e1130'

export function verify(data: Uint8Array) {
  if (data.length !== bytes || createHash('sha256').update(data).digest('hex') !== sha256) {
    throw new Error('DBBench dev.jsonl 校验失败，请运行 node scripts/evals/dbbench/download.ts 重新下载。')
  }
}

export function loadLines() {
  if (!existsSync(cache)) throw new Error('DBBench 数据尚未缓存，请运行 node scripts/evals/dbbench/download.ts。')
  const data = readFileSync(cache)
  verify(data)
  return data.toString('utf8').trimEnd().split('\n')
}
