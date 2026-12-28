import { randomBytes, randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { BlockList, isIP, Socket } from 'node:net'
import { join, relative, resolve } from 'node:path'
import nodemailer from 'nodemailer'
import { emailAddress } from '../auth/email.ts'
import type { AuthOptions, EmailMessage } from '../auth/state.ts'

export interface MailConfig {
  host: string
  port: 465 | 587
  user: string
  password: string
  from: string
}

const keys = ['host', 'port', 'user', 'password', 'from'] as const
const invalid = () => new Error('CLOUD_MAIL_CONFIG_INVALID')
const unavailable = () => new Error('AUTH_EMAIL_UNAVAILABLE')
const field = (v: unknown, max: number): v is string =>
  typeof v === 'string' && !!v.trim() && v.length <= max && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(v)
const domain = (host: string) => host.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i.test(host)

function address(value: unknown): string {
  try { return emailAddress(value) }
  catch { throw invalid() }
}

/** Never pass through arbitrary transport options, URL strings or mail objects. */
export function parseMailConfig(value: unknown): MailConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value, k))) throw invalid()
  const { host, port, user, password, from } = value as Record<string, unknown>
  if (!field(host, 253) || !domain(host) || isIP(host) ||
    /\.(?:local|localhost|internal|lan|home|onion|invalid|test|arpa)$/i.test(host) ||
    (port !== 465 && port !== 587) || !field(user, 320) || !field(password, 2048) ||
    user.trim() !== user) throw invalid()
  return { host: host.toLowerCase(), port, user, password, from: address(from) }
}

function environment(env: NodeJS.ProcessEnv) {
  const { MAXFO_SMTP_HOST: host, MAXFO_SMTP_PORT: port, MAXFO_SMTP_USER: user,
    MAXFO_SMTP_PASSWORD: password, MAXFO_SMTP_FROM: from } = env
  const fields = [host, port, user, password, from]
  // Compose may pass five explicit empty placeholders for an unconfigured service.
  if (fields.every(v => v === undefined) || fields.every(v => v === '')) return
  return parseMailConfig({ host, port: port === '465' ? 465 : port === '587' ? 587 : undefined, user, password, from })
}

// Only a regular single-link file in the service's private directory is valid.
// A missing file in an initialized directory must not reopen registration.
function fileInfo(root: string) {
  const base = resolve(root)
  const rootInfo = lstatSync(base, { throwIfNoEntry: false })
  if (!rootInfo) return
  if (!rootInfo.isDirectory() || relative(base, realpathSync.native(base))) throw invalid()
  const dir = join(base, '.mail')
  const folder = lstatSync(dir, { throwIfNoEntry: false })
  if (!folder) return
  const owner = process.geteuid?.()
  if (!folder.isDirectory() || relative(dir, realpathSync.native(dir)) ||
    (owner !== undefined && ((folder.mode & 0o077) || folder.uid !== owner))) throw invalid()
  const path = join(dir, 'config.json')
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!info) return { dir, path }
  if (!info.isFile() || info.nlink !== 1n || info.size > 16384n || relative(path, realpathSync.native(path)) ||
    (owner !== undefined && ((info.mode & 0o077n) || info.uid !== BigInt(owner)))) throw invalid()
  const stamp = [info.dev, info.ino, info.mtimeNs, info.ctimeNs, info.size].join(':')
  return { dir, path, info, stamp }
}

type Saved = { stamp: string, config: MailConfig }
function readSaved(root: string, prior?: Saved): Saved | undefined {
  try {
    const entry = fileInfo(root)
    if (!entry && !prior) return
    if (!entry?.info) throw invalid()
    if (prior && prior.stamp === entry.stamp) return prior
    const fd = openSync(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (stat.dev !== entry.info.dev || stat.ino !== entry.info.ino || stat.nlink !== 1n ||
        stat.ctimeNs !== entry.info.ctimeNs || stat.size !== entry.info.size || !stat.isFile()) throw invalid()
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd))
      return { config: parseMailConfig(JSON.parse(raw)), stamp: entry.stamp }
    } finally { closeSync(fd) }
  } catch { throw invalid() }
}

export function mailStatus(root: string, env: NodeJS.ProcessEnv = process.env) {
  if (environment(env)) return { enabled: true, source: 'env' } as const
  if (readSaved(root)) return { enabled: true, source: 'file' } as const
  return { enabled: false, source: 'none' } as const
}

