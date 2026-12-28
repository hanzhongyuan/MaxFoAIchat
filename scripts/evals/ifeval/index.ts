import { readFile } from 'node:fs/promises'
import type { EvalCase } from '../types.ts'
import { cacheFile, verifiedSamples } from './data.ts'
import { strictScore } from './score.ts'

export async function cases(): Promise<EvalCase[]> {
  const content = await readFile(cacheFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error('缺少 IFEval 缓存，请先运行 node scripts/evals/ifeval/download.ts')
    throw error
  })
  return verifiedSamples(content).map(sample => ({
    id: 'ifeval-' + sample.key,
    prompt: sample.prompt,
    score: (answer: string) => strictScore(sample, answer)
  }))
}
