'use strict'

const fs = require('node:fs')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')
const { deployment, pinnedOrigin } = require('./deployment.cjs')

// A local address book for one cloud distribution. Only service origins are
// shared across its profiles. Account data and device keys stay in serviceHome.
function serverOrigin(input) {
  if (typeof input !== 'string' || input.length > 300) throw new Error('服务器地址无效')
  const value = input.trim().replace(/^https:\/\//i, '')
  const origin = pinnedOrigin('https://' + value)
  // Do not silently reinterpret abbreviated, hexadecimal or octal IPv4 hosts.
  if (new URL(origin).hostname !== value.split(/[:/]/, 1)[0].toLowerCase()) throw new Error('服务器地址无效')
  return origin
}

async function checkServer(origin) {
  const { createCloudClient } = require('../src/cloud/server/client.ts')
  const service = createCloudClient(origin)
  const reply = await service.call('auth.emailStatus', {})
  return typeof reply?.enabled === 'boolean'
}

function serverBook(base, installed, check = checkServer) {
  if (!installed.fixed) return
  const primary = installed.endpoint
  const file = join(base, installed.appId + '-servers.json')
  let current = primary
  let saved = []
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (stat?.isFile() && stat.nlink === 1 && stat.size <= 64 * 1024) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (data.version === 1 && Array.isArray(data.saved) && data.saved.length <= 100) {
        const origins = data.saved.map(serverOrigin)
        saved = [...new Set(origins)].filter(item => item !== primary)
        if (saved.includes(data.current)) current = data.current
      }
    }
  } catch { /* A damaged address book must never block access to the packaged service. */ }

  function write(active, entries) {
    const temp = join(base, 'servers-' + randomUUID() + '.tmp')
    const data = JSON.stringify({ version: 1, current: active, saved: entries })
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true })
    try { fs.renameSync(temp, file) }
    catch (error) { fs.rmSync(temp, { force: true }); throw error }
    saved = entries
  }

  const list = () => ({ current, primary, saved: [...saved] })
  return {
    target: current === primary ? installed : deployment(base, { maxfoCloudUrl: current }),
    list,
    async prepare(input) {
      let origin
      try { origin = serverOrigin(input) }
      catch { return { error: '请填写域名或 HTTPS 根地址，可带端口，请勿包含账号、路径或参数。' } }
      if (origin === current) return { current: true }
      if (origin !== primary && !saved.includes(origin)) {
        if (saved.length >= 100) return { error: '已保存 100 台服务器，请先移除不用的地址。' }
        let valid = false
        try { valid = await check(origin) } catch { /* Do not return network details or remote errors. */ }
        if (!valid) return { error: '无法连接这台 MaxFoAIchat 服务器，请检查地址、网络和 HTTPS 证书。' }
      }
      // The window still belongs to the previous service until relaunch.
      return { save: () => write(origin, origin === primary ? saved : [origin, ...saved.filter(item => item !== origin)]) }
    },
    forget(origin) {
      if (origin === current || !saved.includes(origin)) throw new Error('请选择其他已保存的服务器')
      write(current, saved.filter(item => item !== origin))
      return list()
    },
    recover() {
      if (current !== primary) write(primary, saved)
    },
  }
}

module.exports = { serverOrigin, serverBook }
