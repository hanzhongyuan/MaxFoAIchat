import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { accessSync, mkdtempDisposableSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { listenHost, UserError, type WindowSession } from '../../../src/host/http.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { LiveDeskBridge } from './bridge.ts'

const actions = new Set(['login', 'logout', 'state', 'agent.create', 'open', 'read', 'draft',
  'history.page', 'send', 'attachment.download', 'records.list'])

// Do not let the test window reconfigure a provider, import a workspace, add
// a connector, invite another account or authorize a paid relay.
function chatWindow(session: Session): WindowSession {
  return {
    async call(action, input) {
      if (!actions.has(action) || input.relayDisclosure !== undefined || input.shared === true) {
        throw new UserError('本次测试仅开放本机单聊和合成文本附件')
      }
      return session.call(action, input)
    },
    close: () => session.close(),
  }
}

function builtinVectors() {
  // The host pins its vector source on first use. Never open a personal vector file.
  const previous = process.env.MAXFO_VECTORS_FILE
  delete process.env.MAXFO_VECTORS_FILE
  try { assert.equal(embeddingInfo().kind, 'builtin', '请用独立的 Node 进程启动本次测试') }
  finally { if (previous !== undefined) process.env.MAXFO_VECTORS_FILE = previous }
}

export async function startDesk({ createAgent = true } = {}) {
  const webRoot = resolve(import.meta.dirname, '../../../dist')
  accessSync(join(webRoot, 'index.html'))
  builtinVectors()
  const cleanup = new AsyncDisposableStack()
  try {
    const bridge = new LiveDeskBridge()
    const temp = cleanup.use(mkdtempDisposableSync(join(dirname(bridge.outputDir), 'private-')))
    const db = new SqliteStore()
    cleanup.defer(() => db.close())
    const cloud = createCloud(db, { files: { objectRoot: join(temp.path, 'objects') } })
    const config = installation(temp.path, 'embedded')
    cleanup.defer(() => { config.master.fill(0) })
    config.modelPort = { fetch: bridge.fetch, timeoutMs: bridge.timeoutMs }

    const username = '本机试用者' + randomUUID().slice(0, 8)
    const password = randomUUID()
    const setup = new Session(config, cloud)
    let agentName: string
    try {
      const { data } = await setup.call('register', { username, password })
      const template = data.templates?.find(row => row.id === 'assistant')
      const settings = data.settings
      assert.ok(template && settings && data.agents.length === 0)
      agentName = template.name
      await setup.call('settings.save', { settings: {
        ...settings, notifications: false, model: {
          ...settings.model, provider: 'local', roles: ['chat'], model: bridge.model, endpoint: bridge.endpoint,
        },
      } })
      if (createAgent) {
        const { data: state } = await setup.call('agent.create', {
          requestId: randomUUID(), templateId: template.id, name: template.name, role: template.role,
        })
        assert.ok(state.conversations.some(room => room.kind === 'ai' && room.id === state.activeId))
      }
    } finally { await setup.close() }

    const app = await listenHost({ webRoot, open: () => chatWindow(new Session(config, cloud)) })
    cleanup.defer(() => app.close())
    cleanup.defer(() => bridge.close())
    return {
      baseUrl: app.url, account: { username, password, agentName }, outputDir: bridge.outputDir,
      close: () => cleanup.disposeAsync(),
    }
  } catch (error) {
    await cleanup.disposeAsync()
    throw error
  }
}

if (import.meta.main) {
  const desk = await startDesk()
  const { username, password, agentName } = desk.account
  console.log('本机测试窗口', desk.baseUrl)
  console.log('临时账号', username, '临时密码', password)
  console.log('登录后选择', agentName, '。仅使用合成资料，按 Ctrl+C 结束。')
  console.log('本次会话目录', desk.outputDir)
  const stop = () => { void desk.close().catch(error => { console.error(error); process.exitCode = 1 }) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}
