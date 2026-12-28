import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sha256 } from '../longmem/data.ts'
import { out } from './holdout-inputs.ts'

const bytes = (name: string) => readFileSync(resolve(out, name))
const read = (name: string) => JSON.parse(bytes(name).toString('utf8'))
const expected = {
  'holdout-scoring-plan.json': '4fbc97d9a10ac03c8c41b7cfe44606511b5ce3f094fb8a80c430e8e90bd119a0',
  'holdout-order-hashes.json': '917bec0cb8236a9c262abd30f66199e60d3e49de55b31700cc8f3ccdcd65f47a',
  'holdout-results.json': '1e575f4d0db3b92935999922815a8d4a1d0c01e91459391e5202eab6f264ade2',
}
for (const [name, hash] of Object.entries(expected)) assert.equal(sha256(bytes(name)), hash)
type Pair = { gain: number, loss: number }
type Measure = {
  complete: number, completeRate: number, hits: number, microRecall: number, macroRecall: number,
  meanTurns: number, meanChars: number, p95Chars: number, relativeK60: Pair, relativeBM25: Pair
}
type Group = { n: number, gold: number, encoded: number, fullMeanTurns: number, fullMeanChars: number,
  table: Record<string, Measure> }
const results: Record<'native' | 'pressure', Record<'all' | 'strict', Group>> = read('holdout-results.json')
const lookup = read('lookup-check.json')
assert.equal(lookup.holdoutOrderSha256, expected['holdout-order-hashes.json'])
assert.equal(lookup.counts.first.checks, 120 * 2 * 3 * 4)
assert.equal(lookup.counts.holdout.checks, 100 * 2 * 3 * 4)
const pct = (n: number) => (n * 100).toFixed(2) + '%'
const pair = (p: Pair) => '+' + p.gain + ' / −' + p.loss
function groupTable(group: Group) {
  const lines = Object.entries(group.table).map(([method, m]) => {
    const limit = method.split('@')[1]
    for (const [name, delta] of [['bm25', m.relativeBM25], ['k60', m.relativeK60]] as const) {
      assert.equal(group.table[name + '@' + limit].complete + delta.gain - delta.loss, m.complete)
    }
    assert(Math.abs(m.completeRate - m.complete / group.n) < 1e-6)
    assert(Math.abs(m.microRecall - m.hits / group.gold) < 1e-6)
    return '| ' + [method, m.complete + '/' + group.n, pct(m.completeRate), m.hits + '/' + group.gold,
      pct(m.microRecall), pct(m.macroRecall), m.meanTurns.toFixed(2), Math.round(m.meanChars), m.p95Chars,
      pair(m.relativeK60), pair(m.relativeBM25)].join(' | ') + ' |'
  })
  return ['全量快照每题平均 ' + group.fullMeanTurns.toFixed(2) + ' 条、' + Math.round(group.fullMeanChars) +
    ' 字符。内置词表可编码 ' + group.encoded + ' 题，其余 ' + (group.n - group.encoded) + ' 题回退至 BM25。',
    '', '| 方案 | 证据齐全 | 完整率 | 命中轮次 | 微召回 | 宏召回 | 平均条数 | 平均字符 | P95 字符 | 相对 k60 | 相对 BM25 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|', ...lines].join('\n')
}
const md = [
  '# 英文记忆检索留出验证',
  '在 100 道留出题上，取前 10 条时，加入干扰会话后 k5cos 的证据齐全题数由旧方案的 67 增至 77，纯 BM25 为 78。' +
    '原生历史中 k5cos 由旧方案的 86 降至 84。28 道严格未见题中，加入干扰后由 22 增至 24，原生由 25 降至 24。' +
    '这组结果支持 k5cos 在较长的合成干扰历史中改善旧排序，仍可观察到原生历史上的损失。',
  '## 读表',
  'bm25 只按词面排序。k60 为两路等权倒数排名融合。k5cos 的词面贡献为 1/(5+词面名次)，向量贡献为正余弦值除以 (5+向量名次)。' +
    '两路先对全部正分项排序，缺少一路时该路贡献为零。各列末尾的增减是同一截断位置相对指定方案补齐或丢失完整证据的题数。',
  '每一轮带有证据标签的原始对话计为一条证据。微召回汇总证据轮次，宏召回平均逐题召回。字符按含日期和角色的记忆正文 UTF-16 长度统计。' +
    '本次未调用回答模型，也未评估上下文截断或答案正确性。',
  ...(['all', 'strict'] as const).flatMap(g => [
    g === 'all' ? '## 全部 100 题' : '## 其中 28 道严格未见题',
    '### 原生历史', groupTable(results.native[g]),
    '### 加入干扰会话的历史', groupTable(results.pressure[g]),
  ]),
  '## 独立性与实现核对',
  '全部 100 题的问题及原生会话均与首轮原生样本分离。其中 72 题的会话曾作为首轮无标注干扰，另外 28 题的完整会话文本此前也未使用。' +
    '扩展历史使用 39 个首轮未出现的干扰会话，99 题各增加 8 个，另 1 题增加 4 个。严格子集包含于全部样本，两组不能相加。',
  '先核对[抽样摘要](holdout-commitment.json)和[三组方案摘要](holdout-scoring-plan.json)，将检索次序写入[候选顺序摘要](holdout-order-hashes.json)，' +
    '再加载证据标签生成[统计结果](holdout-results.json)。对照只使用预定的三种排序，未按留出成绩调整参数。',
  '生产 MemoryManager.lookup 在独立内存数据库中核对首轮 120 题和留出 100 题。每题分别核对原生及扩展历史、三种排序、' +
    '前 3 条、默认前 10 条、前 20 条和全部命中，共 ' + (lookup.counts.first.checks + lookup.counts.holdout.checks) +
    ' 次。候选 ID 顺序、是否还有下一页及检索缺口数量均符合预期。详见[实现核对](lookup-check.json)。',
].join('\n\n') + '\n'
writeFileSync(resolve(out, 'holdout-results.md'), md)
