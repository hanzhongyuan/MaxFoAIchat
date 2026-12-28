import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'

export const revision = 'acf55534d6dcd81df84df7b5d01ebdd14508367a'
export const corpusRevision = '7daad660fe94f504433590b7a781cfabe1e179c6'

function source(repo: string, commit: string, path: string, bytes: number, sha256: string) {
  const name = path.split('/').at(-1)!
  return {
    name, bytes, sha256,
    cache: new URL(`../../../.cache/evals/toolqa/${name}`, import.meta.url),
    api: `https://api.github.com/repos/${repo}/contents/${path}?ref=${commit}`,
    raw: `https://raw.githubusercontent.com/${repo}/${commit}/${path}`,
  }
}

export const questions = source('night-chen/ToolQA', revision, 'data/questions/hard/scirex-hard.jsonl',
  17_418, 'e8a75061c877b33796efb334f54c527f80d18a85b27bd135e5867d0bdc70e9d2')
export const corpus = source('allenai/SciREX', corpusRevision, 'scirex_dataset/release_data.tar.gz',
  7_318_844, '05165985c20a969609b9a088039d2a4b0c5a78d20d3635800210b78d42116839')
type Source = ReturnType<typeof source>

export function verify(file: Source, bytes: Uint8Array) {
  if (bytes.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
    throw new Error(`ToolQA ${file.name} 校验失败，请运行 node scripts/evals/toolqa/download.ts 重新下载。`)
  }
}

export function read(file: Source) {
  if (!existsSync(file.cache)) throw new Error('缺少 ToolQA 缓存，请运行 node scripts/evals/toolqa/download.ts。')
  const data = readFileSync(file.cache)
  verify(file, data)
  return data
}

export interface Question { qid: string, question: string, answer: string }
interface Relation { Task: string, Material: string, Metric: string, Method: string, score: string | number }
export interface Paper { doc_id: string, n_ary_relations: Relation[] }

export function load() {
  const rows: Question[] = read(questions).toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line))
  const tar = gunzipSync(read(corpus), { maxOutputLength: 29_419_520 })
  // Offsets into the SHA-256-pinned TAR. Never extract archive paths or execute corpus content.
  const papers: Paper[] = []
  for (const [start, size] of [[1024, 20_510_651], [20_512_256, 4_869_030], [25_381_888, 4_032_390]]) {
    for (const line of tar.toString('utf8', start, start + size).trimEnd().split('\n')) {
      const { doc_id, n_ary_relations }: Paper = JSON.parse(line)
      papers.push({ doc_id, n_ary_relations })
    }
  }
  if (rows.length !== 100 || papers.length !== 438 || new Set(papers.map(p => p.doc_id.slice(0, 8))).size !== 438) {
    throw new Error('ToolQA 数据规模或论文标识校验失败')
  }
  return { rows, papers }
}
