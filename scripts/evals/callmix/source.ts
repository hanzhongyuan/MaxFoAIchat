import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { answers, questions, revision } from '../bfcl/source.ts'

// Share the revision, public URLs and verified cache with the original BFCL suite.
export type Source = typeof questions
function source(path: string, bytes: number, sha256: string): Source {
  return {
    path, bytes, sha256,
    cache: new URL(path, questions.cache),
    raw: new URL(path, questions.raw).href,
    api: new URL(path + '?ref=' + revision, questions.api).href,
  }
}

export const groups = {
  multiple: { questions, answers },
  parallel: {
    questions: source('BFCL_v4_parallel.json', 171_896,
      '19f51a82eff42e5d62541aa500115a056eb78f437c2ba1f10415fd7c8e5dda84'),
    answers: source('possible_answer/BFCL_v4_parallel.json', 66_005,
      '8a6aa19c1adddc6a5a2f7e40f9dbf30cc7e95815e7b830c90589ab318229e0f0'),
  },
  parallel_multiple: {
    questions: source('BFCL_v4_parallel_multiple.json', 347_080,
      '8863ea8433239f55c5f016154cf0830853c89f693c6ea270396a2fa121960579'),
    answers: source('possible_answer/BFCL_v4_parallel_multiple.json', 74_602,
      '5ebf24f458c1f16300c05505d83d6f0a1b68b79be273a033febd0d4f840507e3'),
  },
  irrelevance: {
    questions: source('BFCL_v4_irrelevance.json', 159_940,
      '2b6ed4c2e992cdcf5f1678a701851f944bef7550ee026ed1ddb89efed5be01a6'),
  },
}
export const files: Source[] = Object.values(groups).flatMap(group => Object.values(group))

export function verify(file: Source, data: Uint8Array) {
  if (data.length !== file.bytes || createHash('sha256').update(data).digest('hex') !== file.sha256) {
    throw new Error(`BFCL 校验失败 ${file.path}，请运行 node scripts/evals/callmix/download.ts`)
  }
}

export function readData(file: Source) {
  let data: Buffer
  try { data = readFileSync(file.cache) } catch {
    throw new Error(`BFCL 无法读取 ${file.path}，请运行 node scripts/evals/callmix/download.ts`)
  }
  verify(file, data)
  return data.toString('utf8').trimEnd().split('\n')
}
