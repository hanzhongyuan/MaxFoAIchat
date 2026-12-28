import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile, realpath } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HostResponse, Input } from '../shared/api.ts'

/** Only this capability crosses the window boundary. No renderer receives a cloud token. */
export interface WindowSession {
  call(action: string, input: Input, signal?: AbortSignal): Promise<HostResponse>
  close(): Promise<void> | void
}

export interface HostOptions {
  port?: number
  secret?: string
  webRoot?: string
  open: () => WindowSession
  maxSessions?: number
  idleMs?: number
}

function equals(actual: string | string[] | undefined, expected: string): boolean {
  if (typeof actual !== 'string') return false
  const left = Buffer.from(actual)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

function json(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(body)
}

async function body(req: IncomingMessage): Promise<{action: string,input: Input}> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 24 * 1024 * 1024) throw new Error('请求过大')
    chunks.push(chunk)
  }
  const obj = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const input = obj?.input ?? {}
  if (!obj || typeof obj.action !== 'string' || !/^[a-zA-Z][a-zA-Z0-9.]{0,63}$/.test(obj.action)
    || !input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('无效请求')
  }
  return {action: obj.action, input}
}

const mime: Record<string,string> = {
  '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8',
  '.js':'text/javascript; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png',
  '.ico':'image/x-icon', '.webp':'image/webp', '.woff2':'font/woff2', '.woff':'font/woff',
}

function validStaticPath(path: string) {
  return /^\/[a-zA-Z0-9_./-]+$/.test(path) && !path.includes('..') && !path.includes('//') && !!mime[extname(path)]
}

interface Slot { session: WindowSession, seen: number, inFlight: number }

/** Per-browser context, loopback only. A web origin may not borrow a desktop session. */
export async function listenHost(options: HostOptions) {
  const sessions = new Map<string, Slot>()
  const root = resolve(options.webRoot ?? fileURLToPath(new URL('../../dist/',import.meta.url)))
  let port = 0
  let shuttingDown = false
  const expires = options.idleMs ?? 12 * 60 * 60 * 1000
  const cookieName = () => 'maxfo_' + port
  const retire = async (id: string, slot: Slot) => {
    if (sessions.get(id) !== slot) return
    sessions.delete(id)
    await slot.session.close()
  }
  const timer = setInterval(() => {
    for (const [id,slot] of sessions) {
      if (!slot.inFlight && Date.now() - slot.seen > expires) void retire(id,slot).catch(() => undefined)
    }
  }, 60_000).unref()

  async function dispatch(req: IncomingMessage,res: ServerResponse) {
    res.setHeader('cache-control','no-store')
    res.setHeader('x-content-type-options','nosniff')
    res.setHeader('x-frame-options','DENY')
    res.setHeader('referrer-policy','no-referrer')
    res.setHeader('cross-origin-resource-policy','same-origin')
    res.setHeader('content-security-policy', "default-src 'none'; base-uri 'none'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'none'; script-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:")
    if (shuttingDown) return json(res,503,{error:'正在退出'})
    const host = req.headers.host
    if (!host || (host !== '127.0.0.1:'+port && host !== 'localhost:'+port)
      || (options.secret && !equals(req.headers['x-maxfo-secret'],options.secret))
      || (req.headers.origin !== undefined && req.headers.origin !== 'http://'+host)
      || (req.headers['sec-fetch-site'] && !['none','same-origin'].includes(req.headers['sec-fetch-site']))) {
      return json(res,403,{error:'来源未获授权'})
    }
    const path = (req.url ?? '').split('?')[0]
    const prefix = cookieName()+'='
    const sessionId = req.headers.cookie?.split(';').map(s=>s.trim()).find(s=>s.startsWith(prefix))?.slice(prefix.length)
    let slot = sessionId ? sessions.get(sessionId) : undefined
    if (slot && !slot.inFlight && Date.now()-slot.seen > expires) {
      await retire(sessionId!,slot)
      slot = undefined
    }
    if (path === '/api') {
      if (req.method !== 'POST' || req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        return json(res,415,{error:'仅接受 JSON 请求'})
      }
      if (!slot) return json(res,401,{error:'窗口会话已过期，请刷新页面后重试'})
      slot.inFlight++
      try {
        let call
        try { call = await body(req) } catch { return json(res,400,{error:'请求内容无效或超过 24 MiB'}) }
        // Only the read-only receipt listener follows the HTTP connection.
        // Closing the page must never cancel a message already accepted locally.
        const watch = call.action==='send.wait' ? new AbortController() : undefined
        if (watch) res.once('close',()=>watch.abort())
        if (res.destroyed && watch) return
        const result = await slot.session.call(call.action,call.input,watch?.signal)
        if (res.destroyed) return
        if (shuttingDown || sessions.get(sessionId!) !== slot) return json(res,409,{error:'会话已结束'})
        return json(res,200,result)
      } finally {
        slot.inFlight--
        slot.seen=Date.now()
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res,405,{error:'访问方式不支持'})
    if (path === '/health') return json(res,200,{status:'ok'})
    const asset = path === '/' ? '/index.html' : path
    if (!validStaticPath(asset)) return json(res,404,{error:'找不到页面'})
    let file: Buffer
    try {
      const target = await realpath(join(root,asset))
      const resolved = relative(await realpath(root),target)
      if (resolved.startsWith('..'+sep) || resolved.includes(':')) throw new Error('invalid asset')
      file = await readFile(target)
    } catch {
      return json(res,404,{error:asset==='/index.html'?'尚未构建界面，请先运行 npm run build':'找不到资源'})
    }
    if (asset === '/index.html' && !slot && req.method === 'GET') {
      if (sessions.size >= (options.maxSessions ?? 64)) return json(res,429,{error:'本机窗口数过多'})
      const id = randomBytes(32).toString('base64url')
      slot = { session:options.open(), seen:Date.now(), inFlight:0 }
      sessions.set(id,slot)
      res.setHeader('set-cookie',prefix+id+'; Path=/; HttpOnly; SameSite=Strict')
    }
    res.writeHead(200,{'content-type':mime[extname(asset)],'content-length':file.length})
    res.end(req.method === 'HEAD' ? undefined : file)
  }
  const server = createServer({requestTimeout:30_000, headersTimeout:10_000},(req,res)=>{
    dispatch(req,res).catch(error=>{
      if (res.headersSent || res.destroyed) return res.destroy()
      // Application errors are deliberately tagged. Database, key, path and provider errors stay private.
      if (error instanceof UserError) return json(res,400,{error:error.message})
      json(res,500,{error:'本机服务暂时无法处理这项操作，请检查设置和工作记录'})
    })
  })
  await new Promise<void>((ok,fail)=>{
    server.once('error',fail)
    server.listen(options.port ?? 0,'127.0.0.1',()=>{ server.off('error',fail); ok() })
  })
  const address=server.address()
  if (!address || typeof address==='string') throw new Error('本机服务没有可用端口')
  port=address.port
  return {
    url:'http://127.0.0.1:'+port,
    async close() {
      if (shuttingDown) return
      shuttingDown=true
      clearInterval(timer)
      const drained=new Promise<void>(done=>server.close(()=>done()))
      const abort=setTimeout(()=>server.closeAllConnections(),5_000).unref()
      try {
        await Promise.allSettled([...sessions].map(([id,slot])=>retire(id,slot)))
        await drained
      } finally { clearTimeout(abort) }
    },
  }
}

export class UserError extends Error {}
