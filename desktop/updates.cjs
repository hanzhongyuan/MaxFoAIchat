'use strict'

const fs = require('node:fs')
const { join, isAbsolute, dirname } = require('node:path')
const { createHash } = require('node:crypto')
const semver = require('semver')

const TARGETS = {
  'win32-x64': {
    platform: 'win32-x64',
    targetName: 'MaxFoAIchat-win-x64-Setup.exe',
    extension: '.exe',
    filterName: '安装程序',
    saveName: version => 'MaxFoAIchat-' + version + '-Setup.exe',
  },
  'darwin-arm64': {
    platform: 'darwin-arm64',
    targetName: 'MaxFoAIchat-darwin-arm64.dmg',
    extension: '.dmg',
    filterName: '磁盘映像',
    saveName: version => 'MaxFoAIchat-' + version + '-darwin-arm64.dmg',
  },
  'darwin-x64': {
    platform: 'darwin-x64',
    targetName: 'MaxFoAIchat-darwin-x64.dmg',
    extension: '.dmg',
    filterName: '磁盘映像',
    saveName: version => 'MaxFoAIchat-' + version + '-darwin-x64.dmg',
  },
}

function updateTarget(platform = process.platform + '-' + process.arch) {
  const spec = TARGETS[platform]
  if (!spec) throw new Error('更新包不适用于当前平台或数据格式')
  return spec
}

// The publisher and repository come from the application build, never from
// chat messages, the renderer, a feed response, or mutable user preferences.
function parseChannel(repository, rootBytes) {
  const url = new URL(repository)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('更新源必须为独立的 HTTPS 仓库')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  if (!rootBytes.length || rootBytes.length > 512000) throw new Error('受信根大小无效')
  const root = JSON.parse(rootBytes.toString('utf8'))
  if (root.signed?._type !== 'root' || !root.signatures?.length ||
      Object.values(root.signed.keys ?? {}).some(key => key.keyval?.private !== undefined)) {
    throw new Error('请提供公开的 TUF 根元数据')
  }
  return { url: url.href, rootBytes }
}

function readChannel() {
  const path = join(__dirname, 'update-source.json')
  if (!fs.existsSync(path)) return null
  const config = JSON.parse(fs.readFileSync(path, 'utf8'))
  return parseChannel(config.repository, fs.readFileSync(join(__dirname, 'trusted-root.json')))
}

function updater(channel, metadataDir) {
  const { Updater } = require('tuf-js')
  return new Updater({
    metadataDir, metadataBaseUrl: new URL('metadata/', channel.url).href,
    targetBaseUrl: new URL('targets/', channel.url).href,
    config: { fetchRetries: 1, fetchTimeout: 30000 },
  })
}

function prepare(channel, profile) {
  const id = createHash('sha256').update(channel.url).digest('hex').slice(0, 24)
  const metadataDir = join(profile, 'tuf-' + id)
  fs.mkdirSync(metadataDir, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(metadataDir).isDirectory()) throw new Error('更新目录不可用')
  const seed = join(metadataDir, 'root.json')
  // Do not silently replace a rotated root or reset a partially missing cache.
  if (fs.readdirSync(metadataDir).length === 0) {
    fs.writeFileSync(seed, channel.rootBytes, { mode: 0o600, flag: 'wx', flush: true })
  }
  for (const file of fs.readdirSync(metadataDir)) {
    const info = fs.lstatSync(join(metadataDir, file))
    if (!info.isFile() || info.nlink !== 1) throw new Error('更新记录异常')
  }
  if (!fs.existsSync(seed)) throw new Error('受信根丢失')
  return metadataDir
}

function candidate(target, current, platform = process.platform + '-' + process.arch) {
  if (!target) return null
  const spec = updateTarget(platform)
  const { version, platform: targetPlatform, format } = target.custom
  if (target.path !== spec.targetName || !Number.isSafeInteger(target.length) ||
      target.length < 1 || target.length > 1024 * 1024 * 1024 ||
      !/^[a-f0-9]{64}$/.test(target.hashes.sha256 ?? '') ||
      targetPlatform !== spec.platform || format !== 1 || !semver.valid(version) ||
      !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('更新包不适用于当前平台或数据格式')
  return semver.gt(version, current) ? target : null
}

async function checkUpdate(channel, profile, current, factory = updater, platform = process.platform + '-' + process.arch) {
  if (!channel) return null
  const spec = updateTarget(platform)
  const metadataDir = prepare(channel, profile)
  const check = async () => {
    const client = factory(channel, metadataDir)
    await client.refresh()
    return { client, target: candidate(await client.getTargetInfo(spec.targetName), current, platform) }
  }
  const { target } = await check()
  if (!target) return null
  return {
    version: target.custom.version,
    extension: spec.extension.slice(1),
    filterName: spec.filterName,
    defaultName: spec.saveName(target.custom.version),
    async save(path) {
      if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || !path.toLowerCase().endsWith(spec.extension) ||
          !fs.lstatSync(dirname(path)).isDirectory() || fs.existsSync(path)) {
        throw new Error('请选择本机未被占用的安装包文件名')
      }
      // The offer may be old by the time the user chooses to download.
      const fresh = await check()
      if (!fresh.target || !fresh.target.equals(target)) throw new Error('所选更新已变化，请重新检查')
      const temp = fs.mkdtempSync(join(profile, 'update-'))
      const file = join(temp, 'payload')
      try {
        await fresh.client.downloadTarget(fresh.target, file)
        await target.verify(fs.createReadStream(file))
        fs.copyFileSync(file, path, fs.constants.COPYFILE_EXCL)
      } finally {
        fs.rmSync(file, { force: true })
        fs.rmdirSync(temp)
      }
    },
  }
}

module.exports = { parseChannel, readChannel, checkUpdate, candidate, updateTarget }
