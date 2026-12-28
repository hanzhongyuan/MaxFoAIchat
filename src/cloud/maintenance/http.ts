import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { parseMailConfig, type MailConfig } from '../server/mail.ts'
import {
  configureMail, createBackup, getStatus, openDownload, restoreBackup, resumeServer, safeError, saveUpload, verifyBackup,
  type Config, type Progress,
} from './index.ts'

interface Job {
  id: string
  kind: 'backup' | 'verify' | 'restore' | 'resume' | 'upload' | 'mail'
  state: 'running' | 'done' | 'failed'
  progress?: Progress
  result?: object
  error?: string
}

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
])
const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; " +
  "script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'"

class RequestError extends Error {
  status: number
  constructor(status: number, code: string) {
    super(code)
    this.status = status
  }
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

function failureStatus(code: string) {
  if (code === 'NO_BACKUP') return 404
  if (code === 'BACKUP_BUSY') return 409
  if (code === 'DISK_FULL') return 507
  if (['INVALID_NAME', 'EMPTY_UPLOAD', 'BAD_PACKAGE'].includes(code)) return 400
  return 500
}

function authenticate(value: string | undefined, token: Buffer) {
  const actual = Buffer.from(value ?? '')
  if (actual.length !== token.length || !timingSafeEqual(actual, token)) throw new RequestError(401, 'UNAUTHORIZED')
}

async function readText(req: IncomingMessage, type: string, limit: number) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== type || req.headers['content-encoding']) {
    throw new RequestError(415, 'UNSUPPORTED_TYPE')
  }
  if (Number(req.headers['content-length']) > limit) throw new RequestError(413, 'TOO_LARGE')
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) throw new RequestError(413, 'TOO_LARGE')
    parts.push(chunk)
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)) }
  catch { throw new RequestError(400, 'INVALID_REQUEST') }
}

async function input(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readText(req, 'application/json', 16 * 1024)
  try {
    const data = JSON.parse(text)
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch { /* Never forward JSON parser diagnostics containing the passphrase. */ }
  throw new RequestError(400, 'INVALID_REQUEST')
}

async function download(config: Config, file: string, res: ServerResponse) {
  const { handle, size } = await openDownload(config, file)
  try {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream', 'Content-Length': size,
      'Content-Disposition': 'attachment; filename="' + file + '"',
    })
    await pipeline(handle.createReadStream({ autoClose: false }), res)
  } finally { await handle.close() }
}

