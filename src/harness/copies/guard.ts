import { harnessClass, harnessFunction } from '../parts/index.ts'
/**
 * The caller supplies the source and field from the trusted adapter, never
 * from the tool's response. One guard covers ONE logical record, not a chunk.
 * The content scan is a second line of defence, not a secret classifier.
 */
export type CopySource = 'text' | 'tool' | 'error' | 'ocr' | 'message' | 'model'
  | 'file' | 'credential' | 'session' | 'recovery' | 'privateKey' | 'header'

export type GapReason = 'credential' | 'file' | 'ambiguous' | 'limit' | 'encoding' | 'invalid' | 'dependency'
export interface Gap {
  reason: GapReason
  /** Logical line for plain text. Never include the original match or key. */
  line?: number
}
export interface GuardOptions {
  source?: CopySource
  field?: string
  maxBytes?: number
}
export type GuardStatus = 'complete' | 'partial' | 'restricted'
export interface GuardedText {
  status: GuardStatus
  text: string
  gaps: Gap[]
}
export interface GuardedValue {
  status: GuardStatus
  value: unknown
  gaps: Gap[]
}

const mask = '[已隐去]'
const supported = new Set(['text', 'tool', 'error', 'message', 'model', 'ocr'])
const secrets = new Set([
  'authorization', 'proxyauthorization', 'authentication', 'auth', 'bearer',
  'cookie', 'setcookie', 'session', 'sessionid', 'sessionkey', 'sessiontoken',
  'password', 'passwd', 'passphrase', 'passcode', 'pwd', 'accesskey', 'secretkey',
  'secret', 'clientsecret', 'apisecret', 'apikey', 'token', 'accesstoken',
  'authtoken', 'idtoken', 'refreshtoken', 'securitytoken', 'privatekey',
  'apitoken', 'oauthtoken', 'authenticationtoken', 'csrftoken', 'xsrftoken', 'tokensecret',
  'signingkey', 'encryptionkey', 'credential', 'credentials', 'recovery',
  'recoverycode', 'recoverycodes', 'recoverykey', 'recoverywords', 'recoveryphrase', 'seedphrase', 'mnemonic',
  '密码', '口令', '令牌', '密钥', '秘钥', '私钥', '访问令牌', '刷新令牌', '恢复码', '恢复密钥',
  '凭证', '凭据', '会话令牌', '登录口令', '验证码', '授权码',
])
const files = new Set([
  'filebase64', 'filecontentbase64', 'filebytes', 'binaryfile', 'filepayload',
  'filedata', 'attachmentbytes', 'attachmentbase64', 'imagebase64', '文件原件', '文件字节',
])

function fieldType(field: string): 'credential' | 'file' | undefined {
  const key = field.normalize('NFKC').trim().toLowerCase().replace(/[\s_.-]/gu, '')
  if (files.has(key)) return 'file'
  if (secrets.has(key) || /(?:password|passwd|passphrase|apikey|apitoken|authtoken|accesstoken|refreshtoken|accesskey|privatekey|clientsecret|secretkey|secretaccesskey|sessionid|authorization|recoverycode|密码|私钥|口令|令牌|密钥|恢复码)(?:hash|digest|哈希|\d+)?$/u.test(key)) return 'credential'
  const last = field.split(/[-_.\s]/u).pop()?.toLowerCase()
  if (last === 'token' || last === 'secret' || last === 'pwd') return 'credential'
}

function blocked(options: GuardOptions): GapReason | undefined {
  if (options.source === 'file') return 'file'
  if (options.source !== undefined && !supported.has(options.source)) return 'credential'
  if (options.field !== undefined) return fieldType(options.field)
}

function restricted(reason: GapReason): GuardedText {
  return { status: 'restricted', text: '', gaps: [{ reason }] }
}

