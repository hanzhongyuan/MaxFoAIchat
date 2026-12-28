import {
  active, changed, deletionPending, id, isOwner, leaseValid, owner, parentState, reject, revision, same,
  seq, subject, writer, type Context, type Subject,
} from './state.ts'
import { verifyGrant } from './permissions.ts'

const ttl = 5 * 60_000

function checkGeneration(ctx: Context) {
  if (seq(ctx.input.expectedFence) !== ctx.domain.fence) reject('LEASE_STALE')
}

/** Every new holder, including one reactivated after expiry, gets a new fence.
 * An unplanned move cannot open any exit until the target has reconciled. */
function switchTo(ctx: Context, to: Subject) {
  const d = ctx.domain
  d.recoveryPending ||= !!d.lastHolder && !same(d.lastHolder, to)
  d.holder = to
  d.lastHolder = to
  d.fence++
  d.expiresAt = ctx.now + ttl
  delete d.transfer
  if (same(d.backup, to)) delete d.backup
}

function acquire(ctx: Context) {
  const { input, domain: d, self } = ctx
  checkGeneration(ctx)
  // Progress can change without advancing the fence or control revision.
  // An explicit null binds the preview to the absence of any snapshot.
  if (input.expectedHeadHash !== undefined && input.expectedHeadHash !== (d.head?.hash ?? null)) {
    reject('REVISION_STALE')
  }
  const automatic = input.automatic === true
  if (automatic ? (d.kind !== 'project' || !same(self, d.backup)) : input.confirmed !== true) {
    reject('CONFIRMATION_REQUIRED')
  }
  if (d.transfer && !same(d.transfer.to, self)) reject('TRANSFER_CONFLICT')
  if (leaseValid(ctx)) {
    if (automatic || same(d.holder, self)) reject('LEASE_BUSY')
    // A live owner must drain before the transfer. Refuse new exits now.
    if (d.transfer) reject('TRANSFER_CONFLICT')
    d.transfer = { id: id(input.requestId), to: self, fromFence: d.fence, requestedAt: ctx.now }
  } else {
    switchTo(ctx, self)
  }
}

export function lease(ctx: Context, action: string) {
  owner(ctx)
  const { input, domain: d, self } = ctx
  switch (action) {
    case 'control.acquire':
      acquire(ctx)
      break
    case 'control.renew':
      writer(ctx, true)
      if (d.transfer) reject('TRANSFER_PENDING')
      d.expiresAt = ctx.now + ttl
      changed(ctx)
      return
    case 'control.setBackup':
      revision(ctx)
      if (d.kind !== 'project') reject('FORBIDDEN')
      if (input.deviceId === null) delete d.backup
      else {
        const target = subject(ctx, d.ownerId, id(input.deviceId))
        if (same(target, d.holder)) reject('LEASE_BUSY')
        d.backup = target
      }
      break
    case 'control.revokeLease':
      checkGeneration(ctx)
      if (!d.holder) reject('LEASE_STALE')
      // An owner abandoning a failed recovery must not revoke a later healthy lease.
      if (input.abandonRecovery === true) {
        revision(ctx)
        if (input.confirmed !== true || d.kind !== 'project' || d.parentId ||
            !same(self, d.holder) || !leaseValid(ctx) || !d.recoveryPending || d.transfer ||
            !d.head || input.expectedHeadHash !== d.head.hash || input.deletionSeq !== d.deletionSeq) {
          reject('RECOVERY_REQUIRED')
        }
      }
      d.expiresAt = 0
      delete d.holder
      break
    case 'control.cancelTransfer':
      checkGeneration(ctx)
      if (!d.transfer || d.transfer.id !== id(input.transferId)) reject('TRANSFER_CONFLICT')
      delete d.transfer
      break
    case 'control.handoff': {
      writer(ctx, true)
      const move = d.transfer
      if (!move || move.id !== id(input.transferId) || !active(ctx, move.to) || move.fromFence !== d.fence) {
        reject('TRANSFER_CONFLICT')
      }
      if (input.finalSynced !== true || input.headHash !== (d.head?.hash ?? null)) reject('RECOVERY_REQUIRED')
      switchTo(ctx, move.to)
      break
    }
    case 'control.confirmRecovery': {
      writer(ctx, true)
      revision(ctx)
      const parent = parentState(ctx)
      if (!d.recoveryPending || deletionPending(d) || parent && deletionPending(parent) ||
        !same(d.holder, self) || input.verified !== true ||
        input.headHash !== (d.head?.hash ?? null) || seq(input.deletionSeq) !== d.deletionSeq) {
        reject('RECOVERY_REQUIRED')
      }
      d.recoveryPending = false
      break
    }
    default: reject('UNKNOWN_ACTION')
  }
  d.revision++
  changed(ctx)
}

export function pause(ctx: Context, action: string) {
  const { domain: d, self, input } = ctx
  revision(ctx)
  switch (action) {
    case 'control.pause': {
      if (!isOwner(ctx)) verifyGrant(ctx, id(input.grantId), self, 'pause', d.id, 'control')
      const pauseId = id(input.requestId)
      if (d.pauseRequests.some(p => p.id === pauseId)) reject('PAUSE_CONFLICT')
      if (d.pauseRequests.length >= 128) reject('BUSY')
      d.pauseRequests.push({ id: pauseId, by: self, requestedAt: ctx.now, waitingFor: [] })
      break
    }
    case 'control.withdrawPause': {
      const p = d.pauseRequests.find(p => p.id === id(input.pauseId))
      if (!p || !same(p.by, self) || p.acceptedAt !== undefined) reject('PAUSE_CONFLICT')
      d.pauseRequests = d.pauseRequests.filter(other => other !== p)
      break
    }
    case 'control.acceptPause': {
      writer(ctx, true)
      const p = d.pauseRequests.find(p => p.id === id(input.pauseId))
      if (!p || p.acceptedAt !== undefined) reject('PAUSE_CONFLICT')
      const targets = input.devices ?? []
      if (!Array.isArray(targets) || targets.length > 256) reject()
      for (const device of targets) {
        const peer = subject(ctx, id(device?.accountId), id(device?.deviceId))
        if (!same(peer, self) && !p.waitingFor.some(other => same(peer, other))) p.waitingFor.push(peer)
        ctx.notice.add(peer.accountId)
      }
      p.acceptedAt = ctx.now
      ctx.notice.add(p.by.accountId)
      break
    }
    case 'control.ackPause': {
      const p = d.pauseRequests.find(p => p.id === id(input.pauseId))
      if (!p || p.acceptedAt === undefined || !p.waitingFor.some(peer => same(peer, self))) reject('FORBIDDEN')
      p.waitingFor = p.waitingFor.filter(peer => !same(peer, self))
      break
    }
    case 'control.resume': {
      writer(ctx)
      if (!d.pauseRequests.some(p => p.acceptedAt !== undefined)) reject('PAUSE_CONFLICT')
      if (d.pauseRequests.some(p => p.waitingFor.some(peer => active(ctx, peer)))) reject('PAUSE_PENDING')
      // An unprocessed pause cannot be withdrawn with a resume command.
      d.pauseRequests = d.pauseRequests.filter(p => p.acceptedAt === undefined)
      break
    }
    default: reject('UNKNOWN_ACTION')
  }
  d.revision++
  changed(ctx)
}
