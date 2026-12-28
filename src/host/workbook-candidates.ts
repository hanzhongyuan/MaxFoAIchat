import { posix } from 'node:path'
import { Workspace, WorkspaceError, digest, safePath, type Binding, type Candidate } from '../app/workspace/index.ts'
import { capture, locate, pathKey, sameFile } from '../app/workspace/paths.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Input } from '../shared/api.ts'
import type { WorkbookCandidate, WorkbookCopy, WorkbookPair } from '../shared/workbook-candidates.ts'
import { id, string } from './config.ts'
import { UserError } from './http.ts'

interface Options {
  accountId: string
  deviceId: string
  workspace: () => string
  authorize: (conversationId: string) => Promise<boolean>
  canRun: (conversationId: string) => boolean
}

interface Context {
  owner: string
  projectId: string
  bucket: string
  ws: Workspace
  root: Binding
}

interface Entry {
  id: string
  ids: [string, string]
}

const fields: Record<string, string[]> = {
  'workbook.list': [],
  'workbook.import': ['path', 'sources', 'confirmed'],
  'workbook.get': ['id'],
  'workbook.saveAs': ['id', 'candidateId', 'version', 'path', 'confirmed'],
}
const limit = 32 * 1024 * 1024
const invalid = '请核对本项目的工作簿候选、来源和版本'
const denied = '请核对原工作区设备、本机项目调度资格与交付授权'

function workbookPath(raw: unknown) {
  const path = safePath(string(raw, 4096))
  if (posix.extname(path).toLowerCase() !== '.xlsx' || /\p{Cf}/u.test(path)) {
    throw new UserError('请选择工作区内的 .xlsx 工作簿')
  }
  return path
}

// Recognize ordinary OOXML packages by their ZIP directory. Do not extract parts,
// follow relationships, evaluate formulas or infer the meaning of any edits.
function workbookPackage(data: Buffer) {
  let end = data.length - 22
  const min = Math.max(0, end - 65535)
  while (end >= min && (data.readUInt32LE(end) !== 0x06054b50 ||
    end + 22 + data.readUInt16LE(end + 20) !== data.length)) end--
  if (end < min || data.readUInt32LE(0) !== 0x04034b50 || data.readUInt32LE(end + 4) !== 0) return false
  const count = data.readUInt16LE(end + 10)
  const offset = data.readUInt32LE(end + 16)
  if (count !== data.readUInt16LE(end + 8) || offset + data.readUInt32LE(end + 12) !== end) return false
  const required = new Set(['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels'])
  let sheet = false
  let at = offset
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || data.readUInt32LE(at) !== 0x02014b50 || (data.readUInt16LE(at + 8) & 1)) return false
    const length = data.readUInt16LE(at + 28)
    const local = data.readUInt32LE(at + 42)
    if (local + 30 + length > offset || data.readUInt32LE(local) !== 0x04034b50 ||
      data.readUInt16LE(local + 26) !== length || (data.readUInt16LE(local + 6) & 1) ||
      local + 30 + length + data.readUInt16LE(local + 28) + data.readUInt32LE(at + 20) > offset) return false
    const raw = data.subarray(at + 46, at + 46 + length)
    if (!raw.equals(data.subarray(local + 30, local + 30 + length))) return false
    const name = raw.toString('utf8')
    if (/\/vbaProject\.bin$/i.test(name)) return false
    if (data.readUInt32LE(at + 24) > 0) {
      required.delete(name)
      if (/^xl\/worksheets\/[^/]+\.xml$/.test(name)) sheet = true
    }
    at += 46 + length + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32)
  }
  return at === end && !required.size && sheet
}

function readWorkbook(ws: Workspace, path: string) {
  const file = ws.snapshot(path)
  if (!workbookPackage(file.content)) throw new UserError('请选用完整、未加密的标准 .xlsx 工作簿')
  return file
}

function pairId(bucket: string, path: string, version: string, sources: { path: string, version: string }[]) {
  return digest(JSON.stringify([bucket, path, version, sources.map(s => [s.path, s.version])]))
}

