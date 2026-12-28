// A new disposable, loopback-only cluster. Never read the user's PG credentials.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('This helper targets Windows x64')
const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const cache = realpathSync(join(root, '.cache'))
if (cache !== join(root, '.cache')) throw new Error('Refusing redirected cache directory')
const bin = join(cache, 'pgtest', 'node_modules', '@embedded-postgres', 'windows-x64', 'native', 'bin')
const initdb = join(bin, 'initdb.exe')
const ctl = join(bin, 'pg_ctl.exe')
if (!existsSync(initdb) || !existsSync(ctl)) throw new Error('Install the isolated test binaries per ops/cloud/README.md')
const childEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(PG|POSTGRES|MAXFO_|DATABASE_URL|NODE_OPTIONS)/i.test(key)))
function run(file, args, extra = {}) {
  const child = spawnSync(file, args, {
    cwd: root, env: childEnv, shell: false, windowsHide: true, encoding: 'utf8',
    timeout: 90_000, ...extra,
  })
  if (child.error) throw child.error
  if (child.status !== 0) throw new Error(basename(file) + ': ' + (child.stderr || child.stdout || child.status))
  return child.stdout
}

const reservation = createServer()
reservation.listen(0, '127.0.0.1')
await once(reservation, 'listening')
const { port } = reservation.address()
reservation.close()
await once(reservation, 'close')
const user = 'test_' + randomBytes(6).toString('hex')
const password = randomBytes(24).toString('hex')
const dir = mkdtempSync(join(cache, 'cloud-test-'))
const db = join(dir, 'data')
try {
  console.log(run(ctl, ['--version']).trim())
  const pwfile = join(dir, 'one-use.pw')
  writeFileSync(pwfile, password + '\n', {mode: 0o600, flag: 'wx'})
  try {
    run(initdb, ['-D', db, '--username', user, '--locale=C', '--encoding=UTF8',
      '--auth=scram-sha-256', '--pwfile', pwfile])
  } finally { unlinkSync(pwfile) }
  run(ctl, ['-D', db, '-l', join(dir, 'postgres.log'), '-o',
    '-h 127.0.0.1 -p ' + port + ' -c max_connections=40', '-w', '-t', '30', 'start'], {stdio: 'ignore'})
  const pattern = process.argv.includes('--all') ? 'tests/*.test.ts' : 'tests/cloud-server.test.ts'
  const filter = process.argv.includes('--database-only') ? ['--test-name-pattern', '^PostgreSQL'] : []
  run(process.execPath, ['--test', '--test-concurrency=6', ...filter, pattern], {
    stdio: 'inherit', timeout: 20 * 60_000,
    env: {...childEnv, MAXFO_TEST_DATABASE_URL: 'postgresql://' + user + ':' + password + '@127.0.0.1:' + port + '/postgres'},
  })
} finally {
  if (existsSync(join(db, 'postmaster.pid'))) run(ctl, ['-D', db, '-m', 'fast', '-w', '-t', '30', 'stop'])
  if (!existsSync(join(db, 'postmaster.pid')) && realpathSync(dir) === dir &&
      dirname(dir) === cache && /^cloud-test-[A-Za-z0-9]{6}$/.test(basename(dir))) {
    rmSync(dir, {recursive: true, maxRetries: 4})
  }
}