// Adjacent delimiters are new fields only when the following label is clear.
const assignment = /(?<![\w.-])["']?([\w.-]{1,128}|[\p{Script=Han}]{1,32}|(?:api key|access token|refresh token|private key|recovery code|client secret))["']?[ \t]*[:=：][ \t]*/giu
const nextField = /[&;,，；\t][ \t]{0,64}(?=["']?[\w.\-\p{Script=Han}]{1,128}["']?[ \t]*[:=：])/gu
const knownToken = /\b(?:sk-(?:proj-|ant-)?[\w-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[\w]{12,}|xox[baprs]-[\w-]{10,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{6,}\.[\w-]{4,}\.[\w-]{4,})(?![\w-])/gu
const inlineAuth = /\b(?:Bearer\s+[^\s,;"'<>]+|Basic\s+[A-Za-z0-9+/]{8,}={0,2})/giu
const userInfo = /:\/\/[^:/\s@]+:[^/\s@]*@/gu
const dataUrl = /\bdata:[^,\r\n]{0,256};base64,/iu
const privateMaterial = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/iu

class UnsafeRecord {
  reason: GapReason
  constructor(reason: GapReason) { this.reason = reason }
}

function addGap(gaps: Gap[], reason: GapReason, line?: number): void {
  if (gaps.length >= 1024) throw new UnsafeRecord('limit')
  gaps.push(line === undefined ? { reason } : { reason, line })
}

function quoteEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === text[start]) return i + 1
  }
  throw new UnsafeRecord('ambiguous')
}

function cleanLine(line: string, number: number, gaps: Gap[]): string {
  let result = ''
  let at = 0
  // Local regex cursors also allow nested JSON records to be scanned safely.
  const fields = new RegExp(assignment)
  for (let field; (field = fields.exec(line));) {
    const key = field[1]
    const reason = fieldType(key)
    if (!reason) continue
    const from = fields.lastIndex
    const first = line[from]
    if (!first || first === '{' || first === '[' && !line.startsWith(mask, from)
      || /^(?:[|>]|\\|bearer|basic)\s*$/iu.test(line.slice(from))) throw new UnsafeRecord('ambiguous')
    let end = line.length
    if (first === '"' || first === "'") {
      end = quoteEnd(line, from)
      if (end < line.length && !/[\s,;}\]&，；]/u.test(line[end])) throw new UnsafeRecord('ambiguous')
    } else if (!/cookie|authorization/iu.test(key)) {
      nextField.lastIndex = from
      end = nextField.exec(line)?.index ?? end
    }
    if (line[end - 1] === '\\') throw new UnsafeRecord('ambiguous')
    result += line.slice(at, from) + mask
    addGap(gaps, reason, number)
    fields.lastIndex = at = end
  }
  result += line.slice(at)
  if (/\bBearer\s*$/iu.test(result)) throw new UnsafeRecord('ambiguous')
  const replace = () => {
    addGap(gaps, 'credential', number)
    return mask
  }
  return result
    .replace(userInfo, () => '://' + replace() + '@')
    .replace(inlineAuth, replace)
    .replace(knownToken, replace)
}

// The input has already passed JSON.parse. Locate the exact end of a value
// without re-serializing large integers, duplicate keys or unrelated fields.
function valueEnd(json: string, start: number): number {
  let depth = 0
  let i = start
  while (i < json.length) {
    const c = json[i]
    if (depth === 0 && /[\s,\]}]/u.test(c)) return i
    if (c === '"') i = quoteEnd(json, i)
    else {
      if (c === '[' || c === '{') depth++
      if (c === ']' || c === '}') depth--
      i++
    }
  }
  return i
}

function skipSpace(json: string, at: number): number {
  while (at < json.length && /\s/u.test(json[at])) at++
  return at
}

