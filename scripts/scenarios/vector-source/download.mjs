import { mkdirSync, existsSync, writeFileSync } from 'node:fs'
import { get } from 'node:https'
import { resolve } from 'node:path'
import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { slicePrefix } from './slice.mjs'

const out = resolve(import.meta.dirname, '../../../artifacts/vector-source')
const sources = [
  {
    url: 'https://dl.fbaipublicfiles.com/fasttext/vectors-wiki/wiki.zh.vec',
    reference: 'https://fasttext.cc/docs/en/pretrained-vectors.html',
    revision: 'wiki.zh.vec (Wikipedia, skip-gram, 300d)',
  },
  {
    url: 'https://dl.fbaipublicfiles.com/fasttext/vectors-crawl/cc.zh.300.vec.gz',
    reference: 'https://fasttext.cc/docs/en/crawl-vectors.html',
    revision: 'cc.zh.300.vec.gz (Common Crawl + Wikipedia, CBOW, 300d)',
  },
]
if (process.argv[2] !== '--fetch') throw Error('Explicit --fetch required')
if (['model.vec', 'source.json'].some(file => existsSync(resolve(out, file)))) {
  throw Error('Existing subset found. Use check.mjs to verify it offline.')
}

// Shared across both sources. Leave space for transport buffering.
const budget = 71 * 1024 ** 2
let received = 0
async function* bounded(response) {
  for await (const chunk of response) {
    received += chunk.length
    if (received > budget) throw Error('Transfer budget exhausted')
    yield chunk
  }
}

async function request(source) {
  const response = await new Promise((done, fail) => {
    const req = get(source.url, {
      headers: { 'Accept-Encoding': 'identity', Range: 'bytes=0-' + (budget - received - 1) },
      signal: AbortSignal.timeout(150_000),
      agent: false,
    }, done)
    req.setTimeout(25_000, () => req.destroy(Error('Response timeout')))
    req.once('error', fail)
  })
  const { headers, statusCode } = response
  let stream
  try {
    if (![200, 206].includes(statusCode)) throw Error('HTTP ' + statusCode)
    if (statusCode === 206 && !/^bytes 0-\d+\/\d+$/.test(headers['content-range'] ?? '')) {
      throw Error('Unexpected response range')
    }
    if ((headers['content-encoding'] ?? 'identity') !== 'identity') throw Error('Unexpected transport encoding')
    stream = Readable.from(bounded(response), { objectMode: false })
    const decoded = source.url.endsWith('.gz') ? stream.pipe(createGunzip()) : stream
    if (stream !== decoded) stream.once('error', error => decoded.destroy(error))
    const result = await slicePrefix(decoded)
    return {
      ...source, sourceEtag: headers.etag, lastModified: headers['last-modified'],
      sourceBytes: headers['content-range']?.split('/')[1] ?? headers['content-length'],
      statusCode, ...result,
    }
  } finally {
    stream?.destroy()
    response.destroy()
  }
}

const attempts = []
let subset
for (const source of sources) {
  const before = received
  try {
    subset = await request(source)
    break
  } catch (error) {
    attempts.push({ url: source.url, error: error.message, bytes: received - before })
    console.error(source.revision, error.message)
    if (received >= budget) break
  }
}
if (!subset) throw Error('No valid subset obtained. Received bytes: ' + received)
const { data, ...metadata } = subset
const manifest = {
  author: 'fastText', license: 'CC BY-SA 3.0', licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/',
  changes: 'Frequency prefix only. Remove trailing spaces and incompatible or duplicate NFKC lowercase terms. Rewrite header.',
  fetchedAt: new Date().toISOString(), node: process.version, icu: process.versions.icu,
  attempts, received, ...metadata,
}
mkdirSync(out, { recursive: true })
writeFileSync(resolve(out, 'model.vec'), data, { flag: 'wx' })
writeFileSync(resolve(out, 'source.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
console.log(manifest)
