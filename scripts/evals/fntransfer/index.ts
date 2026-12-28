import { sample as original, type Key, type Question } from '../bfcl/index.ts'
import { buildCase, sample as mixed } from '../callmix/index.ts'
import { files, groups, readData } from '../callmix/source.ts'
import type { EvalCase } from '../types.ts'

// Frozen in delivery order. Only the host sees BFCL IDs and reference calls.
export const sample = Object.freeze([
  'multiple_18', 'parallel_multiple_100', 'irrelevance_8',
  'parallel_6', 'multiple_19', 'parallel_multiple_101',
])

export function cases(): EvalCase[] {
  const seen = new Set([...original, ...mixed])
  const records = new Map(files.map(file => [file, readData(file)]))
  return sample.map((id, index) => {
    if (seen.has(id)) throw new Error(`Repeated BFCL sample: ${id}`)
    seen.add(id)
    const split = id.lastIndexOf('_')
    const group = groups[id.slice(0, split) as keyof typeof groups]
    const line = Number(id.slice(split + 1))
    const row: Question = JSON.parse(records.get(group.questions)![line])
    const key: Key | null = 'answers' in group ? JSON.parse(records.get(group.answers)![line]) : null
    if (row.id !== id) throw new Error(`BFCL sample ID mismatch: ${id}`)
    return { ...buildCase(index + 1, row, key), id: 'fntransfer-' + String(index + 1).padStart(2, '0') }
  })
}
