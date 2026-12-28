import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Workspace, WorkspaceError, digest, safePath, type Candidate, type FileIdentity } from '../app/workspace/index.ts'
import { capture, descriptor, locate, locateRoot, sameFile } from '../app/workspace/paths.ts'
import type { ConversationView } from '../cloud/chat/types.ts'
import type { ControlStatus } from '../cloud/control/index.ts'
import { fileTextPurpose, type FileCopyWire } from '../cloud/control/file-copy.ts'
import type { TextSubmission } from '../cloud/control/file-text.ts'
import type { Input } from '../shared/api.ts'
import type { FileTextOptions, FileTextResult, FileTextReview, FileTextSelection } from '../shared/file-text.ts'
import { id, string } from './config.ts'
import type { HostControl } from './control.ts'
import { publicationState, priorAttempt, publishFile, reconcileFile, type FileContext } from './file-text-publication.ts'
import { UserError } from './http.ts'
import type { Rooms } from './rooms.ts'

const limit = 100 * 1024
const fields: Record<string, string[]> = {
  options: [], request: ['right', 'confirmed'], select: ['path'],
  grant: ['selectionId', 'version', 'deviceId', 'confirmed'],
  delegate: ['grantId', 'applicationId', 'confirmed'], revoke: ['grantId', 'confirmed'],
  submit: ['grantId', 'replyId', 'confirmed'], preview: ['selectionId', 'version', 'replyId'],
  accept: ['id', 'version', 'evidence'], commit: ['id', 'version', 'confirmed'], reconcile: ['id', 'version'],
  restore: ['id', 'version', 'path', 'operationId', 'attemptId', 'baseVersion', 'token', 'confirmed'],
  share: ['selectionId', 'version', 'applicationId', 'confirmed'], read: ['grantId', 'version'],
}
interface Selection {
  bucket: string
  bindingId: string
  parentIdentity: string
  path: string
  fileCode: string
  baseline: FileIdentity
}
interface Review { selection: Selection; source: TextSubmission }
type RestorePreview = NonNullable<FileTextResult['restore']>
interface Options {
  rooms: Rooms
  control: HostControl
  workspace: () => string
  live: () => boolean
  closed: (projectId: string) => boolean
  canRun: (projectId: string) => boolean
}
const changed = () => new UserError('文件、授权或设备已变化，请重新选择本项目文件并核对委托。')
const forbidden = () => new UserError('请由已登记并获本项授权的项目成员在指定设备操作。')

/** Do not pass extra service fields or another device's grant to a renderer. */
function projectOptions(data: FileTextOptions, owner: boolean, account: string, device: string) {
  const applications = owner ? data.applications.map(({ applicationId, accountId, deviceId, right, expiresAt }) =>
    ({ applicationId, accountId, deviceId, right, expiresAt })) : []
  const grants = data.grants.map(({ grantId, role, fileCode, accountId, deviceId, expiresAt, version }) =>
    ({ grantId, role, fileCode, accountId, deviceId, expiresAt, mine: accountId === account && deviceId === device,
      ...(role === 'read' && { version }) })).filter(g => owner || g.mine)
  const submissions = owner ? data.submissions.map(({ taskId, replyId, accountId, fileCode }) =>
    ({ taskId, replyId, accountId, fileCode })) : []
  return { applications, grants, submissions }
}

function decode(content: Buffer) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
    if (!text.includes('\0') && content.length <= limit) return text
  } catch { /* Do not silently change a document by replacing invalid bytes. */ }
  throw new UserError('请选择不超过 100 KiB 的 UTF-8 纯文本文件。')
}

/** Resolve the original from the authenticated project history, never a
 * renderer quote, a forwarded message, a pending draft or a private chat. */
function reply(rooms: Rooms, group: ConversationView, replyId: string, author: string) {
  function sent(messageId: string, sender: string) {
    let before = Number.MAX_SAFE_INTEGER
    for (;;) {
      const page = rooms.client.page(group, before, 100)
      const row = page.messages.find(item => item.id === messageId)
      if (row) {
        if (row.conversationId !== group.id || row.revision !== group.revision || row.mode !== 'message' ||
            row.status !== 'sent' || row.senderId !== sender || row.agentId || row.attachmentIds?.length ||
            row.data !== undefined || !row.text.trim() || /[\0\p{Cs}]/u.test(row.text) ||
            Buffer.byteLength(row.text) > limit) throw forbidden()
        return row
      }
      const start = page.messages[0]?.seq
      if (!page.hasMore || !start || start >= before) throw forbidden()
      before = start
    }
  }
  const row = sent(replyId, author)
  if (!row.replyTo || author === group.ownerId || sent(row.replyTo, group.ownerId).seq >= row.seq) throw forbidden()
  return { text: row.text, taskId: row.replyTo }
}

