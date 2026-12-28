import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { sha256 } from '../longmem/data.ts'
import { holdout } from './holdout.ts'

const out = resolve(import.meta.dirname, '../../../artifacts/retrieval-pressure')
const bytes = (name: string) => readFileSync(resolve(out, name))
const read = (name: string) => JSON.parse(bytes(name).toString('utf8'))

test('Frozen baseline and unscored holdout plan have not been replaced', () => {
  const hashes = {
    'summary.json': 'aec517fa8c2bfb2a30c0af9833cc1a9e1a16ef50617af38606a367af378053ba',
    'summary.md': '09ffd56cdec4760a7d592a1d82c29800e5a78ea918f7a2ec39dde7f3e4046952',
    'rank-audit.json': '5ce962c33c359d92b795e165e13fd7188944e52fb17374abb54d21025751511a',
    'holdout-commitment.json': 'ef2c510f3166ef3d617166b51cdb51820147da798003a435849b4043010db4a6',
  }
  for (const [name, expected] of Object.entries(hashes)) assert.equal(sha256(bytes(name)), expected)
})

test('All groups obey cutoff, coverage and paired-count invariants', () => {
  const summary = read('summary.json')
  const audit = read('rank-audit.json')
  assert.equal(summary.lookupChecks, 3 * summary.selection.selected)
  for (const suite of ['native', 'pressure']) {
    const data = summary[suite]
    for (const tag of Object.keys(data)) {
      const group = data[tag]
      const ref = group.snapshot
      assert(ref.gold === ref.hits && ref.complete === ref.n)
      for (const method of ['default', 'bm25', 'split', 'focused', 'matched']) {
        const levels = [group[method + '@10'], group[method + '@20'], group[method + '@all'], ref]
        for (const [i, cut] of [10, 20, 'all'].entries()) {
          const here = levels[i]
          const next = levels[i + 1]
          assert(here.n === ref.n && here.gold === ref.gold && here.complete <= here.any && here.any <= here.n)
          assert(here.meanTurns <= (typeof cut === 'number' ? cut : ref.meanTurns))
          for (const metric of ['complete', 'any', 'hits', 'macroRecall', 'meanTurns', 'meanChars', 'p95Chars']) {
            assert(here[metric] <= next[metric])
          }
          assert.equal(here.complete - group['default@' + cut].complete, here.gainedComplete - here.lostComplete)
          if (tag === 'fallback' && method === 'bm25') assert.deepEqual(here, group['default@' + cut])
        }
      }
    }
    for (const cut of [10, 20]) {
      const a = audit[suite][cut]
      assert.equal(data.all['bm25@' + cut].hits - a.evidenceDropped + a.evidenceGained, data.all['default@' + cut].hits)
    }
  }
})

test('Holdout order is reproducible with no answer fields or calls to ranking', () => {
  const { sample, commitment } = holdout()
  assert.deepEqual(commitment, read('holdout-commitment.json'))
  for (const c of sample) {
    assert(!('answer' in c.row) && !('answer_session_ids' in c.row))
    for (const s of [...c.parts, ...c.added]) {
      assert(s.date <= c.row.question_date && s.turns.every(t => !('has_answer' in t)))
    }
  }
})
