import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stageNode } from '../desktop/node-runtime.mjs'
import { buildServer, readText, writeArchive } from './package.mjs'

// Only copy reviewed runtime files, even inside a locked package. For example,
// pg-protocol/dist also contains tests and a benchmark with a plain .js name.
const modules = {
  // The two server entry points import Nodemailer through ESM only.
  nodemailer: ('package.json errors.js nodemailer.js package-info.js addressparser/index.js addressparser/parser.js ' +
    'base64/index.js dkim/index.js dkim/message-parser.js dkim/relaxed-body.js dkim/sign.js fetch/index.js ' +
    'json-transport/index.js mail-composer/index.js mailer/index.js mailer/list-headers.js mailer/mail-message.js ' +
    'mime-funcs/index.js mime-funcs/mime-types.js mime-node/index.js mime-node/last-newline.js mime-node/le-unix.js ' +
    'mime-node/le-windows.js punycode/index.js qp/index.js sendmail-transport/index.js ses-transport/index.js ' +
    'shared/config.js shared/index.js shared/line-breaks.js shared/objects.js shared/skip-above.js shared/url.js ' +
    'smtp-connection/data-stream.js smtp-connection/http-proxy-client.js smtp-connection/index.js ' +
    'smtp-connection/server-message-id.js smtp-pool/index.js smtp-pool/pool-resource.js smtp-transport/index.js ' +
    'stream-transport/index.js well-known/index.js well-known/services.js xoauth2/index.js')
    .split(' ').map(file => 'dist/esm/' + file).join(' ') + ' dist/well-known/services.json',
  pg: 'esm/index.mjs lib/index.js lib/client.js lib/connection-parameters.js lib/connection.js ' +
    'lib/defaults.js lib/query.js lib/result.js lib/stream.js lib/type-overrides.js lib/utils.js ' +
    'lib/crypto/cert-signatures.js lib/crypto/sasl.js lib/crypto/utils.js',
  'pg-cloudflare': 'dist/empty.js dist/index.js esm/index.mjs',
  'pg-connection-string': 'index.js esm/index.mjs',
  'pg-int8': 'index.js',
  'pg-pool': 'index.js esm/index.mjs',
  'pg-protocol': 'esm/index.js dist/index.js dist/buffer-reader.js dist/buffer-writer.js ' +
    'dist/messages.js dist/parser.js dist/serializer.js',
  'pg-types': 'index.js lib/arrayParser.js lib/binaryParsers.js lib/builtins.js lib/textParsers.js',
  pgpass: 'lib/index.js lib/helper.js',
  'postgres-array': 'index.js',
  'postgres-bytea': 'index.js',
  'postgres-date': 'index.js',
  'postgres-interval': 'index.js',
  split2: 'index.js',
  ws: 'index.js wrapper.mjs lib/buffer-util.js lib/constants.js lib/event-target.js lib/extension.js ' +
    'lib/limiter.js lib/permessage-deflate.js lib/receiver.js lib/sender.js lib/stream.js ' +
    'lib/subprotocol.js lib/validation.js lib/websocket-server.js lib/websocket.js',
  xtend: 'immutable.js mutable.js',
}

function addDependencies(root, files) {
  const { packages } = JSON.parse(files.get('package-lock.json'))
  for (const [path, locked] of Object.entries(packages)) {
    if (!path) continue
    const name = path.split('/').at(-1)
    if (!/^(node_modules\/[a-z0-9-]+)(\/node_modules\/[a-z0-9-]+)*$/.test(path) ||
        !Object.hasOwn(modules, name) || locked.dev) throw new Error('请核对服务器运行依赖清单 ' + path)
    const read = file => readText(root, path + '/' + file)
    const pkg = JSON.parse(read('package.json'))
    if (pkg.name !== name || pkg.version !== locked.version || pkg.license !== locked.license ||
        !(name === 'nodemailer' ? pkg.license === 'MIT-0' : ['ISC', 'MIT'].includes(pkg.license))) {
      throw new Error('运行依赖与锁文件不符 ' + path)
    }
    if (name === 'nodemailer') {
      if (pkg.exports?.['.']?.import !== './dist/esm/nodemailer.js') throw new Error('发信依赖入口已变更')
      pkg.main = pkg.exports['.'].import
      pkg.exports = { '.': pkg.main }
    }
    const { version, type, main, exports, license } = pkg
    files.set(path + '/package.json', JSON.stringify({ name, version, type, main, exports, license }, null, 2) + '\n')
    for (const file of modules[name].split(' ')) files.set(path + '/' + file, read(file))

    // These two packages publish their MIT notice as the last README section.
    const notice = name === 'pg-types' || name === 'pgpass'
      ? read('README.md').match(/^## license\s+([\s\S]+)$/im)?.[1]
      : read(name.startsWith('postgres-') ? 'license' : 'LICENSE')
    if (!notice || !/Copyright/i.test(notice) || !/Permission/i.test(notice)) {
      throw new Error('缺少运行依赖的许可声明 ' + name)
    }
    files.set(path + '/LICENSE', notice)
  }
}

const start = [
  '@echo off',
  'setlocal',
  'cd /d "%~dp0" || exit /b 1',
  'chcp 65001 >nul',
  'title MaxFoAIchat Server',
  '"%~dp0runtime\\node.exe" src\\cloud\\main.ts',
  'if errorlevel 1 (',
  '  pause',
  '  exit /b 1',
  ')',
  '',
].join('\r\n')

const guide = [
  '\uFEFFMaxFoAIchat 服务器 · Windows x64 便携版',
  '',
  '请先完整解压到本机可写目录。已内置 Node.js ' + process.version + ' 和运行依赖，无需另行安装。',
  '双击 server-maintenance.cmd 打开本机维护页面。请勿转发窗口中的临时链接。',
  '双击 server-start.cmd 启动协作服务。两项程序各自独立，可在对应窗口按 Ctrl+C 退出。',
  '',
  '默认数据库是 SQLite，仅供本机测试。业务数据保存在 .local\\cloud，备份保存在 .local\\server-backups。',
  '维护已有服务器时，请先核对 MAXFO_CLOUD_DATA 和数据库连接，确保两项程序使用同一份业务数据。',
  '如果连接参数只在终端中设置，请从配置相同的终端分别运行两个脚本。双击脚本不会继承终端里的临时设置。',
  '可用 MAXFO_BACKUP_DIR 指定独立备份目录。请勿将含业务数据或备份的解压目录转发给他人。',
  '操作说明见 ops\\cloud\\MAINTENANCE.md，PostgreSQL 和网络部署见 ops\\cloud\\README.md。',
  '',
  'Node.js 的许可声明见 runtime\\LICENSE，各运行依赖的许可声明见 node_modules 下相应目录的 LICENSE。',
  '',
].join('\r\n')

export async function buildWindows(root = resolve(import.meta.dirname, '../..')) {
  const { version, files } = buildServer(root)
  addDependencies(root, files)
  // Reuse the desktop build's pinned Windows x64 binary and full license checks.
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'maxfo-server-node-'))
  await stageNode(scratch.path)
  for (const path of ['runtime/node.exe', 'runtime/LICENSE', 'runtime/node.sha256']) {
    files.set(path, readFileSync(join(scratch.path, path)))
  }
  files.set('server-start.cmd', start)
  files.set('README-Windows.txt', guide)
  return { version, files }
}

if (import.meta.main) {
  const { version, files } = await buildWindows()
  writeArchive('maxfo-server-win32-x64-' + version + '.zip', files)
}