/** The scoped command API exposes neither sessions nor a generic control or
 * filesystem port. Only the owner's local selection maps an opaque code to a path. */
export class HostFileText {
  readonly #options: Options
  readonly #selections = new Map<string, Selection>()
  readonly #restores = new Map<string, { preview: RestorePreview; directory: string; expiresAt: number }>()

  constructor(options: Options) { this.#options = options }

  async command(action: string, raw: Input) {
    const input = { ...raw }
    const name = action.slice('fileText.'.length)
    if (!Object.hasOwn(fields, name) || Object.keys(input).some(key =>
      !['requestId', 'conversationId', ...fields[name]].includes(key))) throw forbidden()
    if (fields[name].includes('confirmed') && input.confirmed !== true) throw new UserError('请单独确认本次操作。')
    try { return await this.#run(name, input) }
    catch (error) {
      if (error instanceof UserError) throw error
      if (error instanceof WorkspaceError) throw new UserError(error.message)
      if (error instanceof Error && error.message.startsWith('CONTROL_')) throw changed()
      throw new UserError('本次操作尚未核实，请刷新清单并核对原记录，勿重复提交。')
    }
  }

  async #run(name: string, input: Input) {
    const { rooms, control, workspace, canRun, live } = this.#options
    const group = rooms.room(id(input.conversationId))
    const { accountId, client } = rooms
    const { deviceId, identityVersion } = client.session
    const db = client.store
    const requestId = id(input.requestId)
    const { id: projectId, ownerId, membershipId, revision: audienceRevision } = group
    const directory = workspace()
    const own = ownerId === accountId
    const current = () => {
      if (!live() || client.store !== db || client.session.locked || !client.session.trusted ||
          client.session.accountId !== accountId || client.session.deviceId !== deviceId ||
          client.session.identityVersion !== identityVersion) return false
      const room = rooms.room(projectId)
      return room.kind === 'project' && !room.parentId && !room.asAgentId && !room.staleMemberIds?.length &&
        room.ownerId === ownerId && room.membershipId === membershipId && room.revision === audienceRevision &&
        room.members.some(m => m.accountId === accountId && !m.asAgentId)
    }
    const writable = () => current() && own && directory === workspace() && canRun(projectId)
    if (!current()) throw forbidden()
    const bucket = 'host.fileText.' + digest(JSON.stringify([projectId, membershipId, accountId, deviceId, identityVersion]))
    const c: FileContext = { client, projectId, ownerId, deviceId, bucket, current, writable }
    const ws: Workspace = new Workspace(db, { ownerId, projectId, maxBytes: limit, authorize: r => {
      if (!own || r.actorId !== ownerId) return false
      if (r.action === 'review' || r.action === 'restore') {
        if (!current() || directory !== workspace()) return false
        const root = ws.binding()
        const configured = locateRoot(directory)
        if (!root || root.root !== configured.root || root.identity !== configured.identity) return false
        return r.action === 'review' || (name === 'restore' && r.candidateId === input.id && r.path === input.path &&
          r.operationId === input.operationId && r.version === input.baseVersion)
      }
      return ['bind', 'read', 'preview', 'accept', 'approve'].includes(r.action) && writable()
    } })
    if (name === 'reconcile' || name === 'restore') {
      if (!own) throw forbidden()
      const prior = this.#restores.get(bucket)
      let confirmation: RestorePreview | undefined
      if (name === 'restore') {
        if (!prior || prior.directory !== directory || prior.expiresAt <= Date.now() ||
            Object.entries(prior.preview).some(([key, value]) => value !== input[key])) {
          throw new UserError('请先在本机核对原操作，再确认恢复原件。')
        }
        confirmation = prior.preview
      }
      this.#restores.delete(bucket)
      const result: FileTextResult = await reconcileFile(c, ws, id(input.id), input.version, confirmation)
      if (result.restore && current() && directory === workspace()) {
        this.#restores.set(bucket, { preview: { ...result.restore }, directory, expiresAt: Date.now() + 300_000 })
      }
      return result
    }
    const remote = await client.call<FileTextOptions>('control.fileTextOptions', { projectId })
    if (!current()) throw forbidden()
    if (remote.closed || this.#options.closed(projectId)) {
      if (name !== 'options' || !own) throw new UserError('项目已结项，仅群主可核对本机原操作。')
      return { closed: true, applications: [], grants: [], submissions: [], canSelect: false,
        pending: publicationState(c).pending } satisfies FileTextOptions
    }
    if (name === 'commit' && own) {
      const prior = priorAttempt(c, id(input.id), input.version)
      if (prior) return prior.result ?? { status: 'pending' }
    }
    const { applications, grants, submissions } = projectOptions(remote, own, accountId, deviceId)
    if (name === 'options') {
      const canSelect = writable() && control.status(projectId).canCaptureWorkspace === true
      const local = own ? publicationState(c) : undefined
      return { applications, grants, canSelect, pending: local?.pending ?? [],
        submissions: local ? submissions.filter(s => !local.claimed.has(s.replyId)) : [] } satisfies FileTextOptions
    }
    const grant = grants.find(g => g.grantId === input.grantId)
    if (name === 'revoke') {
      if (!own || !grant) throw forbidden()
      await client.call('control.revokeGrant', { projectId, requestId, grantId: grant.grantId })
      return
    }
    if (name === 'read') {
      if (!grant?.mine || grant.role !== 'read' || grant.version !== input.version) throw forbidden()
      const { grantId, version, fileCode } = grant
      const copy = await client.call<FileCopyWire>('control.fileTextRead', { projectId, grantId, version })
      if (!current() || !isDeepStrictEqual(copy.route, { projectId, grantId, fileCode, version,
        revision: audienceRevision, ownerId, accountId, deviceId })) throw forbidden()
      const text = await client.openFileCopy(copy)
      const permission = await client.call<{ allowed: boolean }>('control.checkGrant', {
        projectId, grantId, objectId: fileCode, purpose: fileTextPurpose, action: 'read',
      })
      if (!current() || permission.allowed !== true || digest(text) !== version || decode(Buffer.from(text)) !== text) throw changed()
      return { version, text }
    }
    if (!['request', 'delegate', 'submit'].includes(name) &&
        (!own || !writable() || !await control.authorize(projectId, 'deliver') || !writable())) throw forbidden()
    const state = await client.call<ControlStatus>('control.status', { projectId })
    const { fence, revision: expectedRevision } = state
    if (!current() || state.restricted || state.recoveryPending) throw changed()
    const scope = { projectId, requestId, audienceRevision, expectedRevision, confirmed: true }
    const expiresAt = Date.now() + 30 * 60_000
    if (name === 'request') {
      if (own || (input.right !== 'write' && input.right !== 'read')) throw forbidden()
      await client.call('control.fileTextRequest', { ...scope, right: input.right, expiresAt })
      return
    }
    if (name === 'submit') {
      if (own || !grant?.mine || grant.role !== 'submit') throw forbidden()
      const replyId = id(input.replyId)
      const original = reply(rooms, group, replyId, accountId)
      await client.call('control.fileTextSubmit', { ...scope, replyId, taskId: original.taskId,
        grantId: grant.grantId, objectId: grant.fileCode, contentHash: digest(original.text) })
      return
    }
    const app = applications.find(row => row.applicationId === input.applicationId)
    const grantId = digest(JSON.stringify([bucket, requestId]))
    const issue = { ...scope, purpose: fileTextPurpose, grantId, expiresAt }
    if (name === 'delegate') {
      if (!own || !grant?.mine || grant.role !== 'delegate' || app?.right !== 'write') throw forbidden()
      await client.call('control.grant', { ...issue, role: 'submit', objectId: grant.fileCode,
        applicationId: app.applicationId, parentId: grant.grantId, expiresAt: Math.min(grant.expiresAt, app.expiresAt) })
      return
    }
    if (!writable() || !state.active || !('deviceId' in state) || state.deviceId !== deviceId) throw forbidden()
    if (name === 'select') {
      const path = safePath(string(input.path, 1024))
      if (!/\.(md|txt)$/i.test(path)) throw new UserError('请选择工作区内已有的 .md 或 .txt 文件。')
      const { chosen, text } = db.transaction(() => {
        const binding = ws.bind(directory, ownerId)
        const target = locate(binding, path)
        const baseline = descriptor(capture(target.full, limit))
        if (!baseline) throw changed()
        const fileCode = digest(JSON.stringify([binding.id, target.parentIdentity, path]))
        const chosen = { bucket, path, bindingId: binding.id, parentIdentity: target.parentIdentity, baseline, fileCode }
        return { chosen, text: this.#original(ws, directory, ownerId, chosen) }
      })
      const selectionId = randomUUID()
      if (this.#selections.size >= 32) this.#selections.delete(this.#selections.keys().next().value!)
      this.#selections.set(selectionId, chosen)
      return { selectionId, fileCode: chosen.fileCode, path, text, version: chosen.baseline.version } satisfies FileTextSelection
    }
    const stored = name === 'accept' || name === 'commit' ? db.get<Review>(bucket, id(input.id)) : undefined
    const selected = stored?.selection ?? this.#selections.get(id(input.selectionId))
    if (!selected || selected.bucket !== bucket || (stored ? stored.source.contentHash : selected.baseline.version) !== input.version) {
      throw changed()
    }
    const { path, fileCode, baseline } = selected
    if (name === 'grant' || name === 'share') {
      const text = this.#original(ws, directory, ownerId, selected)
      const grantBase = { ...issue, fence, objectId: fileCode }
      if (name === 'grant') {
        await client.call('control.grant', { ...grantBase, role: 'delegate', deviceId: id(input.deviceId) })
      } else {
        if (app?.right !== 'read') throw forbidden()
        const version = baseline.version
        const copy = await client.sealFileCopy({ projectId, revision: audienceRevision, grantId, fileCode, version,
          ownerId, accountId: app.accountId, deviceId: app.deviceId }, text)
        if (!writable() || this.#original(ws, directory, ownerId, selected) !== text) throw changed()
        await client.call('control.grant', { ...grantBase, role: 'read', version, copy,
          applicationId: app.applicationId, expiresAt: app.expiresAt })
      }
      return
    }
    const replyId = stored?.source.replyId ?? id(input.replyId)
    const source = await client.call<TextSubmission>('control.fileTextReview', { projectId, replyId, fence, expectedRevision })
    if (!writable() || source.replyId !== replyId || source.fileCode !== fileCode ||
        (stored && !isDeepStrictEqual(stored.source, source))) throw changed()
    const { actor, taskId, contentHash } = source
    const original = reply(rooms, group, replyId, actor.accountId)
    if (taskId !== original.taskId || digest(original.text) !== contentHash || contentHash === baseline.version) throw changed()
    const baseText = this.#original(ws, directory, ownerId, selected)
    let row: Candidate
    if (name === 'preview') {
      const writer = new Workspace(db, { ownerId, projectId, maxBytes: limit, authorize: r =>
        writable() && r.action === 'propose' && r.actorId === actor.accountId && r.path === path && r.taskId === taskId &&
        (!r.candidateId || r.operation === 'replace' && r.version === contentHash) })
      row = writer.propose({ taskId, path, authorId: actor.accountId, content: original.text,
        expectedVersion: baseline.version, requestId: 'file-text-' + replyId })
    } else row = ws.candidate(id(input.id))
    if (row.bindingId !== selected.bindingId || row.parentIdentity !== selected.parentIdentity ||
        !sameFile(row.baseline, baseline) || row.path !== path || row.projectId !== projectId ||
        row.operation !== 'replace' || row.authorId !== actor.accountId || row.taskId !== taskId ||
        row.version !== contentHash || row.deliveryId || row.issues.length || row.supersededBy ||
        priorAttempt(c, row.id, row.version)) throw changed()
    const text = decode(ws.preview(row.id, ownerId))
    if (text !== original.text) throw changed()
    if (name === 'preview') db.set<Review>(bucket, row.id, { selection: selected, source })
    if (name === 'accept') row = ws.accept(row.id, ownerId, string(input.evidence, 2000).trim())
    if (name === 'commit') return publishFile(c, ws, row, source, fence, expectedRevision, requestId)
    return { id: row.id, path, accountId: actor.accountId, deviceId: actor.deviceId, taskId, replyId, baseText,
      baseVersion: baseline.version, text, version: row.version, evidence: row.acceptance?.evidence } satisfies FileTextReview
  }

  #original(ws: Workspace, directory: string, owner: string, selected: Selection) {
    const root = ws.bind(directory, owner)
    const target = locate(root, selected.path)
    if (root.id !== selected.bindingId || target.parentIdentity !== selected.parentIdentity ||
        !sameFile(capture(target.full, limit), selected.baseline)) throw changed()
    const file = ws.snapshot(selected.path)
    if (file.version !== selected.baseline.version) throw changed()
    return decode(file.content)
  }
}
