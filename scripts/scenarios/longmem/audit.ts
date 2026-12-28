import assert from 'node:assert/strict'
import { join } from 'node:path'
import { embed } from '../../../src/host/embeddings.ts'
import { rankHybrid, type RankHit } from '../../../src/harness/rag/index.ts'
import { writeNew } from '../../review/bridge.ts'
import { reports, sha256 } from './data.ts'
import type { Trace } from './engine.ts'
import { planFor, read } from './run.ts'
import { verify } from './verify.ts'

// Post-hoc rank inspection only. Counterfactual lists must never be sent for
// answers or merged with the recorded top-k result.
export async function inspect(tag: string) {
  const proof = await verify(tag)
  const { cases, k } = planFor(JSON.parse(read(join(reports, tag, 'plan.json')).toString()).k)
  const rankings = cases.map(({ input, key }, index) => {
    const slot = 'q' + (index + 1)
    const { trace }: { trace: Trace } = JSON.parse(read(join(reports, tag, slot + '.json')).toString('utf8'))
    const encodableWords = input.question.split(/\s+/u).filter(word => embed(word).length > 0).length
    const memory = input.turns.map(({ key, date, role, content }, i) => {
      const { id, sha256: digest } = trace.writes[i]
      const body = role + '\n' + content.trimEnd()
      const text = '[' + date + '] ' + body
      assert.equal(sha256(text), digest)
      return { key, id, text: text + ' general', withoutDate: body + ' general' }
    })
    const references = new Map(memory.map(m => [m.id, m.key]))
    const actual = rankHybrid(memory, input.question, { embed })
    const lexical = rankHybrid(memory, input.question)
    const undated = rankHybrid(memory.map(m => ({ id: m.id, text: m.withoutDate })), input.question, { embed })
    assert.deepEqual(actual.slice(0, k).map(({ id, ...scores }, i) => ({
      rank: i + 1, key: references.get(id), ...scores,
    })), trace.top)
    assert.deepEqual(lexical.slice(0, k).map(hit => references.get(hit.id)), trace.bm25Only)
    const rankOf = (hits: RankHit[], token: string) => hits.findIndex(hit => references.get(hit.id) === token) + 1 || null
    return {
      slot, turns: memory.length, encodableWords,
      nonzeroCosine: actual.filter(h => h.cosine > 0).length,
      nonzeroCosineWithoutDates: undated.filter(h => h.cosine > 0).length,
      evidence: key.evidence.map(token => ({
        token, actual: rankOf(actual, token), lexical: rankOf(lexical, token),
        withoutDates: rankOf(undated, token),
      })),
    }
  })
  return { proof, rankings }
}

if (import.meta.main) {
  const tag = process.argv[2]
  const audit = await inspect(tag)
  if (process.argv[3] === '--save') writeNew(join(reports, tag, 'rank-audit.json'), audit)
  console.log(JSON.stringify(audit, null, 2))
}
