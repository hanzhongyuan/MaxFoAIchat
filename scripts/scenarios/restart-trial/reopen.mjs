// One fresh desktop host process, restricted to this trial's temporary directory and loopback.
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'

assert.ok(process.connected)
const [setup] = await once(process, 'message')
const { staged, name, tempName, address, vault, credentials, recoveryKey, conversationId } = setup
assert.ok(['old','next'].includes(name))
assert.match(tempName, /^data-[A-Za-z0-9]{6}$/)
assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/?$/)
assert.equal(credentials.username, '换机复测')
const root = realpathSync.native(fileURLToPath(new URL('../../../artifacts/restart-trial/' +
  (staged ? 'staged/' : ''), import.meta.url)))
const target = realpathSync.native(join(root, tempName, name))
assert.equal(dirname(dirname(target)), root)
assert.equal(basename(dirname(target)), tempName)
assert.equal(basename(target), name)
const source = new URL(staged ? '../../../.cache/return-project-dev/src/' : '../../../src/', import.meta.url)
const { createCloudClient } = await import(new URL('cloud/index.ts', source))
const { Session } = await import(new URL('host/session.ts', source))
const { installation } = await import(new URL('host/config.ts', source))
const config = installation(target, 'remote', vault)
let modelRequests = 0
config.modelPort = { fetch: async () => { modelRequests++; throw new Error('重启核对期间不应有模型调用') } }
const session = new Session(config, createCloudClient(address))
const call = (action, input = {}) => session.call(action, { requestId: randomUUID(), ...input })
let result
try {
  if ((await call('login', credentials)).data.session.locked) await call('unlock', { recoveryKey })
  const { data } = await call('open', { conversationId })
  const project = data.projects.find(item => item.conversationId === conversationId)
  const list = (await call('outbound.list')).result.items
  result = { deviceId: data.session.deviceId, pid: process.pid, control: project.control,
    tasks: project.tasks.map(({ id, status }) => ({ id, status })),
    mail: list.map(({ status, attempts }) => ({ status, attempts })) }
} finally { await session.close() }
process.send({ ...result, modelRequests }, () => process.disconnect())
