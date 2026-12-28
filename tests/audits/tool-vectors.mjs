// Called by the vector modes in tool-discovery.mjs. These are controlled word2vec
// files rather than a production language model. Never open an account's configured file.
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const concepts = [
  '查询 搜索 检索 查找 读 读取 query search find retrieve select read',
  '表格 数据表 数据库 表 spreadsheet table database db',
  '记录 record records row rows',
  '备份 backup', '域名 dns', '字体 font', '音频 audio',
  '邮件 email mail', '文件 file', '日历 calendar', '天气 weather', '订单 order',
]

function wordFile(bias) {
  const rows = concepts.flatMap((group, i) => {
    const vector = Array(concepts.length).fill(0)
    vector[i] = 1
    vector.push(bias)
    return group.split(' ').map(word => word + ' ' + vector.join(' '))
  })
  return [rows.length + ' ' + (concepts.length + 1), ...rows].join('\n') + '\n'
}

async function fromFile(dir, label, text) {
  const file = join(dir, label + '.vec')
  if (text !== undefined) writeFileSync(file, text, { flag: 'wx' })
  const prior = process.env.MAXFO_VECTORS_FILE
  try {
    process.env.MAXFO_VECTORS_FILE = file
    const encoder = await import('../../src/host/embeddings.ts?test=' + label)
    const info = encoder.embeddingInfo()
    assert.equal(info.kind, ['malformed', 'missing'].includes(label) ? 'unavailable' : 'file')
    assert.ok(!JSON.stringify(info).includes(dir))
    return encoder
  } finally {
    if (prior === undefined) delete process.env.MAXFO_VECTORS_FILE
    else process.env.MAXFO_VECTORS_FILE = prior
  }
}

export async function auditVectors(builtin, replay) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-discovery-vectors-'))
  try {
    const source = (kind, embed) => ({ embeddingInfo: () => ({ kind, words: 0 }), embed })
    const configs = {
      lexical: source('disabled', undefined),
      builtin,
      orthogonal: await fromFile(temp.path, 'orthogonal', wordFile(0)),
      overlap: await fromFile(temp.path, 'overlap', wordFile(0.001)),
      partial: await fromFile(temp.path, 'partial', '3 2\nquery 1 0\n查询 1 0\nread 1 0\n'),
      unrelated: await fromFile(temp.path, 'unrelated', '2 2\nquasar 1 0\n星系 0 1\n'),
      missing: await fromFile(temp.path, 'missing'),
      malformed: await fromFile(temp.path, 'malformed', '1 2\nword 1\n'),
      throwing: source('exception', () => { throw new Error('Test encoder unavailable') }),
      invalid: source('nonfinite', () => [NaN, 1]),
    }
    const table = {}
    let activeSha256
    for (const [label, encoder] of Object.entries(configs)) {
      const row = await replay(encoder)
      activeSha256 ??= row.activeSha256
      assert.equal(row.activeSha256, activeSha256, 'Ranker changed between configurations')
      if (['unrelated', 'missing', 'malformed', 'throwing', 'invalid'].includes(label)) {
        assert.equal(row.resultsSha256, table.lexical.resultsSha256, label + ' differs from keyword fallback')
      }
      const negative = ['query DNS', 'select font', 'database backup', 'record audio'].map(q => row.negatives[q].after)
      table[label] = {
        kind: encoder.embeddingInfo().kind, words: row.words[1], hits: row.totals.after,
        database: row.stats.dbhard.after, positive: row.positive.after, shortDb: row.shortDb.after,
        covered: row.totals.allCovered[1], prior: row.totals.priorCoverage[1],
        irrelevant: negative.reduce((a, b) => a + b), negative, resultsSha256: row.resultsSha256,
        dbResults: Object.fromEntries(Object.entries(row.tableQueries).map(([q, item]) => [q, item.after])),
      }
    }
    console.log(JSON.stringify({ activeSha256, table }, null, 2))
  } finally {
    assert.equal(realpathSync(dirname(temp.path)), realpathSync(tmpdir()))
    assert.ok(basename(temp.path).startsWith('maxfo-discovery-vectors-'))
    temp.remove()
  }
}
