import { createHash } from 'node:crypto'

export const revision = 'e6890f85757dd84e27ca6df2dd30651dafad28e0'
export const cacheFile = new URL('../../../.cache/evals/ifeval/selected.jsonl', import.meta.url)
export const keys = [1107, 1305, 136, 1379, 142, 1508, 1705, 3415] as const
// The exact selected input_data.jsonl records in source order, with LF terminators.
const digest = '2f2e9d5106ff3037311dd168388896a2efc6dee8fa68fa6de799a3aaad63bc24'

export interface Sample {
  key: number
  prompt: string
  instruction_id_list: string[]
  kwargs: Record<string, unknown>[]
}

export function verifiedSamples(content: string): Sample[] {
  const hash = createHash('sha256').update(content).digest('hex')
  if (hash !== digest) throw new Error('IFEval 样本 SHA-256 校验失败，请重新运行 node scripts/evals/ifeval/download.ts')
  return content.trimEnd().split('\n').map(line => JSON.parse(line))
}

export function selectSamples(content: string): string {
  const source = content.trimEnd().split(/\r?\n/)
  if (source.length !== 541) throw new Error('IFEval 源文件应有 541 条记录')
  const selected = source.filter(line => keys.includes(JSON.parse(line).key))
  const result = selected.join('\n') + '\n'
  verifiedSamples(result)
  return result
}
