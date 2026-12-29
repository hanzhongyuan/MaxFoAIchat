import { harnessFunction } from '../parts/index.ts'
import { localProcessBudget } from '../../kernel/rpc/index.ts'
import { McpError, type McpOptions, type McpIdentity } from './types.ts'
import type { ToolContext } from '../tools/types.ts'

/** The protocol layer sees one bounded JSON frame at a time, never a process or OS handle.
 * The desktop does not install a launcher. Trusted test and server hosts may inject one. */
export interface StdioFrames {
  send: (frame: string) => void
  close: () => void
}

/** Trusted side of the stdio binding. Never exposed through a renderer or general-purpose RPC. */
function builtinOpenStdio(
  options: McpOptions, ctx: ToolContext, identity: McpIdentity, launcherId: string, count: number,
  onFrame: (frame: string) => void, onClose: () => void,
): StdioFrames {
  if (!options.launch) throw new McpError('NO_TRUSTED_LAUNCHER')
  const pool = options.processBudget ?? localProcessBudget
  let release: () => void
  try { release = pool.reserve('tool', count) }
  catch { throw new McpError('BUSY') }
  let launch
  try { launch = options.launch(ctx, identity, launcherId) }
  catch {
    release()
    throw new McpError('UNAVAILABLE')
  }
  const child = launch.process
  child.once('close', release)
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end()
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill()
      }, 500)
      timer.unref()
      child.once('exit', () => clearTimeout(timer))
    }
    onClose()
  }
  child.on('error', close).on('close', close)
  child.stdin.on('error', close)
  child.stderr.on('error', close).resume()
  child.stdout.on('error', close).on('end', close)
  if (launch.verified !== true || launch.bindingRef !== identity.bindingRef ||
      child.exitCode !== null || child.signalCode !== null || !child.stdin.writable) {
    close()
    throw new McpError('UNVERIFIED_LAUNCHER')
  }
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let line = ''
  let length = 0
  child.stdout.on('data', (chunk: Buffer) => {
    if (closed) return
    try {
      let start = 0
      while (!closed && start < chunk.length) {
        const end = chunk.indexOf(10, start)
        const part = chunk.subarray(start, end === -1 ? undefined : end)
        length += part.length
        if (length > maxBytes) throw new McpError('RESPONSE_TOO_LARGE')
        line += decoder.decode(part, { stream: end === -1 })
        if (end === -1) break
        onFrame(line)
        line = ''
        length = 0
        start = end + 1
      }
    } catch { close() }
  })
  return Object.freeze({
    send(frame: string) {
      if (closed || !child.stdin.writable) throw new McpError('CONNECTION_RESET')
      if (/[\r\n]/.test(frame) || Buffer.byteLength(frame) > maxBytes) throw new McpError('INVALID_FRAME')
      if (child.stdin.writableLength > maxBytes) throw new McpError('BUSY')
      child.stdin.write(frame + '\n')
    },
    close,
  })
}

export const openStdio = harnessFunction('openStdio', builtinOpenStdio, import.meta.url)