function inspect({ ws, root, owner, projectId, bucket }: Context, entry: Entry, verifyBytes: boolean): WorkbookPair {
  const [first, second] = entry.ids.map(key => ws.candidate(key))
  const base = first.baseline
  if (!base || !sameFile(base, second.baseline) || first.parentIdentity !== second.parentIdentity ||
    first.id === second.id || base.bytes !== second.baseline?.bytes) throw new UserError(invalid)
  function candidate(c: Candidate, i: number): WorkbookCandidate {
    const source = c.sources[0]
    if (c.id !== entry.ids[i] || c.taskId !== 'local-workbook-' + entry.id + '-' + i ||
      c.projectId !== projectId || c.authorId !== owner || c.bindingId !== root.id ||
      c.path !== first.path || c.type !== 'xlsx' || c.operation !== 'replace' ||
      c.deliveryId || c.supersededBy || c.parents.length || c.sources.length !== 1 ||
      source?.version !== c.version || c.bytes <= 0 || c.bytes > limit) throw new UserError(invalid)
    if (verifyBytes) ws.preview(c.id)
    return { id: c.id, source: source.path, version: c.version, bytes: c.bytes }
  }
  const candidates: WorkbookPair['candidates'] = [candidate(first, 0), candidate(second, 1)]
  if (entry.id !== pairId(bucket, first.path, base.version, [...first.sources, ...second.sources])) {
    throw new UserError(invalid)
  }
  return { id: entry.id, path: first.path, baseVersion: base.version, baseBytes: base.bytes,
    createdAt: first.createdAt, candidates }
}

/** Desk checks the human owner. Every command also requires the original device's live delivery permission. */
export class HostWorkbookCandidates {
  readonly #db: Store
  readonly #options: Options

  constructor(db: Store, options: Options) {
    this.#db = db
    this.#options = options
  }

