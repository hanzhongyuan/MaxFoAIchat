import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { sha256 } from '../longmem/data.ts'
import { loadTrials } from './cases.ts'
import { methods, cuts } from './fusion.ts'
import { observe, summarize } from './fusion-metrics.ts'

const root = resolve(import.meta.dirname, '../../..')
const out = resolve(root, 'artifacts/retrieval-pressure')
const firstBytes = readFileSync(resolve(out, 'summary.json'))
assert.equal(sha256(firstBytes), 'aec517fa8c2bfb2a30c0af9833cc1a9e1a16ef50617af38606a367af378053ba')
const first = JSON.parse(firstBytes.toString('utf8'))
assert(!process.env.MAXFO_VECTORS_FILE?.trim() && embeddingInfo().id === first.encoder)
for (const [file, hash] of Object.entries(first.checksums)) assert.equal(sha256(readFileSync(resolve(root, file))), hash)
const plan = {
  sampleSha256: first.selection.sampleSha256, baselineSha256: sha256(firstBytes),
  methods, cuts, encoder: first.encoder, seed: first.selection.seed, node: process.version, icu: process.versions.icu,
  scriptSha256: Object.fromEntries(['fusion.ts', 'fusion-metrics.ts', 'fusion-run.ts'].map(name =>
    [name, sha256(readFileSync(resolve(import.meta.dirname, name)))])),
}
function fixed(name: string, content: string) {
  const file = resolve(out, name)
  if (existsSync(file)) assert.equal(sha256(readFileSync(file)), sha256(content))
  else writeFileSync(file, content, { flag: 'wx' })
}
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
if (process.argv[2] === '--lock') {
  fixed('fusion-plan.json', json(plan))
  console.log(plan)
  process.exit(0)
}
assert.deepEqual(JSON.parse(readFileSync(resolve(out, 'fusion-plan.json'), 'utf8')), plan)
const { trials, selection } = loadTrials()
assert.deepEqual(selection, first.selection)
const suite = (pressure: boolean) => summarize(trials.map((t, i) => observe(t, i + 1, pressure)))
const report = { plan, native: suite(false), pressure: suite(true) }
for (const name of ['native', 'pressure'] as const) {
  const result = report[name]
  for (const group of ['all', 'long'] as const) for (const k of [10, 20]) {
    for (const [method, original] of [['bm25', 'bm25'], ['k60', 'default']]) {
      const current = result[group][method + '@' + k]
      const baseline = first[name][group][original + '@' + k]
      for (const m of ['n', 'any', 'complete', 'hits', 'gold', 'macroRecall', 'microRecall',
        'meanTurns', 'meanChars', 'p95Chars'] as const) assert.equal(current[m], baseline[m])
    }
  }
}
const serials = (numbers: number[]) => numbers.length ? numbers.length + '（' + numbers.join('、') + '）' : '0'
function table(data: ReturnType<typeof summarize>['all']) {
  const rows = Object.entries(data).map(([name, r]) => '| ' + [
    name, r.complete + '/' + r.n, r.hits + '/' + r.gold, (100 * r.macroRecall).toFixed(2) + '%',
    r.meanTurns.toFixed(2), Math.round(r.meanChars), r.p95Chars, r.vectorOnlyPicks,
    '+' + r.gainedEvidence + ' / −' + r.lostEvidence, serials(r.gainedComplete), serials(r.lostComplete),
  ].join(' | ') + ' |')
  return ['| 方案 | 证据齐全 | 证据轮次 | 宏召回 | 平均条数 | 平均字符 | P95 字符 | 仅向量入选 | 证据增减 | 补齐题数（序号） | 丢失题数（序号） |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|', ...rows].join('\n')
}
const reportText = [
  '# 内置词表的六组离线排序对照',
  '使用首轮 120 题及完全相同的干扰会话，单独列出其中 45 道至少含 20 个英文词的问题。未运行回答模型或留出评测。' +
    '各方案只改变合并名次的计算，所有混合方案保留仅向量命中的候选。只有纯 BM25 一列不使用向量。',
  'k60、k1、k5 为等权倒数排名融合。每路名次从 1 起算，贡献为 1/(k+名次)。k1cos、k5cos 将向量项改成该记录的余弦值除以 (k+向量名次)，词面项不变。' +
    '两路及合并结果同分按 ID 升序。先排全量正分候选，最后按表中上限截取。',
  '证据增减、补齐与丢失相对同一上限的纯 BM25。序号按首轮固定样本顺序从 1 起算。补齐指找齐原本缺失的全部证据，丢失指原本完整的题出现缺项。' +
    '逐题部分得失见 [fusion-results.json](fusion-results.json) 的 changes。仅向量入选是累计条数。字符为每题日期、角色和记忆正文的 UTF-16 长度之和。',
  ...(['native', 'pressure'] as const).flatMap(name => {
    const data = report[name]
    return ['## ' + (name === 'native' ? '原始历史' : '加入干扰会话的历史'),
      '全量快照平均 ' + data.fullMeanTurns.toFixed(2) + ' 条，' + Math.round(data.fullMeanChars) +
      ' 字符。全部正分候选共 ' + data.allHybridCandidates + ' 条，其中仅向量命中 ' + data.allVectorOnlyCandidates + ' 条。',
      table(data.all), '### 长问题子集', table(data.long)]
  }),
  '本次为首轮数据上的离线对照。排序方案及代码摘要见 [fusion-plan.json](fusion-plan.json)。',
].join('\n\n') + '\n'
fixed('fusion-results.json', json(report))
fixed('fusion-results.md', reportText)
for (const name of ['native', 'pressure'] as const) {
  console.log(name)
  console.table(Object.fromEntries(Object.entries(report[name].all).map(([m, r]) =>
    [m, { complete: r.complete, hits: r.hits, meanChars: r.meanChars, gained: r.gainedComplete.length,
      lost: r.lostComplete.length, more: r.gainedEvidence, fewer: r.lostEvidence }])))
}
