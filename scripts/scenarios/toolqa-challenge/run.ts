import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { globSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import { runSuite } from '../../evals/run.ts'
import { buildCase, sample } from '../../evals/toolqa/index.ts'
import { corpus, load, questions, type Paper, type Question } from '../../evals/toolqa/source.ts'
import type { EvalCall, EvalCase } from '../../evals/types.ts'
import { selected as additional } from '../multiturn-additional/run.ts'

const project = resolve(import.meta.dirname, '../../..')
export const output = join(project, 'artifacts', 'toolqa-challenge')
const ids = ['0015', '0049', '0087', '0083', '0020', '0050', '0088', '0079'].map(s => 'hard-scirex-' + s)
const groups = [[1, 8], [2, 7], [3, 6], [4, 5]]
const pageSize = 10
const byDataset = /^On which dataset does the (.+) method achieve the highest (.+) score for (.+) task\?$/
const byMethod = /^Which method achieves the highest (.+) score on (.+) dataset for (.+) task\?$/
const key = (q: string) => q.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '')
const success = (call: EvalCall) => !('status' in call) || call.status === 'succeeded'
const str = { type: 'string', minLength: 1, maxLength: 96 }

function schema(properties: Record<string, unknown>) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

// The dataset questions here each have one source paper. Preserve its row order and exact scores.
function datasetCase(row: Question, query: { task: string, method: string, metric: string },
  paper: string, results: { dataset: string, score: number | string }[]): EvalCase {
  const pages = Array.from({ length: Math.ceil(results.length / pageSize) }, (_, i) => ({
    paper, page: i + 1, results: results.slice(pageSize * i, pageSize * (i + 1)),
  }))
  const index = { papers: [{ paper, experiments: results.length, pages: pages.length }] }
  let found = false
  const opened = new Set<number>()
  return {
    id: row.qid,
    prompt: row.question + '\n\nUse find_papers, then read_results for every page of every paper it lists. ' +
      'Compare the numeric scores from these papers only. Return just the winning dataset identifier, exactly as recorded.',
    tools: [{
      name: 'find_papers',
      description: 'List matching papers, experiment counts and page counts. Copy task, method and metric from the question.',
      inputSchema: schema({ task: str, method: str, metric: str }),
      execute(args) {
        if (!same(args, query)) return { papers: [] }
        found = true
        return structuredClone(index)
      },
    }, {
      name: 'read_results',
      description: 'Read one page of dataset scores. Use the paper ID from find_papers and page number from 1 to pages inclusive.',
      inputSchema: schema({ paper: str, page: { type: 'integer', minimum: 1 } }),
      execute(args) {
        if (!found) return { error: 'Use find_papers first' }
        const page = pages.find(p => same(args, { paper, page: p.page }))
        if (!page) return { error: 'Unknown paper or page' }
        opened.add(page.page)
        return structuredClone(page)
      },
    }],
    score(answer, trace) {
      const start = trace.findIndex(c => success(c) && c.name === 'find_papers' && same(c.args, query) && same(c.output, index))
      if (!found || start < 0) return { passed: false, reason: 'missing_search' }
      const reads = trace.slice(start + 1).filter(c => success(c) && c.name === 'read_results')
      const read = pages.filter(p => opened.has(p.page) && reads.some(c =>
        same(c.args, { paper, page: p.page }) && same(c.output, p))).length
      if (read !== pages.length) return { passed: false, reason: 'missing_evidence', details: { read, required: pages.length } }
      const passed = answer.trim() === row.answer
      return { passed, reason: passed ? 'evidence_and_answer_match' : 'wrong_dataset' }
    },
  }
}

