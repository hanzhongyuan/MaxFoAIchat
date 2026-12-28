import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadWordVectors } from '../../../src/harness/rag/vectors.ts'
import { maxRows, sha, slicePrefix } from './slice.mjs'

const row = (term, first = '1') => term + ' ' + first + ' 0'.repeat(299) + ' \n'

test('cut on a full source row, keep the first normalized spelling and validate the host parser', async () => {
  const prefix = Buffer.from('5 300\n' + row('天气') + row('Ａ', '2e-4') + row('a') + row('\u200B'))
  async function* chunks() {
    yield prefix.subarray(0, 7)
    yield prefix.subarray(7, 81)
    yield Buffer.concat([prefix.subarray(81), Buffer.from('incomplete suffix')])
    throw Error('must stop after reaching the requested row count')
  }
  const result = await slicePrefix(chunks(), 4)
  assert.equal(result.prefixBytes, prefix.length)
  assert.equal(result.prefixSha256, sha(prefix))
  assert.deepEqual(result.skipped, { duplicate: 1, incompatibleTerm: 1, sizeLimit: 0 })
  assert.equal(result.rows, 2)
  assert.ok(result.data.toString().startsWith('2 300\n天气 '))
  const model = loadWordVectors(result.data.toString(), () => true)
  assert.equal(model.id, 'word2vec/1/' + result.sha256)
  assert.equal(model.embed('天气').length, 300)
  assert.equal(model.embed('a')[0], 1)
  assert.deepEqual(model.embed('未知'), [])
})

test('reject bad encoding, nonnumeric, nonfinite, zero, missing and oversize rows', async () => {
  for (const invalid of ['NaN', '1e9999', '0', '1.2.3', '1px']) {
    await assert.rejects(slicePrefix([Buffer.from('1 300\n' + row('词', invalid))], 1), /Bad vector/)
  }
  await assert.rejects(slicePrefix([Buffer.from('1 300\n词 1 2\n')], 1), /Bad vector/)
  await assert.rejects(slicePrefix([Buffer.from('1 300\n'), Buffer.from([0xff, 10])], 1), /utf-8/i)
  await assert.rejects(slicePrefix([Buffer.from('1 300\n词')], 1), /ended/)
  await assert.rejects(slicePrefix([Buffer.from('1 300\n'), Buffer.alloc(10241)], 1), /Oversized/)
  await assert.rejects(slicePrefix([Buffer.from('1 301\n')], 1), /header/)
  await assert.rejects(slicePrefix([], maxRows + 1), /limit/)
})
