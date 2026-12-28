import { isDeepStrictEqual } from 'node:util'
import type { FileTextGrant, FileTextOptions } from '../../shared/file-text.ts'
import { findAccount } from '../auth/index.ts'
import { verifyEnvelope } from '../chat/envelope.ts'
import { projectReply } from '../chat/messages.ts'
import { chatMembership, getConversation } from '../chat/rooms.ts'
import { closedProjects } from '../chat/scope.ts'
import type { Proposal } from './effects.ts'
import { fileCopyMessage, fileTextPurpose, type FileCopyWire } from './file-copy.ts'
import { future, issue, verifyGrant, type Grant } from './permissions.ts'
import { active, blocked, bucket, digest, id, isOwner, owner, reject, revision, same, sum, writer,
  type Context, type Subject } from './state.ts'

type Application = FileTextOptions['applications'][number] & { subject: Subject; revision: number }
type Registration = Pick<FileTextGrant, 'grantId' | 'role' | 'version'> & { revision: number }
export interface TextSubmission {
  replyId: string
  taskId: string
  grantId: string
  fileCode: string
  actor: Subject
  contentHash: string
}

function member(ctx: Context, who: Subject) {
  const seat = chatMembership(ctx.store, ctx.domain.id, who.accountId, ctx.now)
  return seat && !seat.asAgentId && seat.membershipId === who.membershipId && active(ctx, who)
}

function room(ctx: Context) {
  if (ctx.domain.kind !== 'project' || ctx.domain.parentId || !member(ctx, ctx.self)) reject('FORBIDDEN')
  return getConversation(ctx.store, ctx.domain.id, ctx.now) ?? reject('FORBIDDEN')
}

function mutable(ctx: Context) {
  const group = room(ctx)
  if (ctx.input.audienceRevision !== group.revision) reject('AUDIENCE_STALE')
  if (blocked(ctx) || ctx.domain.recoveryPending || ctx.domain.transfer ||
      ctx.store.get(closedProjects, ctx.domain.id)) reject('BLOCKED')
  revision(ctx)
  if (ctx.input.confirmed !== true) reject('CONFIRMATION_REQUIRED')
  return group.revision
}

function expiry(ctx: Context) {
  const value = future(ctx, ctx.input.expiresAt)
  if (value > ctx.now + 31 * 60_000) reject('EXPIRED')
  return value
}

/** A member explicitly nominates this particular device. We never offer
 * another member's device directory, or grant anything on registration. */
export function requestFileText(ctx: Context) {
  const revision = mutable(ctx)
  const { self, input } = ctx
  if (isOwner(ctx) || (input.right !== 'read' && input.right !== 'write')) reject('FORBIDDEN')
  const applicationId = sum([self, id(input.requestId)])
  const row: Application = { applicationId, subject: self, accountId: self.accountId, deviceId: self.deviceId,
    right: input.right, revision, expiresAt: expiry(ctx) }
  ctx.store.set(bucket(ctx, 'textApplications'), applicationId, row)
  ctx.notice.add(ctx.domain.ownerId)
  return { applicationId }
}

function registration(ctx: Context, grantId: string, audience: number) {
  const info = ctx.store.get<Registration>(bucket(ctx, 'textGrants'), grantId)
  const grant = ctx.store.get<Grant>(bucket(ctx, 'grants'), grantId)
  if (!info || !grant || info.revision !== audience || !member(ctx, grant.to) || !member(ctx, grant.by)) {
    reject('GRANT_REVOKED')
  }
  const deps = verifyGrant(ctx, grantId, grant.to, info.role === 'read' ? 'read' : 'write',
    grant.objectId, fileTextPurpose)
  if (deps.length !== (info.role === 'submit' ? 2 : 1)) reject('GRANT_REVOKED')
  return { grant, info }
}

/** Narrow the standard signed grant to exactly one of the three file roles.
 * Read grants and their versioned ciphertext are installed atomically. */
export function grantFileText(ctx: Context) {
  const audience = mutable(ctx)
  owner(ctx)
  const { input, self, domain, store } = ctx
  const grantId = id(input.grantId)
  const objectId = digest(input.objectId)
  const role = input.role
  const expiresAt = expiry(ctx)
  if (role !== 'read' && role !== 'delegate' && role !== 'submit') reject()
  const info: Registration = { grantId, role, revision: audience }
  const body = { requestId: id(input.requestId), expectedRevision: domain.revision, audienceRevision: audience,
    grantId, objectId, purpose: fileTextPurpose, expiresAt, rights: [role === 'read' ? 'read' : 'write'] }
  if (role !== 'submit') writer(ctx)
  if (role === 'delegate') {
    const deviceId = id(input.deviceId)
    if (deviceId === self.deviceId) reject('FORBIDDEN')
    issue({ ...ctx, input: { ...body, deviceId, delegate: true } })
  } else {
    const app = store.get<Application>(bucket(ctx, 'textApplications'), id(input.applicationId))
    if (!app || app.revision !== audience || !member(ctx, app.subject) || app.expiresAt < expiresAt ||
        app.right !== (role === 'read' ? 'read' : 'write')) reject('GRANT_REVOKED')
    const { accountId, deviceId, identityVersion: targetIdentityVersion } = app.subject
    if (role === 'submit') {
      const parentId = id(input.parentId)
      const parent = registration(ctx, parentId, audience)
      if (parent.info.role !== 'delegate' || !same(parent.grant.to, self) ||
          !same(parent.grant.by, domain.holder)) reject('FORBIDDEN')
      issue({ ...ctx, input: { ...body, parentId, accountId, deviceId, targetIdentityVersion } })
    } else {
      const version = info.version = digest(input.version)
      const route = { projectId: domain.id, revision: audience, grantId, fileCode: objectId,
        version, ownerId: domain.ownerId, accountId, deviceId }
      const wire = input.copy as FileCopyWire
      if (!wire || typeof wire.ciphertext !== 'string' || wire.ciphertext.length > 512 * 1024 ||
          !isDeepStrictEqual(wire, { route, ciphertext: wire.ciphertext })) reject()
      verifyEnvelope(fileCopyMessage(route, wire.ciphertext), [domain.ownerId, accountId].map(accountId =>
        findAccount(store, { accountId }) ?? reject('FORBIDDEN')))
      issue({ ...ctx, input: { ...body, accountId, deviceId, targetIdentityVersion } })
      store.set(bucket(ctx, 'textCopies'), grantId, wire)
    }
  }
  store.set(bucket(ctx, 'textGrants'), grantId, info)
  return { grantId }
}

