import { harnessFunction } from '../parts/index.ts'

export interface MemoryHit { id: string, text: string, pinned: boolean, recordedAt: number }

function builtinOrderMemoryHits(hits: readonly MemoryHit[], query: string, mode: 'scan' | 'priority'): string[] {
  const fixed = (row: MemoryHit) => row.text === query || row.id === query || row.pinned
  const rows = mode === 'scan' ? hits : hits.toSorted((a, b) =>
    Number(fixed(b)) - Number(fixed(a)) || (fixed(a) ? 0 : b.recordedAt - a.recordedAt))
  return rows.map(row => row.id)
}

export const orderMemoryHits = harnessFunction('orderMemoryHits', builtinOrderMemoryHits, import.meta.url)