function candidate(row: Question, papers: Paper[]) {
  const ds = byDataset.exec(row.question)
  const m = byMethod.exec(row.question)
  if (!ds && !m) return
  const task = (ds ?? m)![3]
  const metric = ds ? ds[2] : m![1]
  const records = papers.map(p => ({
    paper: p.doc_id.slice(0, 8),
    entries: p.n_ary_relations.filter(r => r.Task === task && r.Metric === metric &&
      (ds ? r.Method === ds[1] : r.Material === m![2])),
  })).filter(p => p.entries.length)
  const all = records.flatMap(p => p.entries)
  if (ds ? records.length !== 1 || new Set(all.map(r => r.Material)).size < 2 : records.length < 2) return
  const values = all.map(r => String(r.score).trim())
  if (!values.every(s => /^-?\d+(\.\d+)?%?$/.test(s)) || new Set(values.map(s => s.endsWith('%'))).size !== 1) return
  const nums = values.map(s => Number(s.replace(/%$/, '')))
  const top = Math.max(...nums)
  const winners = all.filter((_, i) => nums[i] === top).map(r => ds ? r.Material : r.Method)
  if (!Number.isFinite(top) || !same(winners, [row.answer])) return
  const item = ds ? datasetCase(row, { task, method: ds[1], metric }, records[0].paper,
    all.map(r => ({ dataset: r.Material, score: r.score }))) : buildCase(row, papers)
  return { item, info: { id: row.qid, target: ds ? 'dataset' : 'method', papers: records.length, experiments: all.length } }
}

export function prepare() {
  const { rows, papers } = load()
  const priorFiles = globSync(['artifacts/evals/toolqa-*/summary.json',
    'artifacts/multiturn-additional/round-*/artifacts/evals/toolqa-*/summary.json'], { cwd: project }).sort()
  const excluded = [...new Set([...sample, ...additional, ...priorFiles.flatMap(path =>
    JSON.parse(readFileSync(join(project, path), 'utf8')).cases.map((c: { id: string }) => c.id) as string[])])].sort()
  const seen = new Set(rows.filter(r => excluded.includes(r.qid)).map(r => key(r.question)))
  const seenIds = new Set(excluded)
  const eligible = []
  for (const row of rows) {
    const q = key(row.question)
    if (seenIds.has(row.qid) || seen.has(q)) continue
    seen.add(q)
    seenIds.add(row.qid)
    const entry = candidate(row, papers)
    if (entry) eligible.push(entry)
  }
  eligible.sort((a, b) => b.info.experiments - a.info.experiments || a.info.id.localeCompare(b.info.id))
  const tasks = eligible.slice(0, 8).map(c => c.item)
  assert.deepEqual(tasks.map(t => t.id), ids)
  const files = ['run.ts', '../multiturn-additional/run.ts', '../../evals/toolqa/index.ts', '../../evals/toolqa/source.ts',
    '../../evals/run.ts', '../../evals/queue.ts', '../../evals/engine.ts']
  const hashes = Object.fromEntries(files.map(file => [file,
    createHash('sha256').update(readFileSync(join(import.meta.dirname, file))).digest('hex')]))
  const manifest = {
    ids, groups, excluded, priorFiles, eligible: eligible.map(c => c.info),
    selection: 'Unique IDs and normalized questions. Highest numeric score by method across papers or by dataset in one paper. ' +
      'Descending experiment count, ascending question ID, first eight. No substitution.',
    pageSize, deliveryMode: 'discover', attempt: 1, hashes,
    sources: [questions, corpus].map(({ raw, bytes, sha256 }) => ({ raw, bytes, sha256 })),
  }
  return { tasks, manifest }
}

if (import.meta.main) {
  delete process.env.MAXFO_VECTORS_FILE
  const { tasks, manifest } = prepare()
  mkdirSync(output, { recursive: true })
  assert.equal(globSync('round-*/frozen.json', { cwd: output }).length, 0, 'A challenge round is already frozen')
  const root = mkdtempSync(join(output, 'round-'))
  writeFileSync(join(root, 'frozen.json'), JSON.stringify({
    startedAt: new Date().toISOString(), node: process.version, ...manifest,
  }, null, 2) + '\n', { flag: 'wx' })
  const summary = await runSuite({ suite: 'toolqa', deliveryMode: 'discover' }, () => tasks, root)
  if (summary.incomplete) process.exitCode = 1
}
