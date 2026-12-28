import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

export const revision = '6ea57973c7a6097fd7c5915698c54c17c5b1b6c8'
const repo = 'ShishirPatil/gorilla'
const directory = 'berkeley-function-call-leaderboard/bfcl_eval/data'
const cache = new URL('../../../.cache/evals/bfcl/', import.meta.url)

function source(path: string, bytes: number, sha256: string) {
  return {
    path, bytes, sha256,
    cache: new URL(path, cache),
    raw: `https://raw.githubusercontent.com/${repo}/${revision}/${directory}/${path}`,
    api: `https://api.github.com/repos/${repo}/contents/${directory}/${path}?ref=${revision}`,
  }
}

export const questions = source('BFCL_v4_multiple.json', 316_583,
  'aef168155ebd74b7ac2401198b201343bc7d16d7a3d7e0d4e6d8ee82c6969b2a')
export const answers = source('possible_answer/BFCL_v4_multiple.json', 32_254,
  '244e00ce9395df948bcafc7bee64e8f9c87ef70887587d83cae45b13699f3047')
type Source = ReturnType<typeof source>

export function verify(file: Source, data: Uint8Array) {
  if (data.length !== file.bytes || createHash('sha256').update(data).digest('hex') !== file.sha256) {
    throw new Error(`BFCL 校验失败 ${file.path}，请重新运行 node scripts/evals/bfcl/download.ts`)
  }
}

export function readData(file: Source) {
  if (!existsSync(file.cache)) throw new Error('BFCL 缺少缓存，请运行 node scripts/evals/bfcl/download.ts')
  const data = readFileSync(file.cache)
  verify(file, data)
  return data.toString('utf8').trimEnd().split('\n')
}