export async function listenMaintenance(config: Config, options: { host?: string, port?: number } = {}) {
  const host = options.host ?? '127.0.0.1'
  if (!['127.0.0.1', 'localhost', '0.0.0.0'].includes(host)) throw new Error('INVALID_HOST')
  const token = Buffer.from(randomBytes(32).toString('base64url'))
  let job: Job | null = null
  let pending: Promise<void> | undefined
  let closing: Promise<void> | undefined

  function requireIdle() {
    if (closing) throw new RequestError(503, 'SHUTTING_DOWN')
    if (job?.state === 'running') throw new RequestError(409, 'BACKUP_BUSY')
  }

  function launch(kind: Job['kind'], run: (report: (p: Progress) => void) => Promise<object | void>) {
    // Recheck after reading the body. Another request may have started or shutdown may have begun.
    requireIdle()
    const current: Job = { id: randomUUID(), kind, state: 'running' }
    job = current
    pending = Promise.resolve().then(() => run(p => { current.progress = p })).then(result => {
      if (result) current.result = result
      current.state = 'done'
    }, error => {
      current.error = safeError(error)
      current.state = 'failed'
    })
    return current
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    // With no-referrer, native form navigations can send an opaque Origin even on this site.
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', csp)
    if (closing) throw new RequestError(503, 'SHUTTING_DOWN')
    const { host, origin, authorization } = req.headers
    const site = req.headers['sec-fetch-site']
    if (req.headersDistinct.host?.length !== 1 || (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) ||
        (origin !== undefined && origin !== 'http://' + host) || (site && site !== 'none' && site !== 'same-origin')) {
      throw new RequestError(403, 'FORBIDDEN')
    }
    const path = req.url ?? ''
    const asset = assets.get(path)
    if (req.method === 'GET' && asset) {
      const data = await readFile(new URL('./public/' + asset[0], import.meta.url))
      res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8', 'Content-Length': data.length })
      return res.end(data)
    }
    if (!path.startsWith('/api/')) throw new RequestError(404, 'NOT_FOUND')
    // Native browser downloads cannot set Authorization. Keep the capability out of the URL.
    if (req.method === 'POST' && path === '/api/download') {
      if (!origin) throw new RequestError(403, 'FORBIDDEN')
      const form = new URLSearchParams(await readText(req, 'application/x-www-form-urlencoded', 2048))
      if (form.size !== 2 || !form.has('file') || !form.has('token')) throw new RequestError(400, 'INVALID_REQUEST')
      authenticate(form.get('token')!, token)
      return download(config, form.get('file')!, res)
    }
    if (req.headersDistinct.authorization?.length !== 1) throw new RequestError(401, 'UNAUTHORIZED')
    authenticate(/^Bearer (.+)$/i.exec(authorization ?? '')?.[1], token)
    if (req.method === 'GET' && path === '/api/status') {
      return json(res, 200, { ...await getStatus(config), job })
    }
    if (req.method === 'GET' && path.startsWith('/api/download?')) {
      const query = new URLSearchParams(path.slice('/api/download?'.length))
      if (query.size !== 1 || !query.has('file')) throw new RequestError(400, 'INVALID_REQUEST')
      return download(config, query.get('file')!, res)
    }
    if (req.method !== 'POST' || !['/api/backup', '/api/verify', '/api/restore', '/api/resume', '/api/upload', '/api/mail'].includes(path)) {
      throw new RequestError(404, 'NOT_FOUND')
    }
    requireIdle()
    if (path === '/api/mail') {
      if (!origin || req.headersDistinct.origin?.length !== 1) throw new RequestError(403, 'FORBIDDEN')
      const data = await input(req)
      let settings: MailConfig
      try { settings = parseMailConfig(data) }
      catch { throw new RequestError(400, 'CLOUD_MAIL_CONFIG_INVALID') }
      return json(res, 202, { job: launch('mail', () => configureMail(config, settings)) })
    }
    if (path === '/api/upload') {
      if (req.headers['content-encoding']) throw new RequestError(415, 'UNSUPPORTED_TYPE')
      const upload = launch('upload', async report => {
        const { file } = await saveUpload(config, req.iterator({ destroyOnReturn: false }), report)
        return { file }
      })
      await pending
      if (upload.error) throw new RequestError(failureStatus(upload.error), upload.error)
      return json(res, 200, upload.result)
    }
    const { passphrase, file, migrate, confirm, expectedSha256 } = await input(req)
    if ((path === '/api/restore' || path === '/api/resume') && confirm !== true) {
      throw new RequestError(400, 'CONFIRM_REQUIRED')
    }
    if (path === '/api/resume') return json(res, 202, { job: launch('resume', () => resumeServer(config)) })
    if (typeof passphrase !== 'string' || !passphrase) throw new RequestError(400, 'PASSPHRASE_REQUIRED')
    if (path === '/api/backup') {
      if (typeof migrate !== 'boolean') throw new RequestError(400, 'INVALID_REQUEST')
      return json(res, 202, { job: launch('backup', report => createBackup(config, { passphrase, migrate }, report)) })
    }
    if (typeof file !== 'string' || !file) throw new RequestError(400, 'INVALID_NAME')
    if (path === '/api/verify') {
      return json(res, 202, { job: launch('verify', report => verifyBackup(config, { file, passphrase }, report)) })
    }
    if (expectedSha256 !== undefined &&
      (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha256))) {
      throw new RequestError(400, 'INVALID_REQUEST')
    }
    return json(res, 202, { job: launch('restore', report => restoreBackup(config, { file, passphrase, expectedSha256 }, report)) })
  }

  // Large transfers have an inactivity timeout instead of a fixed total duration.
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 0 }, (req, res) => {
    handle(req, res).catch(error => {
      if (res.headersSent || res.destroyed) return res.destroy()
      if (closing || !req.complete) res.setHeader('Connection', 'close')
      if (!req.complete) req.resume()
      if (error instanceof RequestError) return json(res, error.status, { error: error.message })
      const code = safeError(error)
      json(res, failureStatus(code), { error: code })
    })
  })
  server.setTimeout(120_000)
  server.listen(options.port ?? 3790, host === 'localhost' ? '127.0.0.1' : host)
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('INVALID_HOST')
  const port = address.port
  const url = 'http://127.0.0.1:' + port
  return {
    url, link: url + '/#' + token.toString(),
    close() {
      return closing ??= Promise.all([pending, new Promise<void>(resolve => server.close(() => resolve()))])
        .then(() => {})
    },
  }
}