function save(root: string, config: MailConfig, previous?: string) {
  try {
    const base = resolve(root)
    if (fileInfo(root)?.stamp !== previous) throw invalid()
    mkdirSync(join(base, '.mail'), { recursive: true, mode: 0o700 })
    const entry = fileInfo(root)
    if (!entry || entry.stamp !== previous) throw invalid()
    const temp = join(entry.dir, randomUUID() + '.tmp')
    const fd = openSync(temp, 'wx', 0o600)
    try {
      try {
        writeFileSync(fd, JSON.stringify(config), 'utf8')
        fsyncSync(fd)
      } finally { closeSync(fd) }
      if (fileInfo(root)?.stamp !== previous) throw invalid()
      renameSync(temp, entry.path)
    } catch (error) {
      try { unlinkSync(temp) } catch { /* never log paths or a provider's error */ }
      throw error
    }
  } catch { throw invalid() }
}

// Resolve once per operation. Pin a validated public address and keep the
// submitted DNS name for TLS verification and SNI, including STARTTLS.
const blocked = new BlockList()
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
]) {
  const [network, prefix] = cidr.split('/')
  blocked.addSubnet(network, Number(prefix), network.includes(':') ? 'ipv6' : 'ipv4')
}
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
function publicIP(ip: string) {
  if (isIP(ip) === 4) return !blocked.check(ip, 'ipv4')
  return isIP(ip) === 6 && !ip.includes('%') && globalV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6')
}

const subjects = { register: '邮箱验证码', login: '登录验证码', reset: '账号恢复码', bind: '绑定验证码' }
async function smtp(config: MailConfig, mail?: EmailMessage) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(unavailable()), 15_000) })
  const socket = new Socket()
  try {
    if (mail && (!Object.hasOwn(subjects, mail.purpose) || address(mail.email) !== mail.email ||
      typeof mail.code !== 'string' || !/^\d{6}$/.test(mail.code))) throw unavailable()
    const records = await Promise.race([dns.lookup(config.host, { all: true }), deadline])
    if (!records.length || !records.every(r => publicIP(r.address))) throw unavailable()
    const host = (records.find(r => r.family === 4) ?? records[0]).address
    const transport = nodemailer.createTransport({
      host, socket, port: config.port, servername: config.host,
      secure: config.port === 465, requireTLS: config.port === 587,
      tls: { servername: config.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      auth: { user: config.user, pass: config.password }, forceAuth: true,
      connectionTimeout: 6_000, greetingTimeout: 5_000, socketTimeout: 8_000,
      disableFileAccess: true, disableUrlAccess: true, maxRecipients: 1, debug: false, logger: false,
    })
    try {
      if (!mail) {
        if (!await Promise.race([transport.verify(), deadline])) throw unavailable()
        return
      }
      const title = subjects[mail.purpose]
      const result = await Promise.race([transport.sendMail({
        from: { name: 'MaxFoAIchat', address: config.from }, to: { name: '', address: mail.email },
        envelope: { from: config.from, to: [mail.email] },
        subject: 'MaxFoAIchat ' + title,
        text: '你的 MaxFoAIchat ' + title + '为 ' + mail.code + '，10 分钟内有效。\n请勿将验证码告诉他人。如果并非你本人操作，请忽略此邮件。',
      }), deadline])
      if (result.accepted.length !== 1 || result.rejected.length) throw unavailable()
    } finally { transport.close() }
  } catch { throw unavailable() }
  finally { clearTimeout(timer); socket.destroy() }
}

/** Only verify the login. The maintenance form has no arbitrary test recipient. */
export async function verifyAndSaveMail(root: string, value: MailConfig, env: NodeJS.ProcessEnv = process.env) {
  if (environment(env)) throw new Error('CLOUD_MAIL_ENV_LOCKED')
  const config = parseMailConfig(value)
  let previous: string | undefined
  try { previous = fileInfo(root)?.stamp } catch { throw invalid() }
  await smtp(config)
  if (environment(env)) throw new Error('CLOUD_MAIL_ENV_LOCKED')
  save(root, config, previous)
}

/** Capture a stable, process-only verification key. The PG parent captures
 * one callback at the beginning of each operation, before any SQL retries. */
export function runtimeEmail(root: string, env: NodeJS.ProcessEnv = process.env): () => AuthOptions['email'] {
  const secret = randomBytes(32).toString('base64url')
  const fixed = environment(env)
  let previous: Saved | undefined
  let active: AuthOptions['email']
  return () => {
    const selected = fixed ? undefined : readSaved(root, previous)
    if (active && (fixed || selected === previous)) return active
    previous = selected
    const config = fixed ?? selected?.config
    if (!config) return
    return active = { secret, deliver: mail => smtp(config, mail) }
  }
}
