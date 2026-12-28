import { createHash } from 'node:crypto'

export const maxRows = 20_000
export const maxBytes = 64 * 1024 ** 2
export const sha = data => createHash('sha256').update(data).digest('hex')
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/

/** Keep the first spelling when multiple source tokens map to the same host key. */
export async function slicePrefix(chunks, limit = maxRows) {
  if (!Number.isInteger(limit) || limit < 1 || limit > maxRows) throw Error('Invalid row limit')
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const hash = createHash('sha256')
  const keys = new Set()
  const body = []
  const skipped = { duplicate: 0, incompatibleTerm: 0, sizeLimit: 0 }
  let pending = Buffer.alloc(0), sourceRows = 0, read = 0, bytes = 0, prefixBytes = 0
  for await (const chunk of chunks) {
    const block = Buffer.concat([pending, chunk])
    let start = 0
    for (;;) {
      const next = block.indexOf(10, start)
      if (next < 0) break
      if (next - start > 10_240) throw Error('Oversized row')
      const row = block.subarray(start, next + 1)
      start = next + 1
      hash.update(row)
      prefixBytes += row.length
      const line = decoder.decode(row).trimEnd()
      if (!sourceRows) {
        if (!/^[1-9]\d{0,8} +300$/.test(line)) throw Error('Unexpected fastText header')
        sourceRows = Number(line.split(' ')[0])
        if (sourceRows < limit) throw Error('Unexpected vocabulary size')
        continue
      }
      read++
      const [term, ...parts] = line.split(/ +/)
      if (parts.length !== 300 || parts.some(v => !numeric.test(v) || !Number.isFinite(Number(v)))
        || !parts.some(v => Number(v) !== 0)) throw Error('Bad vector at row ' + read)
      const key = term.normalize('NFKC').toLowerCase()
      const encoded = Buffer.from(line + '\n')
      if (!key || key.length > 128 || /[\s\p{C}]/u.test(key) || line.length > 256 + 300 * 32) {
        skipped.incompatibleTerm++
      } else if (keys.has(key)) {
        skipped.duplicate++
      } else if (bytes + encoded.length + 10 > maxBytes) {
        skipped.sizeLimit++
      } else {
        keys.add(key)
        bytes += encoded.length
        body.push(encoded)
      }
      if (read === limit || skipped.sizeLimit) {
        if (!body.length) throw Error('Empty vocabulary')
        const data = Buffer.concat([Buffer.from(body.length + ' 300\n'), ...body])
        return {
          data, sourceRows, prefixRows: read, prefixBytes, prefixSha256: hash.digest('hex'),
          skipped, rows: body.length, bytes: data.length, sha256: sha(data),
        }
      }
    }
    pending = block.subarray(start)
    if (pending.length > 10_240) throw Error('Oversized unfinished row')
  }
  throw Error('Source ended before the requested prefix')
}
