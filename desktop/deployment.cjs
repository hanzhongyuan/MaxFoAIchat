'use strict'

const { basename, join } = require('node:path')
const { serviceHome } = require('./host.cjs')

// Only a public origin goes into the distributed package. Reject credentials,
// API paths and URL suffixes, including empty query strings and fragments.
function pinnedOrigin(value) {
  const invalid = () => new Error('请提供完整的 HTTPS 服务地址，例如 https://chat.example.com')
  if (typeof value !== 'string' || !/^https:\/\/[a-z0-9.-]+(?::\d+)?\/?$/i.test(value)) throw invalid()
  let url
  try { url = new URL(value) } catch { throw invalid() }
  if (url.port === '0' || url.hostname.length > 253 ||
      !url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw invalid()
  return url.origin
}

function deployment(base, meta, configured) {
  const fixed = Object.hasOwn(meta, 'maxfoCloudUrl')
  if (Object.hasOwn(meta, 'maxfoStandalone')) {
    if (meta.maxfoStandalone !== true || fixed) throw new Error('单机版不能配置协作服务器')
    return {
      standalone: true, fixed: false, endpoint: undefined,
      home: join(base, 'standalone'), profile: join(base, 'window-standalone'),
      appId: 'MaxFoAIchat.Standalone', label: 'MaxFoAIchat 单机版',
    }
  }
  const endpoint = fixed ? pinnedOrigin(meta.maxfoCloudUrl) : configured
  const home = serviceHome(base, endpoint)
  // Chromium's single-instance lock uses userData. Keep it separate from the
  // existing service store so a packaged cloud client can reuse prior devices.
  const id = endpoint ? basename(home).slice('service-'.length) : ''
  return {
    endpoint, home, fixed,
    profile: id ? join(base, 'window-' + id) : base,
    appId: id ? 'MaxFoAIchat.Cloud.' + id : 'MaxFoAIchat',
    label: endpoint ? 'MaxFoAIchat · ' + new URL(endpoint).host : 'MaxFoAIchat',
  }
}

module.exports = { pinnedOrigin, deployment }
