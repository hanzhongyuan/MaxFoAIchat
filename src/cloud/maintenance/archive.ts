import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import type { FileHandle } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { readAdminIds } from '../server/maintenance.ts'
import { hash } from '../files/blobs.ts'
import { snapshot, type Row } from './store.ts'
import { ObjectIndex, readObject } from './objects.ts'
import { maxRecord, type Config, type Info, type Report, type Totals, type Details } from './types.ts'
import * as format from './format.ts'

export interface Checked {
  details: Details
  info: Info
  rowDigest: string
}

function requireValid(value: unknown): asserts value {
  if (!value) throw new Error('CORRUPT_PACKAGE')
}
function parse(bytes: Buffer) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw new Error('CORRUPT_PACKAGE') }
}
function checkInfo(meta: Info) {
  requireValid(meta && meta.version === 1 && ['sqlite', 'postgres'].includes(meta.database) &&
    typeof meta.migrate === 'boolean' && typeof meta.createdAt === 'string' &&
    Number.isFinite(Date.parse(meta.createdAt)) && new Date(meta.createdAt).toISOString() === meta.createdAt &&
    typeof meta.id === 'string' && /^[a-f0-9-]{36}$/.test(meta.id) &&
    Array.isArray(meta.adminIds) && meta.adminIds.every(id => typeof id === 'string' &&
      id.length > 0 && id.length <= 256 && !/[\p{Cc},]/u.test(id)))
}

class Catalog {
  readonly index = new ObjectIndex()
  readonly totals: Totals = { rows: 0, accounts: 0, files: 0, blocks: 0, objectBytes: 0 }
  readonly ledger = createHash('sha256')
  add(row: Row) {
    this.index.add(row)
    const line = JSON.stringify(row)
    this.ledger.update(line).update('\n')
    if (row[0] === '"cloud.auth.accounts"') this.totals.accounts++
    if (row[0] === '"cloud.files.objects"') this.totals.files++
    this.totals.rows++
    return line
  }
  block(bytes: number) {
    this.totals.blocks++
    this.totals.objectBytes += bytes
  }
  footer() { return { ...this.totals, rowDigest: this.ledger.digest('hex') } }
}

export async function pack(config: Config, handle: FileHandle, passphrase: string, migrate: boolean, report: Report) {
  const stream = await format.writer(handle, passphrase)
  try {
    const info: Info = {
      id: randomUUID(), version: 1, createdAt: new Date().toISOString(), migrate,
      database: config.postgres === undefined ? 'sqlite' : 'postgres',
      adminIds: readAdminIds(config.root, config.adminIds?.join(',')),
    }
    checkInfo(info)
    const header = Buffer.from(JSON.stringify(info))
    if (header.length > 1024 * 1024) throw new Error('RECORD_TOO_LARGE')
    await stream.record(format.info, header)
    const catalog = new Catalog()
    const { totals } = catalog
    // Database values are already encoded JSON strings. Pack the exact SQL text,
    // including the original ordering used for conversation and control history.
    await snapshot(config, async rows => {
      let batch: string[] = [], bytes = 2
      const flush = async () => {
        if (!batch.length) return
        const source = Buffer.from('[' + batch.join(',') + ']')
        if (source.length > maxRecord) throw new Error('RECORD_TOO_LARGE')
        await stream.record(format.rows, deflateRawSync(source, { level: 2 }))
        batch = []
        bytes = 2
        report({ phase: 'reading', rows: totals.rows, blocks: 0, bytes: stream.size })
      }
      for await (const row of rows) {
        // A migrated server has a new verification key. Omit transient codes,
        // tickets and cooldowns before calculating the portable ledger.
        if (row[0] === '"cloud.auth.email.challenges"') continue
        const line = catalog.add(row)
        const size = Buffer.byteLength(line) + 1
        if (bytes + size > 1024 * 1024 || batch.length >= 1024) await flush()
        batch.push(line)
        bytes += size
      }
      await flush()
    })
    // Disk blocks are immutable. Only the rows in the transaction can designate
    // blocks, so a failed write or later upload cannot enter this snapshot.
    for (const block of catalog.index.blocks()) {
      const data = await readObject(join(config.root, 'objects'), block)
      await stream.record(format.object, data)
      catalog.block(data.length)
      report({ phase: 'packing', rows: totals.rows, blocks: totals.blocks, bytes: stream.size })
    }
    await stream.record(format.end, Buffer.from(JSON.stringify(catalog.footer())))
    await handle.sync()
    return { size: stream.size, sha256: stream.digest() }
  } finally { stream.dispose() }
}

