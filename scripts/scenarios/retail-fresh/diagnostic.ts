import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import { type Round } from './dialogue.ts'
import { load, digest, read, root, type Example } from './source.ts'

// Independent attribution of a negative lookup, never used to modify the registered score.
export function expectedMiss(example: Example, rounds: Round[]) {
  const { task, shop } = example
  const [first, fallback] = rounds[0].log
  const [a, b] = task.evaluation_criteria.actions
  return first?.name === 'find_user_id_by_email' && fallback?.name === 'find_user_id_by_name_zip' &&
    a?.name === first.name && b?.name === fallback.name && same(a.arguments, first.args) && same(b.arguments, fallback.args) &&
    typeof first.args.email === 'string' && task.user_scenario.instructions.known_info.includes(first.args.email) &&
    first.args.email.toLowerCase() !== shop.user.email.toLowerCase() &&
    same(first.output, { error: 'Customer not found.' }) && fallback.output === shop.user.user_id &&
    rounds[0].result.trace.slice(0, 2).every(c => c.status === 'succeeded' && !!c.receipt)
}

if (import.meta.main) {
  const { examples } = load()
  const audit = read(join(root, 'audit.json'))
  assert.match(audit.name, /^retailtransfer-[a-zA-Z0-9]{6}$/)
  const dir = join(root, 'artifacts', 'evals', audit.name)
  const errors = [], cases = []
  const legacyPositions = new Set<string>()
  for (const [i, example] of examples.entries()) {
    const prefix = String(i + 1).padStart(4, '0')
    const saved = read(join(dir, 'results', prefix + '.json'))
    const rounds: Round[] = saved.rounds
    assert.equal(digest(JSON.stringify(rounds)), audit.audit[i].transcriptHash)
    const checks = saved.outcome.checks
    const businessMatches = checks.actions && checks.state && checks.readback && checks.confirmation && checks.revoked
    const id = example.task.id
    for (const [j, round] of rounds.entries()) {
      for (const [k, call] of round.log.entries()) {
        assert.equal(round.result.turns, round.log.length + 1)
        legacyPositions.add(prefix + ':' + (k + 1))
        if (!call.output || typeof call.output !== 'object' || !('error' in call.output)) continue
        const expected = j === 0 && k === 0 && expectedMiss(example, rounds)
        errors.push({ id, customerTurn: j + 1, name: call.name, error: call.output.error, expected,
          ...(expected && { provided: call.args.email, stored: example.shop.user.email,
            fallback: rounds[0].log[1].name, recovered: true }) })
      }
    }
    cases.push({ id, registeredPass: saved.row.passed, failed: saved.row.failed, businessMatches })
  }
  const old = read(join(root, '../retail-challenge/audit.json'))
  assert.match(old.name, /^retailtransfer-[a-zA-Z0-9]{6}$/)
  const previous = new Set<string>()
  for (const [i] of old.audit.entries()) {
    const file = String(i + 1).padStart(4, '0') + '.json'
    const rows: Round[] = read(join(root, '../retail-challenge/artifacts/evals', old.name, 'results', file)).rounds
    for (const call of rows.flatMap(r => r.result.trace)) if (call.receipt) previous.add(call.receipt)
  }
  assert.equal(previous.size, old.totals.distinctReceiptIds)
  const reusedFromEarlier = audit.ledger.filter((row: {receipt: string}) => previous.has(row.receipt)).length
  const report = { postHocOnly: true, cases, errors, matchedBusinessCases: cases.filter(c => c.businessMatches).length,
    previousDistinctReceipts: previous.size, reusedFromEarlier, sameTurnPositionsWithoutTurnId: legacyPositions.size,
    hypotheticalDuplicatesWithoutTurnId: audit.totals.calls - legacyPositions.size }
  const output = join(root, 'diagnostic.json')
  if (process.argv[2] === '--save') writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  else if (existsSync(output)) assert.deepEqual(report, read(output))
  console.log(report)
}
