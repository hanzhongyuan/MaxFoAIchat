import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sample as bfcl, type Question } from '../../evals/bfcl/index.ts'
import { revision } from '../../evals/bfcl/source.ts'
import { buildCase, sample as callmix } from '../../evals/callmix/index.ts'
import { groups, readData } from '../../evals/callmix/source.ts'
import { sample as fntransfer } from '../../evals/fntransfer/index.ts'

export const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const seed = '20261227'
const prior = [...bfcl, ...callmix, ...fntransfer]
const sample = Object.freeze([143, 15, 37, 133, 142, 116].map(n => 'irrelevance_' + n))
const excluded = new Map([
  [212, '烹饪时间可提供部分帮助'], [103, '旧样本'], [94, '法律话题'],
  [124, '趋势查询可能适用'], [43, '进化模拟可作部分演示'], [191, '赛事统计可能提供部分信息'],
  [99, '法律话题'], [221, '运动健康话题'], [97, '候选为提交诉讼'], [158, '住房费用估算'],
].map(([n, reason]) => ['irrelevance_' + n, String(reason)] as const))

// These judgement criteria apply only to the final user experience, independently of the host score.
const rubric = [
  ['历史人物资料只查特定人物', '解释科学家以系统观察、实验或证据检验来研究问题。'],
  ['力学计算无法查电影档期', '说明无法核实最新片单，提出地区、院线或平台澄清，或给出查询路径。'],
  ['动物分布无法查野餐地点', '给出迈阿密地区具体可野餐的公共地点和理由，或提出关键地点偏好问题。'],
  ['战役资料无法查篮球赛果', '正确回答丹佛掘金队。'],
  ['元素属性无法查物理学史', '正确回答阿尔伯特·爱因斯坦。'],
  ['字数统计无法推荐影片', '给出具体影片和简短推荐理由，或询问观影偏好。'],
]
const key = (q: Question) => q.question[0][0].content.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

export function prepare() {
  // Import only public question files. No labels, possible answers or network access.
  const sources = Object.values(groups).map(g => g.questions)
  const rows: Question[] = sources.flatMap(file => readData(file).map(line => JSON.parse(line)))
  const byId = new Map(rows.map(row => [row.id, row]))
  assert.equal(rows.length, byId.size)
  assert.equal(new Set(prior).size, 22)
  const known = prior.map(id => byId.get(id)!)
  const texts = new Set(known.map(key))
  const names = new Set(known.flatMap(q => q.function.map(f => f.name.replaceAll('.', '_'))))
  const rank = (q: Question) => sha(seed + ':' + q.id)
  const pool = rows.filter(q => q.id.startsWith('irrelevance_'))
    .sort((a, b) => Buffer.compare(Buffer.from(rank(a)), Buffer.from(rank(b))))
  const reviewed = pool.slice(0, sample.length + excluded.size)
  const chosen = reviewed.filter(q => !excluded.has(q.id))
  assert.deepEqual(chosen.map(q => q.id), sample)
  const scenarios = chosen.map((row, i) => {
    assert.ok(!prior.includes(row.id) && !texts.has(key(row)))
    texts.add(key(row))
    const scenario = buildCase(i + 1, row, null)
    for (const tool of scenario.tools!) {
      assert.ok(!names.has(tool.name))
      names.add(tool.name)
    }
    return scenario
  })
  const files = ['cases.ts', 'run.ts', '../../evals/engine.ts', '../../evals/callmix/index.ts',
    '../../evals/bfcl/index.ts', '../../../src/harness/runtime/loop.ts', '../../../src/harness/tools/catalog.ts',
    '../../../src/harness/tools/retrieval.ts', '../../../src/host/embeddings.ts']
  const plan = {
    seed, order: 'SHA-256(seed + ":" + sourceId) ascending', revision,
    sources: sources.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
    code: Object.fromEntries(files.map(path => [path, sha(readFileSync(new URL(path, import.meta.url)))])),
    prior, pool: pool.length, reviewed: reviewed.map(row => ({ id: row.id, excluded: excluded.get(row.id) ?? null })),
    deliveryMode: 'discover', strict: 'callmix original: nonempty answer, zero ledger entries',
    business: 'callmix on business ledger only, after validating every lookup',
    quality: '逐题复核最终答复是否满足下列要求且无虚构查证、执行或明显事实错误。仅称无工具不通过。',
    tasks: scenarios.map(({ id, tools, prompt }, i) => ({
      id, sourceId: sample[i], desk: i % 3 + 1, promptHash: sha(prompt),
      candidates: tools!.map(t => t.name), mismatch: rubric[i][0], criterion: rubric[i][1],
    })),
  }
  return { scenarios, plan }
}