// A label or MIME type may arrive after the corresponding value. Collect the
// positions inside each object first, without normalizing unrelated JSON.
function structuredLabels(json: string): Map<number, GapReason> {
  interface Scope {
    valueKind?: GapReason
    binary?: boolean
    values: number[]
    payloads: number[]
  }
  const labels = new Map<number, GapReason>()
  const scopes: Scope[] = []
  for (let i = 0; i < json.length; i++) {
    if (json[i] === '{') {
      if (scopes.length >= 128) throw new UnsafeRecord('limit')
      scopes.push({ values: [], payloads: [] })
      continue
    }
    if (json[i] === '}') {
      const scope = scopes.pop()!
      if (scope.valueKind) for (const pos of scope.values) labels.set(pos, scope.valueKind)
      if (scope.binary) for (const pos of scope.payloads) labels.set(pos, 'file')
      continue
    }
    if (json[i] !== '"') continue
    const start = i
    const end = quoteEnd(json, i)
    i = end - 1
    const scope = scopes.at(-1)
    const colon = skipSpace(json, end)
    if (!scope || json[colon] !== ':') continue
    const key = (JSON.parse(json.slice(start, end)) as string).toLowerCase()
    if (key === 'value' || key === 'values') scope.values.push(start)
    if (['data', 'blob', 'content', 'payload', 'bytes', 'base64'].includes(key)) scope.payloads.push(start)
    if (!['type', 'kind', 'mimetype', 'mime_type', 'key', 'field', 'name', 'header'].includes(key)) continue
    const from = skipSpace(json, colon + 1)
    if (json[from] !== '"') continue
    const descriptor = JSON.parse(json.slice(from, quoteEnd(json, from))) as string
    if (key === 'type' || key === 'kind') {
      if (/^(?:image|file|blob|audio|video|binary|attachment|buffer)$/iu.test(descriptor)) scope.binary = true
    } else if (key === 'mimetype' || key === 'mime_type') {
      scope.binary = true
    } else {
      scope.valueKind ??= fieldType(descriptor)
    }
  }
  return labels
}

function cleanJson(json: string, gaps: Gap[], depth: number): string {
  const labels = structuredLabels(json)
  let output = ''
  let at = 0
  for (let i = 0; i < json.length;) {
    if (json[i] !== '"') { i++; continue }
    const end = quoteEnd(json, i)
    const decoded: string = JSON.parse(json.slice(i, end))
    const colon = skipSpace(json, end)
    if (json[colon] === ':') {
      const kind = fieldType(decoded) ?? labels.get(i)
      if (kind) {
        const from = skipSpace(json, colon + 1)
        output += json.slice(at, from) + JSON.stringify(mask)
        addGap(gaps, kind)
        at = i = valueEnd(json, from)
        continue
      }
      if (cleanLine(decoded, 1, []) !== decoded) throw new UnsafeRecord('ambiguous')
    } else {
      let safe: string
      try {
        safe = clean(decoded, gaps, depth + 1)
      } catch (error) {
        // An explicit JSON value boundary lets us drop a single file/secret
        // even when a normal sibling still contains useful text.
        if (!(error instanceof UnsafeRecord) || error.reason !== 'file' && error.reason !== 'credential') throw error
        safe = mask
        addGap(gaps, error.reason)
      }
      if (safe !== decoded) {
        output += json.slice(at, i) + JSON.stringify(safe)
        at = end
      }
    }
    i = end
  }
  return output + json.slice(at)
}

function clean(input: string, gaps: Gap[], depth: number): string {
  if (depth > 6) throw new UnsafeRecord('limit')
  if (/[\0\ud800-\udfff]/u.test(input)) throw new UnsafeRecord('encoding')
  const trimmed = input.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    let parsed = false
    try { JSON.parse(trimmed); parsed = true } catch { /* Invalid JSON may be a plain log line. */ }
    if (parsed) return cleanJson(input, gaps, depth)
    if (/^(?:\{\s*"|\[\s*["{])/u.test(trimmed)) throw new UnsafeRecord('ambiguous')
  }
  if (privateMaterial.test(input)) throw new UnsafeRecord('credential')
  if (dataUrl.test(input)) throw new UnsafeRecord('file')
  let number = 0
  let guardedPrevious = false
  return input.replace(/(.*)(\r\n|[\r\n\u2028\u2029]|$)/gu, (_, line: string, newline: string) => {
    if (guardedPrevious && /^[ \t]/u.test(line)) throw new UnsafeRecord('ambiguous')
    const before = gaps.length
    const cleaned = cleanLine(line, ++number, gaps)
    guardedPrevious = before !== gaps.length
    return cleaned + newline
  })
}

