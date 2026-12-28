import { spawn } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { listenMaintenance } from './http.ts'
import type { Config } from './types.ts'

const env = process.env
const container = env.MAXFO_MAINTENANCE_CONTAINER === '1'
const linkFile = '/tmp/maxfo-maintenance/local.link'

function configuration(): Config {
  const db = env.MAXFO_CLOUD_DB
  if ((db && db !== 'sqlite' && db !== 'postgres') || (db === 'sqlite' && env.MAXFO_DATABASE_URL)) {
    throw new Error('INVALID_DATABASE')
  }
  return {
    root: resolve(env.MAXFO_CLOUD_DATA || '.local/cloud'),
    backupDir: resolve(env.MAXFO_BACKUP_DIR || '.local/server-backups'),
    postgres: db === 'postgres' || env.MAXFO_DATABASE_URL ? env.MAXFO_DATABASE_URL || {} : undefined,
    adminIds: env.MAXFO_ADMIN_IDS?.split(',').map(s => s.trim()).filter(Boolean),
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === 'link' && container) {
    const link = await readFile(linkFile, 'utf8')
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/#[\w-]{43}$/.test(link)) throw new Error('NOT_RUNNING')
    console.log(link)
    return
  }
  if (args.length > 1 || (args.length && (container || !['--open', '--print-link'].includes(args[0])))) {
    throw new Error('INVALID_ARGUMENT')
  }
  const host = env.MAXFO_MAINTENANCE_HOST || '127.0.0.1'
  const port = Number(env.MAXFO_MAINTENANCE_PORT || 3790)
  if (!Number.isInteger(port) || port < 0 || port > 65535 ||
    (!['127.0.0.1', 'localhost'].includes(host) && !(container && host === '0.0.0.0'))) {
    throw new Error('INVALID_HOST')
  }
  if (!container && !process.stdout.isTTY && !args.length) throw new Error('INTERACTIVE_REQUIRED')
  const config = configuration()
  const server = await listenMaintenance(config, { host, port })
  let closing = false
  const close = async () => {
    if (closing) return
    closing = true
    await server.close()
    if (container) await rm(linkFile, { force: true })
  }
  try {
    if (container) {
      // A private tmpfs prevents the local access link from appearing in Docker logs.
      await mkdir('/tmp/maxfo-maintenance', { mode: 0o700, recursive: true })
      await writeFile(linkFile, server.link, { mode: 0o600, flag: 'wx' })
      console.log('维护程序已就绪，可通过 maintenance.sh link 获取本次入口。')
    } else {
      console.log('MaxFoAIchat 服务器维护 ·', config.postgres ? 'PostgreSQL' : 'SQLite')
      console.log('业务目录', config.root)
      console.log('备份目录', config.backupDir)
      console.log('请妥善保管本次入口。操作完成后按 Ctrl+C 关闭维护程序。')
      console.log(server.link)
      if (args[0] === '--open' && process.platform === 'win32') {
        const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', server.link],
          { windowsHide: true, stdio: 'ignore' })
        browser.on('error', () => console.error('请在本机浏览器打开上面的入口。'))
        browser.unref()
      }
    }
  } catch (error) {
    await server.close()
    throw error
  }
  const stop = () => { void close().catch(() => { process.exitCode = 1 }) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

void main().catch(error => {
  const code = error instanceof Error ? error.message : ''
  if (code === 'INTERACTIVE_REQUIRED') console.error('请在服务器终端交互启动维护程序，避免把临时访问入口写进日志。')
  else if (process.argv[2] === 'link') console.error('维护程序还未就绪，请先启动。')
  else if ((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE') console.error('维护端口已占用，请检查现有维护进程。')
  else console.error('维护程序启动失败，请检查数据库配置、临时目录、本机监听地址和端口。')
  process.exitCode = 1
})
