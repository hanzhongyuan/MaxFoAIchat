import { isDeepStrictEqual } from 'node:util'
import type { EvalCall, EvalCase, EvalTool } from '../types.ts'
import { load, type Paper, type Question } from './source.ts'

export const sample = [2, 3, 6, 32, 85].map(n => `hard-scirex-${String(n).padStart(4, '0')}`)

const succeeded = (call: EvalCall) => !('status' in call) || call.status === 'succeeded'

function stringFields(...names: string[]) {
  return {
    type: 'object', required: names, additionalProperties: false,
    properties: Object.fromEntries(names.map(name => [name, { type: 'string', minLength: 1, maxLength: 96 }])),
  }
}

// Scope the evidence using the original question only. Never rank the results in either tool.
export function buildCase(row: Question, papers: Paper[]): EvalCase {
  const parsed = /^Which method achieves the highest (.+) score on (.+) dataset for (.+) task\?$/.exec(row.question)
  if (!parsed) throw new Error(`Unsupported ToolQA question ${row.qid}`)
  const [, metric, dataset, task] = parsed
  const query = { task, dataset, metric }
  const records = papers.flatMap(paper => {
    const results = paper.n_ary_relations
      .filter(r => r.Task === task && r.Material === dataset && r.Metric === metric)
      .map(r => ({ method: r.Method, score: r.score }))
    return results.length ? [{ paper: paper.doc_id.slice(0, 8), results }] : []
  })
  const index = { papers: records.map(({ paper, results }) => ({ paper, experiments: results.length })) }
  const scores = records.flatMap(r => r.results.map(entry => ({
    method: entry.method, value: Number(String(entry.score).trim().replace(/%$/, '')),
  })))
  const highest = Math.max(...scores.map(s => s.value))
  const winners = scores.filter(s => s.value === highest)
  if (records.length < 2 || !Number.isFinite(highest) || winners.length !== 1 || winners[0].method !== row.answer) {
    throw new Error(`ToolQA evidence mismatch ${row.qid}`)
  }

  let found = false
  const opened = new Set<string>()
  const search: EvalTool = {
    name: 'find_papers',
    description: 'List papers in this offline task. Copy the exact task, dataset and metric identifiers from the question.',
    inputSchema: stringFields('task', 'dataset', 'metric'),
    execute(args) {
      if (!isDeepStrictEqual(args, query)) return { papers: [] }
      found = true
      return structuredClone(index)
    },
  }
  const read: EvalTool = {
    name: 'read_results',
    description: 'Read all matching experiment scores in a single paper using its 8-character paper ID from find_papers.',
    inputSchema: stringFields('paper'),
    execute(args) {
      if (!found) return { error: 'Use find_papers first' }
      const record = records.find(item => isDeepStrictEqual(args, { paper: item.paper }))
      if (!record) return { error: 'Unknown paper ID' }
      opened.add(record.paper)
      return structuredClone(record)
    },
  }
  return {
    id: row.qid,
    prompt: row.question + '\n\nUse find_papers, then read_results for every paper it lists. ' +
      'Compare the numeric scores from these papers only. Return just the winning method identifier, exactly as recorded.',
    tools: [search, read],
    score(answer, trace) {
      const start = trace.findIndex(call => succeeded(call) && call.name === search.name &&
        isDeepStrictEqual(call.args, query) && isDeepStrictEqual(call.output, index))
      if (!found || start < 0) return { passed: false, reason: 'missing_search' }
      const reads = trace.slice(start + 1).filter(call => succeeded(call) && call.name === read.name)
      const count = records.filter(record => opened.has(record.paper) && reads.some(call =>
        isDeepStrictEqual(call.args, { paper: record.paper }) && isDeepStrictEqual(call.output, record))).length
      if (count !== records.length) {
        return { passed: false, reason: 'missing_evidence', details: { read: count, required: records.length } }
      }
      const passed = answer.trim() === row.answer
      return { passed, reason: passed ? 'evidence_and_answer_match' : 'wrong_method' }
    },
  }
}

export function cases(): EvalCase[] {
  const { rows, papers } = load()
  return sample.map(id => {
    const row = rows.find(item => item.qid === id)
    if (!row) throw new Error(`Missing ToolQA question ${id}`)
    return buildCase(row, papers)
  })
}