function assertReply(ctx: Context, entry: TextSubmission, audience: number) {
  const { grant, info } = registration(ctx, entry.grantId, audience)
  if (info.role !== 'submit' || !same(grant.to, entry.actor) || entry.fileCode !== grant.objectId ||
      !projectReply(ctx.store, ctx.domain.id, audience, ctx.now, ctx.domain.ownerId, entry.actor.accountId,
        entry.taskId, entry.replyId)) reject('FORBIDDEN')
  const parent = registration(ctx, id(grant.parentId), audience)
  if (!same(parent.grant.by, ctx.domain.holder)) reject('GRANT_REVOKED')
}

/** The outer control signature binds the submitting device, even though a
 * project message's own signature authenticates its author at account level. */
export function submitFileText(ctx: Context) {
  const audience = mutable(ctx)
  const { input, store } = ctx
  const entry: TextSubmission = { taskId: id(input.taskId), replyId: id(input.replyId),
    grantId: id(input.grantId), fileCode: digest(input.objectId), actor: ctx.self, contentHash: digest(input.contentHash) }
  assertReply(ctx, entry, audience)
  const key = bucket(ctx, 'textSubmissions')
  const saved = store.get<TextSubmission>(key, entry.replyId)
  if (saved && !isDeepStrictEqual(saved, entry)) reject('REQUEST_CONFLICT')
  store.set(key, entry.replyId, entry)
  ctx.notice.add(ctx.domain.ownerId)
  return { replyId: entry.replyId }
}

function submission(ctx: Context, replyId: string) {
  const entry = ctx.store.get<TextSubmission>(bucket(ctx, 'textSubmissions'), replyId) ?? reject('FORBIDDEN')
  assertReply(ctx, entry, room(ctx).revision)
  return entry
}

export function reviewFileText(ctx: Context) {
  owner(ctx)
  writer(ctx)
  revision(ctx)
  if (blocked(ctx) || ctx.store.get(closedProjects, ctx.domain.id)) reject('BLOCKED')
  return submission(ctx, id(ctx.input.replyId))
}

/** The decision ledger calls this also on release and reservation recovery. */
export function checkFileProposal(ctx: Context, p: Proposal) {
  const entry = submission(ctx, p.operationId)
  if (p.action !== 'write' || p.effectId !== entry.replyId || p.endpointId !== 'workspace' ||
      p.recipientId !== ctx.domain.holder?.deviceId || p.grantId !== entry.grantId ||
      p.objectId !== entry.fileCode || p.contentHash !== entry.contentHash || !same(p.actor, entry.actor)) {
    reject('APPROVAL_CONFLICT')
  }
}

export function readFileText(ctx: Context) {
  const group = room(ctx)
  const grantId = id(ctx.input.grantId)
  const { info, grant } = registration(ctx, grantId, group.revision)
  if (info.role !== 'read' || !same(ctx.self, grant.to) || info.version !== digest(ctx.input.version) ||
      ctx.store.get(closedProjects, ctx.domain.id)) reject('FORBIDDEN')
  return ctx.store.get<FileCopyWire>(bucket(ctx, 'textCopies'), grantId) ?? reject('HISTORY_GAP')
}

export function fileTextOptions(ctx: Context) {
  const audience = room(ctx).revision
  const { store, self } = ctx
  if (store.get(closedProjects, ctx.domain.id)) {
    return { closed: true, applications: [], grants: [], submissions: [] }
  }
  const own = isOwner(ctx)
  const applications = own ? store.list<Application>(bucket(ctx, 'textApplications'))
    .filter(row => row.revision === audience && row.expiresAt > ctx.now && member(ctx, row.subject))
    .map(({ applicationId, accountId, deviceId, right, expiresAt }) =>
      ({ applicationId, accountId, deviceId, right, expiresAt })) : []
  const grants: FileTextGrant[] = []
  for (const row of store.list<Registration>(bucket(ctx, 'textGrants'))) {
    try {
      const { grant, info } = registration(ctx, row.grantId, audience)
      const mine = same(self, grant.to)
      if (!own && !mine) continue
      const { accountId, deviceId } = grant.to
      const { role, version, grantId } = info
      grants.push({ grantId, role, mine, fileCode: grant.objectId, accountId, deviceId,
        expiresAt: grant.expiresAt, ...(version && { version }) })
    } catch (error) {
      if (!(error instanceof Error && error.message === 'CONTROL_GRANT_REVOKED')) throw error
    }
  }
  const visible = new Set(grants.filter(row => row.role === 'submit').map(row => row.grantId))
  const submissions = own && same(self, ctx.domain.holder)
    ? store.list<TextSubmission>(bucket(ctx, 'textSubmissions')).filter(row => visible.has(row.grantId))
      .map(({ replyId, taskId, fileCode, actor }) => ({ replyId, taskId, fileCode, accountId: actor.accountId }))
    : []
  return { applications, grants, submissions }
}