export interface Sink {
  rows: (batch: Row[]) => Promise<void>
  object: (name: string, bytes: Buffer) => Promise<void>
}
function unpackRows(compressed: Buffer): Row[] {
  try {
    const rows = parse(inflateRawSync(compressed, { maxOutputLength: maxRecord }))
    requireValid(Array.isArray(rows) && rows.length && rows.length <= 1024)
    for (const row of rows) {
      requireValid(Array.isArray(row) && row.length === 3 && row.every(v => typeof v === 'string' && v.isWellFormed()))
      for (const field of [row[0], row[1]]) {
        const key = JSON.parse(field)
        requireValid(typeof key === 'string' && JSON.stringify(key) === field)
      }
      JSON.parse(row[2])
    }
    return rows
  } catch { throw new Error('CORRUPT_PACKAGE') }
}

/** The receiver never interprets a path from the archive. It derives block
 * names exclusively from the validated file index, in the sender's order. */
export async function unpack(handle: FileHandle, size: number, file: string, passphrase: string, report: Report,
  sink?: Sink): Promise<Checked> {
  const catalog = new Catalog()
  const { totals } = catalog
  let info: Info | undefined
  let blocks: ReturnType<ObjectIndex['blocks']> | undefined
  for await (const frame of format.records(handle, size, passphrase)) {
    const { kind, data, position } = frame
    if (!info) {
      requireValid(kind === format.info)
      info = parse(data) as Info
      checkInfo(info)
    } else if (kind === format.rows) {
      requireValid(!blocks)
      const batch = unpackRows(data)
      for (const row of batch) catalog.add(row)
      await sink?.rows(batch)
    } else if (kind === format.object) {
      blocks ??= catalog.index.blocks()
      const block = blocks.next()
      requireValid(!block.done && data.length === block.value.bytes && hash(data) === block.value.sha256)
      await sink?.object(block.value.name, data)
      catalog.block(data.length)
    } else {
      requireValid(kind === format.end && frame.sha256 && (blocks ?? catalog.index.blocks()).next().done)
      const footer = catalog.footer()
      requireValid(isDeepStrictEqual(footer, parse(data)))
      return {
        info, rowDigest: footer.rowDigest,
        details: {
          file, size, sha256: frame.sha256, createdAt: info.createdAt, database: info.database,
          migrate: info.migrate, administrators: info.adminIds.length, ...totals,
        },
      }
    }
    report({ phase: sink ? 'restoring' : 'verifying', rows: totals.rows, blocks: totals.blocks,
      bytes: position, total: size })
  }
  throw new Error('CORRUPT_PACKAGE')
}

/** Read the committed target, so an apparently successful import is not enough. */
export async function verifyTarget(config: Config, expected: Checked, folder: string, report: Report) {
  const catalog = new Catalog()
  const { totals } = catalog
  await snapshot(config, async rows => {
    for await (const row of rows) {
      catalog.add(row)
      if (totals.rows % 512 === 0) report({ phase: 'checking', rows: totals.rows, blocks: 0, bytes: 0 })
    }
  })
  for (const block of catalog.index.blocks()) {
    await readObject(folder, block)
    catalog.block(block.bytes)
    report({ phase: 'checking', rows: totals.rows, blocks: totals.blocks,
      bytes: totals.objectBytes, total: expected.details.objectBytes })
  }
  const check = catalog.footer()
  if (check.rowDigest !== expected.rowDigest || check.rows !== expected.details.rows ||
      check.blocks !== expected.details.blocks || check.objectBytes !== expected.details.objectBytes) {
    throw new Error('STORE_MISMATCH')
  }
}
