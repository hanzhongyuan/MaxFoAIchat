import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { cacheFile, keys, selectSamples, verifiedSamples } from '../scripts/evals/ifeval/data.ts'
import { cases } from '../scripts/evals/ifeval/index.ts'
import { strictScore } from '../scripts/evals/ifeval/score.ts'

type Rule = [string, Record<string, unknown>?]

// Synthetic boundary probes only. Real prompts always come from the pinned data file.
function grade(answer: string, ...rules: Rule[]) {
  return strictScore({
    key: 0, prompt: '',
    instruction_id_list: rules.map(([id]) => id),
    kwargs: rules.map(([, params]) => params ?? {})
  }, answer)
}

test('IFEval strict rejects whitespace, unsupported rules and invalid data', () => {
  assert.equal(grade(' \n\x1c', ['punctuation:no_comma']).passed, false)
  assert.equal(grade('a，b', ['punctuation:no_comma']).passed, true)
  assert.equal(grade('a,b', ['punctuation:no_comma']).passed, false)
  assert.throws(() => grade('x', ['unknown']), /未实现/)
  assert.throws(() => grade('x'), /不匹配/)
  assert.throws(() => verifiedSamples('{}\n'), /SHA-256/)
  assert.throws(() => selectSamples('{}\n'), /541/)
})

test('IFEval retains both limits on one keyword and counts non-overlapping substrings', () => {
  const lower: Rule = ['keywords:frequency', { keyword: 'ab', relation: 'at least', frequency: 2 }]
  const upper: Rule = ['keywords:frequency', { keyword: 'ab', relation: 'less than', frequency: 3 }]
  const required: Rule = ['keywords:existence', { keywords: ['is', 'ok'] }]
  assert.equal(grade('ab this OK', lower, upper, required).passed, false)
  assert.equal(grade('ABab THİS ok', lower, upper, required).passed, true)
  assert.equal(grade('abAB', lower, upper, required).passed, false)
  const result = grade('abABab this ok', lower, upper, required)
  assert.equal(result.passed, false)
  assert.deepEqual(result.details?.checks, [
    { id: lower[0], params: lower[1], passed: true, actual: 3 },
    { id: upper[0], params: upper[1], passed: false, actual: 3 },
    { id: required[0], params: required[1], passed: true }
  ])
})

test('IFEval handles marker lines, Unicode word counts and strict length bounds', () => {
  const two: Rule = ['detectable_format:number_bullet_lists', { num_bullets: 2 }]
  const limit: Rule = ['length_constraints:number_words', { relation: 'less than', num_words: 4 }]
  assert.equal(grade('* one\n  -two\n**bold**', two, limit).passed, true)
  assert.equal(grade('* one\n  -two\n**bold**\n四', two, limit).passed, false)
  assert.equal(grade('* one\n* two\n- three', two).passed, false)
  assert.equal(grade('*\n* a\n- b', two).passed, true)
  assert.equal(grade('café x_y 123', limit).passed, true)
  assert.equal(grade('café x-y 123', limit).passed, false)
})

test('IFEval preserves upstream quotation, postscript and ending conventions', () => {
  const quote: Rule = ['startend:quotation']
  const end: Rule = ['startend:end_checker', { end_phrase: 'The end.' }]
  const ps: Rule = ['detectable_content:postscript', { postscript_marker: 'P.P.S' }]
  assert.equal(grade('  "p. p. s note\nTHE END." \n', quote, ps, end).passed, true)
  assert.equal(grade('"', quote).passed, false)
  assert.equal(grade('“hello”', quote).passed, false)
  assert.equal(grade('P.S. note', ps).passed, false)
  assert.equal(grade('The end.\nThanks', end).passed, false)
})

test('IFEval distinguishes two responses and ignores empty Markdown emphasis', () => {
  const parts: Rule = ['combination:two_responses']
  const marks: Rule = ['detectable_format:number_highlighted_sections', { num_highlights: 2 }]
  assert.equal(grade('******a******b******', parts).passed, true)
  assert.equal(grade('a****** a ', parts).passed, false)
  assert.equal(grade('a************b', parts).passed, false)
  assert.equal(grade('*first* **second**', marks).passed, true)
  assert.equal(grade('*first* ** ** *a\nb*', marks).passed, false)
})

test('IFEval cache yields eight isolated original prompts and 19 strict checks', {
  skip: !existsSync(cacheFile) && '可运行 node scripts/evals/ifeval/download.ts 后复核真实样本'
}, async () => {
  const raw = readFileSync(cacheFile, 'utf8')
  const samples = verifiedSamples(raw)
  assert.throws(() => verifiedSamples(raw + '\n'), /SHA-256/)
  const loaded = await cases()
  assert.deepEqual(loaded.map(item => item.id), keys.map(key => 'ifeval-' + key))
  assert.deepEqual(loaded.map(item => item.prompt), samples.map(sample => sample.prompt))
  let total = 0
  for (const [i, item] of loaded.entries()) {
    const result = await item.score(' ', [])
    assert.equal(result.passed, false)
    const checks = result.details?.checks as { id: string, passed: boolean }[]
    assert.deepEqual(checks.map(check => check.id), samples[i].instruction_id_list)
    assert.ok(checks.length > 1 && checks.every(check => !check.passed))
    total += checks.length
  }
  assert.equal(total, 19)
  loaded[0].prompt = 'mutated'
  assert.equal((await cases())[0].prompt, samples[0].prompt)
})