  async command(action: string, input: Input) {
    input = { ...input }
    if (!Object.hasOwn(fields, action) || Object.keys(input).some(key =>
      !['conversationId', 'requestId', ...fields[action]].includes(key))) throw new UserError(invalid)
    if (Array.isArray(input.sources)) input.sources = [...input.sources]
    const projectId = id(input.conversationId)
    const options = this.#options
    const { accountId: owner, deviceId } = options
    const directory = options.workspace()
    const allowed = () => options.workspace() === directory && options.deviceId === deviceId &&
      options.accountId === owner && options.canRun(projectId) === true
    if (!deviceId || !directory || await options.authorize(projectId) !== true || !allowed()) throw new UserError(denied)
    const ws = new Workspace(this.#db, { ownerId: owner, projectId, maxBytes: limit,
      authorize: request => request.actorId === owner && allowed() &&
        (['bind', 'read', 'preview', 'propose'].includes(request.action) ||
          action === 'workbook.saveAs' && request.operation === 'create' &&
          ['accept', 'approve', 'commit', 'review'].includes(request.action)) })
    const bind = (): Context => {
      const root = ws.bind(directory, owner)
      const bucket = 'host.workbooks.' + digest(JSON.stringify([owner, deviceId, projectId, root.id]))
      return { ws, root, owner, projectId, bucket }
    }
    try {
      if (action === 'workbook.import') return this.#db.transaction(() => this.#import(bind(), input))
      // Only an explicit import may establish the project's initial binding.
      if (!ws.binding()) {
        if (action === 'workbook.list') return []
        throw new UserError(invalid)
      }
      const context = bind()
      if (action === 'workbook.list') {
        return this.#db.list<Entry>(context.bucket).reverse().map(entry => inspect(context, entry, false))
      }
      const entry = this.#db.get<Entry>(context.bucket, id(input.id))
      if (!entry || entry.id !== input.id) throw new UserError(invalid)
      const pair = inspect(context, entry, action === 'workbook.get')
      if (action === 'workbook.get') return pair
      return this.#save(context, pair, input)
    } catch (error) {
      if (error instanceof WorkspaceError && action === 'workbook.saveAs' && error.code === 'baseline') {
        throw new UserError('另存路径已被占用或目录已变化，请核对后选择新的文件名')
      }
      if (error instanceof WorkspaceError) throw new UserError(error.message)
      throw error
    }
  }

  #import(context: Context, input: Input) {
    const { ws, owner, bucket } = context
    if (input.confirmed !== true || !Array.isArray(input.sources) || input.sources.length !== 2) {
      throw new UserError('请确认原件和两份完整候选的相对路径')
    }
    const path = workbookPath(input.path)
    const paths = input.sources.map(workbookPath)
    if (new Set([path, ...paths].map(pathKey)).size !== 3) throw new UserError('请选择三个不同的文件')
    const { version: baseVersion } = readWorkbook(ws, path)
    const files = paths.map(source => ({ path: source, ...readWorkbook(ws, source) }))
    const key = pairId(bucket, path, baseVersion, files)
    const prior = this.#db.get<Entry>(bucket, key)
    if (prior) return inspect(context, prior, true)
    const propose = (i: number) => {
      const { path: source, content, version } = files[i]
      return ws.propose({ taskId: 'local-workbook-' + key + '-' + i, authorId: owner, path, content,
        expectedVersion: baseVersion, sources: [{ path: source, version }] }).id
    }
    const entry: Entry = { id: key, ids: [propose(0), propose(1)] }
    const pair = inspect(context, entry, true)
    this.#db.set(bucket, key, entry)
    return pair
  }

  #save({ ws, owner, root, bucket, projectId }: Context, pair: WorkbookPair, input: Input): WorkbookCopy {
    if (input.confirmed !== true) throw new UserError('请确认要另存的版本和新文件名')
    const selected = pair.candidates.find(c => c.id === input.candidateId && c.version === input.version)
    if (!selected) throw new UserError(invalid)
    const path = workbookPath(input.path)
    if ([pair.path, ...pair.candidates.map(c => c.source)].some(name => pathKey(name) === pathKey(path))) {
      throw new UserError('请为副本指定新路径，保留原件和两份来源')
    }
    // The source files may have moved. Only use the immutable, digest-checked local version.
    const content = ws.preview(selected.id)
    const taskId = 'workbook-copy-' + digest(JSON.stringify([bucket, selected.id, path]))
    const requestId = 'workbook-copy-' + digest(JSON.stringify([bucket, id(input.requestId ?? taskId)]))
    const evidence = '群主核对工作簿并确认另存副本 ' + selected.id
    const copy = this.#db.transaction(() => {
      const pending = ws.pending().map(i => ws.candidate(i.candidateId)).find(c => c.taskId === taskId)
      const c = pending ?? ws.propose({ taskId, authorId: owner, path, content, expectedVersion: null, requestId })
      if (c.operation !== 'create' || c.baseline || c.bindingId !== root.id || c.taskId !== taskId ||
        c.authorId !== owner || c.path !== path || c.version !== selected.version || c.bytes !== selected.bytes ||
        c.projectId !== projectId || c.type !== 'xlsx') throw new UserError(invalid)
      if (pending || c.deliveryId) return c
      ws.accept(c.id, owner, evidence)
      return ws.approve(c.id, owner)
    })
    const done = ws.commit(copy.id, owner, { requestId })
    const file = capture(locate(root, path).full, limit)
    if (done.candidateId !== copy.id || done.operation !== 'create' || done.version !== selected.version ||
      done.projectId !== projectId || done.taskId !== taskId || done.id !== done.receipt.operationId ||
      done.acceptedBy !== owner || done.approvedBy !== owner || done.evidence !== evidence || done.bytes !== selected.bytes ||
      done.path !== path || done.receipt.object !== file?.object || file.version !== selected.version) {
      throw new UserError('副本与原写入回执不一致，请核对原操作')
    }
    return { path, version: done.version, bytes: done.bytes, deliveryId: done.id }
  }
}
