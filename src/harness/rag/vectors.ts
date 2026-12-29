import { harnessFunction } from '../parts/index.ts'
import { createHash } from 'node:crypto'
import type { LocalEncoder } from './search.ts'
import { unitVector } from './rank.ts'

/**
 * Import an explicitly provided, local word2vec text table ("rows dimensions" header).
 * Mean pooling is a small offline encoder. OOV text produces no vector, never a
 * pseudo-vector synthesized from a string hash. No files or network are opened here.
 */
function builtinLoadWordVectors(data: string, allow: LocalEncoder['allow']): LocalEncoder {
  const source = data.trim()
  const first = source.indexOf('\n')
  if (first < 1 || first > 64) throw new TypeError('Missing vector table header')
  const header = source.slice(0, first).trim()
  if (!/^\d+\s+\d+$/.test(header)) throw new TypeError('Missing vector table header')
  const [count, dimensions] = header.split(/\s+/).map(Number)
  if (!count || count > 500_000 || dimensions < 1 || dimensions > 4096) {
    throw new TypeError('Invalid vector table shape')
  }
  const vocabulary = new Map<string, Float32Array>()
  let longest = 0
  // Avoid splitting an entire large input before its header and row sizes are checked.
  let start = first + 1
  while (start < source.length) {
    let end = source.indexOf('\n', start)
    if (end === -1) end = source.length
    if (vocabulary.size >= count || end - start > 256 + dimensions * 32) {
      throw new TypeError('Invalid vector row size')
    }
    const [raw, ...values] = source.slice(start, end).trim().split(/\s+/, dimensions + 2)
    start = end + 1
    const term = raw.normalize('NFKC').toLowerCase()
    if (term.length > 128 || values.length !== dimensions ||
      !values.every(value => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(value))) {
      throw new TypeError('Invalid vector row')
    }
    const direction = unitVector(values.map(Number))
    if (!term || vocabulary.has(term) || direction?.length !== dimensions) {
      throw new TypeError('Invalid or duplicate word vector')
    }
    vocabulary.set(term, Float32Array.from(direction))
    if (/^\p{Script=Han}+$/u.test(term)) longest = Math.max(longest, term.length)
  }
  if (vocabulary.size !== count) throw new TypeError('Incomplete vector table')

  const embed = (text: string) => {
    const sum = Array<number>(dimensions).fill(0)
    const normalized = text.normalize('NFKC').toLowerCase()
    const add = (term: string) => {
      const vector = vocabulary.get(term)
      if (!vector) return false
      for (let i = 0; i < dimensions; i++) sum[i] += vector[i]
      return true
    }
    // Use longest known terms within Han sequences, preserving complete Latin identifiers.
    for (const [token] of normalized.matchAll(/\p{Script=Han}+|\P{Script=Han}+/gu)) {
      if (!/^\p{Script=Han}/u.test(token)) {
        for (const term of token.match(/[\p{L}\p{N}]+(?:[._:/-][\p{L}\p{N}]+)*/gu) ?? []) add(term)
        continue
      }
      if (!longest || add(token)) continue
      for (let i = 0; i < token.length;) {
        let end = Math.min(token.length, i + longest)
        while (end > i && !add(token.slice(i, end))) end--
        i = end > i ? end : i + 1
      }
    }
    return unitVector(sum) ?? []
  }
  const id = 'word2vec/1/' + createHash('sha256').update(data).digest('hex')
  return Object.freeze({ id, dimensions, allow, embed })
}

export const loadWordVectors = harnessFunction('loadWordVectors', builtinLoadWordVectors, import.meta.url)
