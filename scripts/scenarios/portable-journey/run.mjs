// Node 24, Windows x64. Only run a trusted local build with its original
// SHA256SUMS, manifest, portable ZIP and Setup EXE. No installation or rebuild.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { checkImage, readBundle } from '../../../ops/desktop/verify-bundle.mjs'
import { sessionEnvironment } from '../../../ops/desktop/verify-session.mjs'
import { verifyWorker } from '../../../ops/desktop/verify-worker.mjs'
import { digest } from '../../../ops/desktop/node-runtime.mjs'
import { cleanup, prefix } from './cleanup.mjs'
import { exercise } from './page.mjs'

const root = resolve(import.meta.dirname, '../../..')
const output = join(root, 'artifacts', 'portable-journey')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFileSync(join(root, name), 'utf8').replaceAll('\r\n', '\n')
const reportName = '活动简报.md'
const evidence = { started: new Date().toISOString(), node: process.version, stages: [] }
let current
function progress(value) { current = value; console.log(value) }

// The test entry in verify-bundle is private. Reuse it verbatim, without
// changing the official checker or adding any test entry to a release.
function bootstrapSource() {
  const source = read('ops/desktop/verify-bundle.mjs')
  const start = source.indexOf('function bootstrap(require, module, __dirname, __filename, exercise) {')
  const end = source.indexOf('\nexport async function verifyBundle(', start)
  assert.ok(start >= 0 && end > start, '官方临时入口接口已改变，请复核验收脚本')
  const entry = source.slice(start, end).trim()
  assert.ok(entry.endsWith('}') && entry.includes('exercise.toString()') &&
    entry.includes("require('./desktop/main.cjs')") && entry.includes('app.setLoginItemSettings = fail'))
  evidence.bootstrapSha256 = sha(entry)
  return entry
}

// Electron normally opens a Save As dialog. Permit just the packaged UI's
// one loopback blob, with the expected name, into our disposable directory.
function handleDownload(require, stage, target, file) {
  const { app } = require('electron')
  let received = false
  app.on('browser-window-created', (_event, win) => {
    win.on('show', () => app.exit(1))
    const contents = win.webContents
    contents.session.on('will-download', (event, item, source) => {
      const page = contents.getURL()
      if (stage !== 'reopen' || received || event.defaultPrevented || source !== contents ||
          !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(page) || !item.getURL().startsWith('blob:' + page) ||
          item.getFilename() !== file || require('node:fs').existsSync(target)) {
        event.preventDefault()
        return app.exit(1)
      }
      received = true
      item.setSavePath(target)
      item.once('done', (_event, status) => {
        if (status !== 'completed') return app.exit(1)
        contents.executeJavaScript('window.__portableDownloadComplete = true').catch(() => app.exit(1))
      })
    })
  })
}

function entrySource(bootstrap, sample, download) {
  return [
    "'use strict'",
    '(' + handleDownload + ')(require,...' + JSON.stringify([sample.stage, download, sample.file]) + ')',
    '(' + bootstrap + ')(require,module,__dirname,__filename,async function(register,password){',
    'return (' + exercise + ')(register,password,' + JSON.stringify(sample) + ')',
    '})',
  ].join(';\n')
}

function sampleFromGuide() {
  const guide = read('docs/quickstart.md')
  const request = guide.match(/^> (请写一份活动简报。.*)$/mu)?.[1]
  const report = guide.match(/\x60{3}markdown\n([\s\S]+?)\n\x60{3}/u)?.[1]
  assert.ok(request && report && guide.includes(reportName) && guide.includes('简报练习'))
  assert.ok(report.includes('未到 ' + (12 - 9) + ' 人') && report.includes('到场率为 ' + (9 / 12 * 100) + '%'))
  evidence.quickstartSha256 = sha(guide)
  return { group: '简报练习', request, report, file: reportName }
}

function ordinary(path) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink === 1)
  return path
}
function runHidden(command, args, options) {
  const child = spawnSync(command, args, { ...options, windowsHide: true, timeout: 150_000, encoding: 'utf8' })
  if (child.error) throw child.error
  if (child.status !== 0) {
    evidence.processFailure = { name: basename(command), code: child.status, signal: child.signal,
      types: [...new Set(child.stderr.match(/(?:System\.)[\w.]+Exception/g) || [])] }
    console.error(evidence.processFailure)
  }
  assert.equal(child.status, 0, current + '返回异常退出码')
  return child.stdout.trim()
}

