import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { open, seal } from '../app/sync/envelope.ts'
import { SyncClient } from '../app/sync/index.ts'
import { createCloud } from '../cloud/index.ts'
import { SqliteStore } from '../kernel/store/index.ts'
import { installation, type Installation } from './config.ts'

const username = '本机用户'
const context = (config: Installation) => ['maxfo.standalone.1', config.deviceId]
const invalid = () => new Error('无法核对本机工作台身份，请恢复原设备密钥和数据目录。原有资料已保留。')
interface Identity {
  accountId: string
  password: string
  stores: string[]
}

function checkFile(path: string, limit = Infinity) {
  const file = lstatSync(path, {throwIfNoEntry:false})
  if (!file?.isFile() || file.nlink !== 1 || !file.size || file.size > limit) throw invalid()
}

// Registration writes to both the embedded service and the device stores.
// Publish them together, only after the trusted identity and its local keys
// have committed. An abandoned setup has never accepted a user operation.
async function initialize(root: string, target: string, vault: string) {
  const temporary = mkdtempSync(join(root, '.setup-'))
  const config = installation(temporary, 'embedded', vault)
  const accounts = join(temporary, 'accounts')
  let db: SqliteStore | undefined
  try {
    db = new SqliteStore(join(temporary, 'embedded', 'routing.sqlite'))
    const local = createCloud(db)
    const client = new SyncClient({
      call:local.call, deviceId:config.deviceId, masterKey:config.master,
      openStore:key => SqliteStore.forAccount(accounts, key),
    })
    const password = randomBytes(32).toString('base64url')
    let accountId: string
    try {
      const created = await client.register(username, password)
      if (created.locked || !created.trusted) throw invalid()
      accountId = created.accountId
    } finally { await client.logout() }
    const stores = readdirSync(accounts).filter(name => name.endsWith('.sqlite'))
    const identity: Identity = {accountId, password, stores}
    writeFileSync(join(temporary, 'identity.sealed'), seal(config.master, context(config), identity),
      {flag:'wx', flush:true, mode:0o600})
  } finally {
    config.master.fill(0)
    db?.close()
  }
  if (dirname(realpathSync.native(temporary)) !== root || dirname(target) !== root ||
      lstatSync(target, {throwIfNoEntry:false})) throw invalid()
  renameSync(temporary, target)
}

/** The parent desktop supplies its OS-protected vault and window handshake.
 * A legacy profile is never searched for an account or enrolled automatically. */
export async function standaloneProfile(home: string, secret?: string, vault?: string) {
  if (!secret || secret.trim().length < 24 || !vault || Buffer.from(vault, 'base64').length !== 32 ||
      Buffer.from(vault, 'base64').toString('base64') !== vault) throw new Error('单机版需要桌面窗口和设备密钥')
  const path = resolve(home)
  mkdirSync(path, {recursive:true, mode:0o700})
  if (!lstatSync(path).isDirectory() || readdirSync(path).some(name =>
    name !== 'desktop.vault' && name !== 'personal' && !/^\.setup-[A-Za-z0-9]{6}$/.test(name))) throw invalid()
  const root = realpathSync.native(path)
  const target = join(root, 'personal')
  if (!lstatSync(target, {throwIfNoEntry:false})) await initialize(root, target, vault)
  for (const directory of [target, join(target, 'embedded'), join(target, 'accounts')]) {
    if (!lstatSync(directory, {throwIfNoEntry:false})?.isDirectory()) throw invalid()
  }
  checkFile(join(target, 'device.id'), 1024)
  checkFile(join(target, 'embedded', 'routing.sqlite'))
  const record = join(target, 'identity.sealed')
  checkFile(record, 4096)
  const config = installation(target, 'embedded', vault)
  try {
    const bytes = readFileSync(record, 'utf8')
    const read = () => open<Identity>(config.master, context(config), bytes)
    const {accountId, password, stores} = read()
    if (!accountId || !/^[\w-]{43}$/.test(password) || !Array.isArray(stores) || stores.length !== 2 ||
        stores.some(name => !/^[a-f0-9]{64}\.sqlite$/.test(name))) throw invalid()
    for (const name of stores) checkFile(join(target, 'accounts', name))
    return {
      config,
      async enter(client: SyncClient) {
        const session = await client.login(username, read().password)
        if (!session.trusted || session.locked || session.accountId !== accountId || session.identityVersion !== 1) throw invalid()
      },
    }
  } catch {
    config.master.fill(0)
    throw invalid()
  }
}