/** Bound a logical record independently of arbitrary network or UTF-8 splits. */
class BuiltinRecordGuard {
  readonly #limit: number
  #reason?: GapReason
  #body = ''
  #bytes = 0
  #high = false
  #decoder?: TextDecoder
  #finished = false

  constructor(options: GuardOptions = {}) {
    this.#limit = options.maxBytes ?? 1024 * 1024
    if (!Number.isSafeInteger(this.#limit) || this.#limit <= 0 || this.#limit > 16 * 1024 * 1024) {
      throw new RangeError('Invalid record limit')
    }
    this.#reason = blocked(options)
  }

  write(chunk: string | Uint8Array): void {
    if (this.#finished) throw new Error('Record already finished')
    if (this.#reason) return
    try {
      if (typeof chunk === 'string') {
        if (this.#decoder) {
          this.#body += this.#decoder.decode()
          this.#decoder = undefined
        }
        this.#bytes += Buffer.byteLength(chunk)
        if (this.#high && /^[\udc00-\udfff]/.test(chunk)) this.#bytes -= 2
        if (chunk) this.#high = /[\ud800-\udbff]$/.test(chunk)
        if (this.#bytes <= this.#limit) this.#body += chunk
      } else {
        if (chunk.byteLength) this.#high = false
        this.#bytes += chunk.byteLength
        if (this.#bytes <= this.#limit) {
          this.#decoder ??= new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
          this.#body += this.#decoder.decode(chunk, { stream: true })
        }
      }
      if (this.#bytes > this.#limit) this.#reason = 'limit'
    } catch {
      this.#reason = 'encoding'
    }
    if (this.#reason) {
      this.#body = ''
      this.#decoder = undefined
    }
  }

  finish(): GuardedText {
    if (this.#finished) throw new Error('Record already finished')
    this.#finished = true
    try {
      if (this.#reason) return restricted(this.#reason)
      if (this.#decoder) this.#body += this.#decoder.decode()
      const gaps: Gap[] = []
      const text = clean(this.#body, gaps, 0)
      return { text, gaps, status: gaps.length ? 'partial' : 'complete' }
    } catch (problem) {
      return restricted(problem instanceof UnsafeRecord ? problem.reason : 'encoding')
    } finally {
      this.#body = ''
      this.#decoder = undefined
    }
  }
}

function builtinSanitizeText(text: string | Uint8Array, options: GuardOptions = {}): GuardedText {
  const guard = new RecordGuard(options)
  guard.write(text)
  return guard.finish()
}

/** For JSON-compatible tool results. No raw exception is propagated. */
function builtinSanitizeValue(value: unknown, options: GuardOptions = {}): GuardedValue {
  try {
    const reason = blocked(options)
    if (reason) return { status: 'restricted', value: null, gaps: [{ reason }] }
    const direct = typeof value === 'string' || value instanceof Uint8Array
    // A nested Buffer has a toJSON method which would otherwise turn an
    // original into an apparently harmless array of integers.
    const body = direct ? value : JSON.stringify(value, function (key, item) {
      const original = this[key]
      if (ArrayBuffer.isView(original) || original instanceof ArrayBuffer) throw new UnsafeRecord('file')
      if (typeof item === 'number' && !Number.isFinite(item)) throw new UnsafeRecord('invalid')
      return item
    })
    if (body === undefined) throw new TypeError()
    const { text, status, gaps } = sanitizeText(body, options)
    return { status, gaps, value: status === 'restricted' ? null : direct ? text : JSON.parse(text) }
  } catch (error) {
    return { status: 'restricted', value: null, gaps: [{ reason: error instanceof UnsafeRecord ? error.reason : 'invalid' }] }
  }
}

export type RecordGuard = BuiltinRecordGuard
export const RecordGuard = harnessClass('RecordGuard', BuiltinRecordGuard, import.meta.url)
export const sanitizeText = harnessFunction('sanitizeText', builtinSanitizeText, import.meta.url)
export const sanitizeValue = harnessFunction('sanitizeValue', builtinSanitizeValue, import.meta.url)
