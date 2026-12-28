import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { sessionEnvironment } from './verify-session.mjs'

if (!['win32', 'darwin'].includes(process.platform)) throw new Error('此检查面向 Windows 或 macOS 桌面')
const require = createRequire(import.meta.url)
const base = realpathSync(tmpdir())
const profile = mkdtempSync(join(base, 'maxfo-window-check-'))
try {
  const result = spawnSync(require('electron'), [
    '--disable-error-dialogs', '--user-data-dir=' + profile, join(import.meta.dirname, 'window-check.cjs'),
  ], {
    windowsHide: true, timeout: 105000, stdio: 'inherit',
    env: { ...sessionEnvironment(profile), npm_node_execpath: process.execPath, MAXFO_WINDOW_CHECK: profile },
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('隐藏窗口联调未通过，返回码 ' + result.status)
} finally {
  if (dirname(realpathSync(profile)) === base && basename(profile).startsWith('maxfo-window-check-')) {
    rmSync(profile, { recursive: true, maxRetries: 8 })
  }
}
