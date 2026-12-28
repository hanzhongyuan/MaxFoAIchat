import { cases as previous, outputCase } from '../coding/index.ts'
import { loadLines } from '../coding/source.ts'
import type { EvalCase } from '../types.ts'

// Zero-based source rows. Reproduce the selection in tests/eval-codetransfer.test.ts.
export const sample = Object.freeze([444, 112, 129, 113, 671, 640, 545, 167])

export function cases(): EvalCase[] {
  const lines = loadLines()
  const seen = new Set(previous().map(item => item.id))
  return sample.map((index, position) => {
    const row: Parameters<typeof outputCase>[0] = JSON.parse(lines[index])
    if (row.id !== 'sample_' + index || seen.has(row.id)) throw new Error('CRUXEval 题号不匹配或与已选题重复')
    seen.add(row.id)
    return { ...outputCase(row), id: 'codetransfer-' + String(position + 1).padStart(2, '0') }
  })
}
