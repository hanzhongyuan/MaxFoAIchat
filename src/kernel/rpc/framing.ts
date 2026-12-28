/** A deliberately small LSP transport. This is not MCP's line-oriented stdio framing. */
export const MAX_FRAME_BYTES = 1024 * 1024
const MAX_HEADER = 1024
const MAX_DEPTH = 64
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export class FrameError extends Error {
  readonly code: 'PARSE_ERROR' | 'INVALID_FRAME' | 'INVALID_JSON' | 'SIZE_LIMIT'
  constructor(code: FrameError['code']) {
    super(code)
    this.name = 'FrameError'
    this.code = code
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key))
}

// Parse first for grammar, then check key tokens before accepting the parsed result.
// JSON.parse alone silently overwrites duplicate keys, including escaped spellings.
function checkKeys(text: string): void {
  const stack: (Set<string> | undefined)[] = []
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '{' || char === '[') {
      if (stack.length === MAX_DEPTH) throw new FrameError('INVALID_JSON')
      stack.push(char === '{' ? new Set() : undefined)
    } else if (char === '}' || char === ']') {
      stack.pop()
    } else if (char === '"') {
      const start = i
      for (++i; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') i++
      }
      const keys = stack.at(-1)
      if (!keys) continue
      let next = i + 1
      while (next < text.length && ' \n\r\t'.includes(text[next])) next++
      if (text[next] !== ':') continue
      const key: string = JSON.parse(text.slice(start, i + 1))
      if (keys.has(key)) throw new FrameError('INVALID_JSON')
      keys.add(key)
    }
  }
}

function checkValue(value: unknown, depth: number, ancestors: Set<object>): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return
  if (typeof value === 'number' && Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))) return
  if (typeof value !== 'object' || depth >= MAX_DEPTH || ancestors.has(value)) {
    throw new FrameError('INVALID_JSON')
  }
  const prototype = Object.getPrototypeOf(value)
  if (Array.isArray(value)) {
    if (prototype !== Array.prototype || Object.keys(value).length !== value.length) {
      throw new FrameError('INVALID_JSON')
    }
  } else if (prototype !== null && prototype !== Object.prototype) {
    throw new FrameError('INVALID_JSON')
  }
  ancestors.add(value)
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue
    const field = Object.getOwnPropertyDescriptor(value, key)!
    if (typeof key !== 'string' || !field.enumerable || !Object.hasOwn(field, 'value') ||
      (Array.isArray(value) && (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) {
      throw new FrameError('INVALID_JSON')
    }
    checkValue(field.value, depth + 1, ancestors)
  }
  ancestors.delete(value)
}

export function jsonText(value: unknown): string {
  checkValue(value, 0, new Set())
  const text = JSON.stringify(value)
  if (Buffer.byteLength(text) > MAX_FRAME_BYTES) throw new FrameError('SIZE_LIMIT')
  return text
}

function decode(bytes: Buffer): Record<string, unknown> {
  let body: string
  let value: unknown
  try {
    body = utf8.decode(bytes)
    value = JSON.parse(body)
  } catch {
    throw new FrameError('PARSE_ERROR')
  }
  if (!isRecord(value)) throw new FrameError('INVALID_FRAME') // no JSON-RPC batch mode
  checkKeys(body)
  checkValue(value, 0, new Set())
  return value
}

export function encodeFrame(value: Record<string, unknown>): Buffer {
  if (!isRecord(value)) throw new FrameError('INVALID_FRAME')
  const body = Buffer.from(jsonText(value))
  return Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n', 'ascii'), body])
}

function bodyLength(header: string, max: number): number {
  let length: number | undefined
  let contentType = false
  for (const line of header.split('\r\n')) {
    const match = /^Content-Length:[ \t]*([1-9][0-9]*)[ \t]*$/i.exec(line)
    if (match && length === undefined) {
      length = Number(match[1])
      if (!Number.isSafeInteger(length) || length > max) throw new FrameError('SIZE_LIMIT')
    } else if (!contentType &&
        /^Content-Type:[ \t]*application\/vscode-jsonrpc(?:;[ \t]*charset=utf-?8)?[ \t]*$/i.test(line)) {
      contentType = true
    } else throw new FrameError('INVALID_FRAME')
  }
  if (length === undefined) throw new FrameError('INVALID_FRAME')
  return length
}

export class FrameDecoder {
  #header = Buffer.alloc(MAX_HEADER)
  #used = 0
  #body?: Buffer
  #max: number
  #closed = false

  constructor(maxBytes = MAX_FRAME_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FRAME_BYTES) {
      throw new RangeError('invalid frame limit')
    }
    this.#max = maxBytes
  }

  /** Deliver complete frames as they arrive. Never concatenate all pending stream chunks. */
  push(bytes: Uint8Array, accept: (frame: Record<string, unknown>) => void): void {
    if (this.#closed) throw new FrameError('INVALID_FRAME')
    let offset = 0
    try {
      while (offset < bytes.length) {
        if (!this.#body) {
          const byte = bytes[offset++]
          if (this.#used === MAX_HEADER || byte > 126 ||
              (byte < 32 && byte !== 13 && byte !== 10 && byte !== 9)) {
            throw new FrameError('INVALID_FRAME')
          }
          this.#header[this.#used++] = byte
          if (this.#used < 4 || this.#header.readUInt32BE(this.#used - 4) !== 0x0d0a0d0a) continue
          const header = this.#header.toString('ascii', 0, this.#used - 4)
          this.#body = Buffer.alloc(bodyLength(header, this.#max))
          this.#used = 0
          continue
        }
        const count = Math.min(bytes.length - offset, this.#body.length - this.#used)
        this.#body.set(bytes.subarray(offset, offset + count), this.#used)
        this.#used += count
        offset += count
        if (this.#used === this.#body.length) {
          const frame = decode(this.#body)
          this.#body = undefined
          this.#used = 0
          accept(frame)
        }
      }
    } catch (error) {
      this.#closed = true
      throw error
    }
  }

  end(): void {
    this.#closed = true
    if (this.#body || this.#used) throw new FrameError('INVALID_FRAME')
  }
}
