import assert from 'node:assert/strict'
import { createReadStream, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setImmediate } from 'node:timers/promises'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { maxRows, maxBytes } from './slice.mjs'

const out = resolve(import.meta.dirname, '../../../artifacts/vector-source')
const path = resolve(out, 'model.vec')
const metadata = JSON.parse(readFileSync(resolve(out, 'source.json'), 'utf8'))
assert.ok(global.gc, 'Use node --expose-gc to measure loaded memory')
assert.equal(statSync(path).size, metadata.bytes)
assert.ok(metadata.bytes <= maxBytes && metadata.rows <= maxRows)
assert.equal(metadata.rows + Object.values(metadata.skipped).reduce((a, b) => a + b, 0), metadata.prefixRows)
assert.ok(metadata.prefixRows <= maxRows)

// Fixed smoke queries. They cover ordinary contexts and are independent of the ranking holdout.
const terms = '天气 温度 交通 汽车 医院 医生 学校 教育 价格 商品 报告 会议 计划 任务 进度 预算 发票 报销 文件 资料 搜索 查询 订单 快递 退款 附件 审批 密码 验证码 周报'.split(' ')
const phrases = ['明天的天气怎么样', '附近哪家医院可以挂号', '帮我找上周的会议记录',
  '查询快递订单进度', '发票怎么报销', '验证码过期了怎么办']
process.env.MAXFO_VECTORS_FILE = path
global.gc()
const before = process.memoryUsage()
const start = performance.now()
const model = embeddingInfo()
const loadMs = Math.round(performance.now() - start)
const immediate = process.memoryUsage()
assert.equal(model.kind, 'file', model.warning)
assert.equal(model.words, metadata.rows)
assert.equal(model.dimensions, 300)
assert.equal(model.id, 'word2vec/1/' + metadata.sha256)
assert.equal(embed(phrases[0]).length, model.dimensions)
// V8 may reclaim backing stores one collection after releasing their wrapper.
for (let i = 0; i < 4; i++) {
  await setImmediate()
  global.gc()
}
const after = process.memoryUsage()
const peakRssKiB = process.resourceUsage().maxRSS

// Read back the exact vocabulary after measuring the host to avoid counting this check in the measurement.
const digest = createHash('sha256')
const stream = createReadStream(path)
stream.on('data', chunk => digest.update(chunk))
const words = new Set()
let first = true
for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
  if (first) {
    first = false
    assert.equal(line, model.words + ' 300')
  } else {
    words.add(line.slice(0, line.indexOf(' ')).normalize('NFKC').toLowerCase())
  }
}
assert.equal(digest.digest('hex'), metadata.sha256)
assert.equal(words.size, model.words)
function hasVector(text) {
  const v = embed(text)
  if (!v.length) return false
  assert.equal(v.length, 300)
  assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-6)
  return true
}
assert.equal(hasVector('MaxfoNoSuchLiteral873466'), false)
const exact = terms.filter(term => words.has(term))
assert.ok(exact.every(hasVector))
const partial = terms.filter(term => !words.has(term) && hasVector(term))
const absent = terms.filter(term => !hasVector(term))
assert.equal(exact.length + partial.length + absent.length, terms.length)
const report = {
  model, node: process.version, icu: process.versions.icu, platform: process.platform, arch: process.arch,
  loadMs, gc: !!global.gc, before, immediate, after, peakRssKiB,
  rssDeltaMiB: (after.rss - before.rss) / 1024 ** 2,
  arrayBufferDeltaMiB: (after.arrayBuffers - before.arrayBuffers) / 1024 ** 2,
  vocabulary: { tested: terms.length, exact, partial, absent },
  phrases: phrases.map(query => ({ query, hasVector: hasVector(query) })),
}
writeFileSync(resolve(out, 'check.json'), JSON.stringify(report, null, 2) + '\n')
assert.deepEqual(JSON.parse(readFileSync(resolve(out, 'check.json'), 'utf8')), report)
console.log(report)