// Setup.cs --verify checks its own embedded payload. Also prove these exact
// ZIP bytes occur in this .NET installer, so an unrelated valid pair fails.
async function checkInstaller(archive, options) {
  const dir = dirname(archive)
  const setup = ordinary(archive.slice(0, -4) + '-Setup.exe')
  const sums = readFileSync(join(dir, 'SHA256SUMS.txt'), 'utf8').trimEnd().split(/\r?\n/)
  const setupHash = await digest(setup)
  assert.ok(sums.includes(setupHash + '  ' + basename(setup)))
  const zipHash = await digest(archive)
  const size = lstatSync(archive).size
  const padding = lstatSync(setup).size - size
  assert.ok(size >= 64 && padding > 0 && padding < 16 * 1024 * 1024)
  const head = async (path, end) => {
    const parts = []
    for await (const chunk of createReadStream(path, { end })) parts.push(chunk)
    return Buffer.concat(parts)
  }
  const start = (await head(setup, padding + 63)).indexOf(await head(archive, 63))
  assert.ok(start > 0 && start <= padding)
  const hash = createHash('sha256')
  for await (const part of createReadStream(setup, { start, end: start + size - 1 })) hash.update(part)
  assert.equal(hash.digest('hex'), zipHash)
  // The .NET runtime can expand the redirected %USERPROFILE% before Main.
  // Keep both known folders inside that same disposable profile.
  const local = join(options.env.USERPROFILE, 'AppData', 'Local')
  const roaming = join(options.env.USERPROFILE, 'AppData', 'Roaming')
  mkdirSync(local, { recursive: true })
  mkdirSync(join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), { recursive: true })
  runHidden(setup, ['--verify'], { ...options, env: { ...options.env, LOCALAPPDATA: local, APPDATA: roaming } })
  evidence.installer = { name: basename(setup), sha256: setupHash, matchesZip: true, verifyExitCode: 0 }
  evidence.zip = { name: basename(archive), sha256: zipHash, size }
}

async function journey(input, scratch, result) {
  progress('核对便携包和清单')
  const { archive, manifest } = await readBundle(input)
  const sample = sampleFromGuide()
  const bootstrap = bootstrapSource()
  evidence.build = { version: manifest.version, builtAt: manifest.builtAt, node: manifest.hostNode,
    electron: manifest.electron, signed: manifest.signed, updates: manifest.updates,
    manifestSha256: await digest(join(dirname(archive), 'release-manifest.json')) }
  const tree = join(scratch, '程序')
  const profile = join(scratch, '临时 用户')
  const userData = join(profile, 'MaxFoAIchat')
  const allowedRoot = join(userData, 'data', 'deliveries') + sep
  const download = join(profile, reportName)
  mkdirSync(tree)
  mkdirSync(profile)
  const env = sessionEnvironment(profile)
  for (const key in env) if (key.toLowerCase() === 'path') delete env[key]
  env.Path = join(process.env.SystemRoot, 'System32')
  const options = { cwd: tree, env }
  progress('核对安装器嵌入 ZIP 与 --verify')
  await checkInstaller(archive, options)
  progress('解压并核对包内应用、Node 和工作进程')
  runHidden(join(env.Path, 'tar.exe'), ['-xf', archive, '-C', tree], options)
  const { root: app, meta } = await checkImage(tree, manifest)
  assert.equal(runHidden(join(app, 'runtime', 'node.exe'), ['--version'], options), manifest.hostNode)
  verifyWorker(app, profile)
  evidence.image = { verifiedFiles: manifest.files.length, workerVerified: true }
  assert.ok(!existsSync(userData))
  const exe = ordinary(join(tree, 'MaxFoAIchat.exe'))
  const password = randomUUID()
  let first
  for (const stage of ['accept', 'deliver', 'reopen']) {
    progress(({ accept: '首次注册、建群、派工、修订和验收', deliver: '冷启动后手动交付', reopen: '再次启动找回、备份与下载' })[stage])
    const phase = stage === 'accept' ? 'register' : 'login'
    const main = 'journey-' + stage + '.cjs'
    writeFileSync(join(app, main), entrySource(bootstrap, { ...sample, allowedRoot, stage }, download), { flag: 'wx' })
    writeFileSync(ordinary(join(app, 'package.json')), JSON.stringify({ ...meta, main }))
    const started = Date.now()
    runHidden(exe, ['--background', '--disable-error-dialogs', '--disable-background-networking',
      '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + userData], {
      ...options, env: { ...env, MAXFO_CHECK_PHASE: phase, MAXFO_CHECK_PASSWORD: password },
    })
    const marker = ordinary(join(profile, phase + '.ok'))
    const { accountId, folder, passed, failed } = JSON.parse(readFileSync(marker, 'utf8'))
    renameSync(marker, join(profile, stage + '.json'))
    const row = { stage, ms: Date.now() - started, passed, failed, hostExitCode: 0 }
    evidence.stages.push(row)
    if (failed) { current += ' / ' + failed; throw Error('界面验收失败') }
    assert.ok(accountId && folder.startsWith(allowedRoot) && realpathSync.native(folder) === folder)
    first ??= { accountId, folder }
    assert.ok(first.accountId === accountId && first.folder === folder)
    ordinary(join(userData, 'data', 'embedded', 'routing.sqlite'))
    ordinary(join(userData, 'data', 'desktop.vault'))
    ordinary(join(userData, 'versions', manifest.version))
    assert.deepEqual(readdirSync(folder), stage === 'accept' ? [] : [reportName])
    row.deliveredFiles = readdirSync(folder).length
    assert.equal(existsSync(download), stage === 'reopen')
    if (stage === 'accept') continue
    const bytes = readFileSync(ordinary(join(folder, reportName)))
    assert.ok(bytes.equals(Buffer.from(sample.report)))
    row.fileSha256 = sha(bytes)
    if (stage === 'reopen') {
      const copy = readFileSync(ordinary(download))
      assert.ok(copy.equals(bytes))
      evidence.report = { file: reportName, bytes: bytes.length, sha256: sha(bytes), downloadSha256: sha(copy) }
      writeFileSync(join(result, reportName), bytes, { flag: 'wx' })
    }
  }
}

async function main() {
  assert.ok(process.platform === 'win32' && process.arch === 'x64')
  assert.equal(process.argv.length, 3, '用法 node scripts/scenarios/portable-journey/run.mjs <本地构建目录或便携 ZIP>')
  const base = realpathSync.native(tmpdir())
  for (let dir = base; ; dir = dirname(dir)) {
    assert.ok(!existsSync(join(dir, 'node_modules')), '请使用开发目录外的独立临时目录')
    if (dirname(dir) === dir) break
  }
  mkdirSync(output, { recursive: true })
  assert.equal(realpathSync.native(output), output)
  const result = mkdtempSync(join(output, 'run-'))
  const scratch = mkdtempSync(join(base, prefix))
  try {
    await journey(process.argv[2], scratch, result)
    evidence.journey = 'passed'
  } catch (error) {
    evidence.journey = 'failed'
    evidence.stoppedAt = current
    evidence.error = error.code || error.name
    console.error(current, evidence.error, error.stack?.split('\n').find(row => row.includes('portable-journey/run.mjs')))
    process.exitCode = 1
  } finally {
    try { evidence.cleanup = cleanup(scratch, base) }
    catch (error) { evidence.cleanup = { status: 'failed', tempDir: basename(scratch), code: error.code || error.name } }
    const clean = evidence.cleanup.status === 'clean'
    evidence.status = evidence.journey === 'failed' || evidence.cleanup.status === 'failed' ? 'failed'
      : clean ? 'passed' : 'passed-with-ime-logs'
    if (evidence.status === 'failed') process.exitCode = 1
    if (!clean) console.warn('临时目录清理结果', evidence.cleanup)
    evidence.finished = new Date().toISOString()
    writeFileSync(join(result, 'checks.json'), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' })
    console.log(evidence.status, result)
  }
}

if (import.meta.main) await main()
