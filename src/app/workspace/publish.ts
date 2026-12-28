import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, renameSync, unlinkSync } from 'node:fs'
import { join, posix } from 'node:path'
import { ensureStopped } from './abandon.ts'
import { assertName, capture, descriptor, identity, locate, pathKey, sameFile, verifyInstalledPair, writeNew } from './paths.ts'
import { required, type Records } from './records.ts'
import { ensure, WorkspaceError, type Candidate, type CommitOptions, type Delivery, type DeliveryBatch,
  type Grant, type OriginalRestoration, type WriteIntent } from './types.ts'

function destination(r: Records, c: Candidate) {
  const dest = locate(r.root(c.bindingId), c.path)
  ensure(dest.parentIdentity === c.parentIdentity, 'baseline', '目标目录已更换，请重新验收')
  return dest
}

export function validateBase(r: Records, c: Candidate) {
  const dest = destination(r, c)
  const actual = capture(dest.full, r.limit)
  ensure(sameFile(c.baseline, actual), 'baseline', '基线已变化，保留当前文件和候选，请重新核对')
  return dest
}

function grantFor(r: Records, c: Candidate, expected?: string) {
  if (expected === undefined && c.approval?.actorId === r.options.ownerId) return
  const classification = r.options.classify?.(c.path, r.bytes(c)) ??
    (posix.extname(c.path).slice(1).toLowerCase() || 'file')
  const grant = r.list<Grant>('grant').find(g =>
    (expected === undefined ? !g.requireGrantId : g.id === expected) &&
    g.bindingId === c.bindingId && g.directory === posix.dirname(c.path) &&
    g.directoryIdentity === c.parentIdentity && g.type === c.type && g.type === classification &&
    g.operation === c.operation)
  ensure(grant, 'approval', '需群主批准本次交付')
  return grant.id
}

function preflight(r: Records, c: Candidate, actorId: string, expected?: string) {
  ensure(c.acceptance, 'acceptance', '该版本尚未验收')
  r.check(c)
  r.verifySources(c)
  r.authorized(c, actorId, 'commit', true)
  const live = r.candidate(c.id)
  ensure(JSON.stringify(c) === JSON.stringify(live), 'stale', '验收或审批已更换')
  const grantId = grantFor(r, c, expected)
  validateBase(r, c)
  return grantId
}

function objectAt(name: string) {
  const entry = lstatSync(name, { bigint: true, throwIfNoEntry: false })
  return entry?.isFile() ? identity(entry) : undefined
}

function cleanupStage(r: Records, c: Candidate, intent: WriteIntent, object: string | undefined) {
  if (!object) return
  try {
    const temp = join(destination(r, c).parent, '.maxfo-' + intent.id + '.tmp')
    if (objectAt(temp) !== object) return
    const file = capture(temp, r.limit)
    if (file?.object === object && file.version === c.version && (!intent.staged || sameFile(intent.staged, file))) {
      unlinkSync(temp)
    }
  } catch { /* A missing medium, changed file or unexpected link is never ours to remove. */ }
}

function finish(r: Records, c: Candidate, intent: WriteIntent) {
  const dest = destination(r, c)
  const prior = join(dest.parent, intent.before)
  if (c.operation !== 'create') {
    ensure(sameFile(c.baseline, capture(prior, r.limit)), 'pending', '原件见证不完整，请人工核验')
  }
  const file = capture(dest.full, r.limit)
  if (c.operation === 'delete') {
    ensure(!file, 'pending', '原路径已被占用，需核对删除结果')
  } else {
    // An equal digest by itself does not prove this operation wrote the file.
    ensure(file && file.object === intent.object && file.version === c.version,
      'pending', '尚不能确认文件属于这次提交，请核对原记录')
  }
  const delivery: Delivery = {
    id: intent.id, projectId: c.projectId, taskId: c.taskId, candidateId: c.id,
    path: c.path, version: c.version, bytes: c.bytes, operation: c.operation,
    priorVersion: c.baseline?.version ?? null, revisionOf: c.revisionOf, reason: c.reason,
    acceptedBy: c.acceptance!.actorId, evidence: c.acceptance!.evidence,
    approvedBy: r.options.ownerId, grantId: intent.grantId, committedAt: r.now(),
    receipt: { operationId: intent.id, object: file?.object ?? c.baseline!.object },
    backup: intent.backup ? 'queued' : 'local',
  }
  r.store.transaction(() => {
    r.assertCurrent(c, intent)
    r.set('delivery', delivery.id, delivery)
    r.set('candidate', c.id, { ...c, deliveryId: delivery.id })
    r.remove('intent', c.id)
    if (c.baseline) r.set('cleanup', delivery.id, intent.before)
  })
  // Cleanup never converts a committed delivery to an uncommitted one.
  if (c.baseline) {
    try {
      if (sameFile(c.baseline, capture(prior, r.limit))) {
        unlinkSync(prior)
        r.remove('cleanup', delivery.id)
      }
    } catch { /* Retain the durable cleanup record if the file is busy. */ }
  }
  return delivery
}

/**
 * Recover solely from an opened-object witness and the approved digest. In particular, never
 * re-release an operation from this function, even if the original medium was disconnected.
 */
export function recover(r: Records, id: string, actorId: string): Delivery {
  r.outsideTransaction()
  const c = r.candidate(id)
  r.authorized(c, actorId, 'review', true)
  if (c.deliveryId) return r.delivery(c.deliveryId)
  const intent = r.get<WriteIntent>('intent', id)
  ensure(intent, 'pending', '没有待核对的写入')
  ensureStopped(intent)
  const dest = destination(r, c)
  const temp = join(dest.parent, '.maxfo-' + intent.id + '.tmp')
  if (intent.phase === 'preparing') {
    // No formal file could have moved before the installing fence was durably committed.
    r.store.transaction(() => {
      r.assertCurrent(c, intent)
      r.remove('intent', id)
    })
    cleanupStage(r, c, intent, intent.object)
    throw new WorkspaceError('interrupted', '上次提交在准备阶段中断，请核对后重新提交')
  }
  if (intent.object && objectAt(temp) === intent.object && objectAt(dest.full) === intent.object) {
    // A crash in the tiny install/close interval can leave two names for our staging object.
    verifyInstalledPair(temp, dest.full, intent.object, c.version, r.limit)
    unlinkSync(temp)
  }
  return finish(r, c, intent)
}

/** A released replacement has a stricter witness than general local recovery.
 * Both identified files must still match and the formal name must be free. */
function interruptedReplacement(r: Records, c: Candidate, intent: WriteIntent, requestId: string) {
  ensure(c.operation === 'replace' && !c.deliveryId && c.baseline && c.acceptance?.actorId === r.options.ownerId &&
    c.approval?.actorId === r.options.ownerId && intent.candidateId === c.id && intent.phase === 'installing' &&
    /^[0-9a-f-]{36}$/.test(intent.id) && intent.before === '.maxfo-' + intent.id + '.old' &&
    intent.requestId === required(requestId) && !intent.grantId && r.get('commit-request', requestId) === c.id &&
    intent.publisherPid !== undefined && Number.isSafeInteger(intent.publisherPid) && intent.publisherPid > 0 &&
    !r.get('delivery', intent.id) && !r.get('compensated', intent.id) && !r.get('restored-original', requestId),
  'pending', '未核实原提交、批准或发布进程，请保留现场')
  ensureStopped(intent)
  const dest = destination(r, c)
  ensure(!lstatSync(dest.full, { throwIfNoEntry: false }), 'conflict', '原位置已被占用，无法恢复')
  const temp = '.maxfo-' + intent.id + '.tmp'
  ensure(assertName(dest.parent, intent.before) && assertName(dest.parent, temp),
    'pending', '缺少原件或暂存文件，请保留现场')
  const old = capture(join(dest.parent, intent.before), r.limit)
  ensure(old && old.bytes === c.baseline.bytes && sameFile(c.baseline, old),
    'baseline', '原件见证已变化，不能恢复')
  const stage = capture(join(dest.parent, temp), r.limit)
  ensure(stage && intent.staged && stage.object === intent.object && stage.version === c.version &&
    stage.bytes === c.bytes && sameFile(intent.staged, stage), 'pending', '暂存文件已变化，请保留现场')
  r.assertCurrent(c, intent)
  return { dest, old }
}

export function previewOriginal(r: Records, id: string, operationId: string, actorId: string, requestId: string) {
  const c = r.candidate(id)
  r.authorized(c, actorId, 'review', true)
  const intent = r.get<WriteIntent>('intent', id)
  ensure(intent?.id === required(operationId), 'pending', '未匹配原提交')
  const { old } = interruptedReplacement(r, c, intent, requestId)
  return { id, version: c.version, path: c.path, operationId, attemptId: requestId, baseVersion: old.version }
}

/** Explicit compensating operation. Never invoked by replay, timeout or normal recovery. */
export function restoreOriginal(r: Records, id: string, operationId: string, actorId: string, requestId?: string) {
  r.outsideTransaction()
  const c = r.candidate(id)
  ensure(c.baseline, 'missing', '原操作没有可保留的旧版')
  if (r.get<string>('compensated', operationId) === id) {
    if (requestId !== undefined) {
      ensure(r.get<OriginalRestoration>('restored-original', requestId)?.operationId === operationId,
        'pending', '恢复请求未匹配原操作')
    }
    r.guard({ actorId, action: 'restore', candidateId: c.id, path: c.path, taskId: c.taskId,
      operationId, version: c.baseline.version }, true)
    return c
  }
  const intent = r.get<WriteIntent>('intent', id)
  ensure(intent && intent.id === operationId && intent.phase === 'installing' && !c.deliveryId,
    'pending', '恢复请求未匹配原操作')
  ensure(intent.publisherPid === undefined || requestId !== undefined, 'pending', '请先核对原放行请求')
  const verified = requestId === undefined ? undefined : interruptedReplacement(r, c, intent, requestId)
  const dest = verified?.dest ?? destination(r, c)
  const prior = join(dest.parent, intent.before)
  const old = verified?.old ?? capture(prior, r.limit)
  ensure(old && old.object === c.baseline.object, 'baseline', '找不到可核验的原件')
  r.guard({ actorId, action: 'restore', candidateId: c.id, path: c.path, taskId: c.taskId,
    operationId, version: old.version }, true)
  if (requestId !== undefined) interruptedReplacement(r, c, intent, requestId)
  ensure(!lstatSync(dest.full, { throwIfNoEntry: false }), 'conflict', '原位置已被占用，无法恢复')
  // A fresh exclusive copy gives the restored file a new identity. The old approval must
  // never authorize a second attempt, even if its content happens to be byte-identical.
  const restored = writeNew(dest.full, old.content)
  const result = capture(destination(r, c).full, r.limit)
  ensure(result?.object === restored && result.version === old.version, 'pending', '恢复结果待核对')
  r.store.transaction(() => {
    r.assertCurrent(c, intent)
    if (requestId !== undefined) {
      ensure(sameFile(old, capture(prior, r.limit)) && sameFile(result, capture(destination(r, c).full, r.limit)),
        'pending', '原件或恢复位置已变化，请保留现场')
      r.set<OriginalRestoration>('restored-original', requestId, { operationId, requestId,
        projectId: c.projectId, candidateId: c.id, actorId, path: c.path, bindingId: c.bindingId,
        version: c.version, baseVersion: old.version, object: restored, at: r.now() })
    }
    delete c.acceptance
    delete c.approval
    c.issues.push({ raisedBy: actorId, at: r.now(), reason: '原件已恢复，请在当前文件上重新建立候选' })
    r.set('compensated', operationId, c.id)
    r.set('candidate', c.id, c)
    r.remove('intent', c.id)
    const key = JSON.stringify([c.bindingId, c.taskId, c.path])
    if (r.get('view', key) === c.id) r.remove('view', key)
  })
  if (sameFile(old, capture(prior, r.limit))) unlinkSync(prior)
  cleanupStage(r, c, intent, intent.object)
  return c
}

export function publish(r: Records, id: string, actorId: string, options: CommitOptions): Delivery {
  r.outsideTransaction()
  const c = r.candidate(id)
  const checkRequest = () => {
    if (options.requestId === undefined) return
    const prior = r.get<string>('commit-request', required(options.requestId))
    ensure(!prior || prior === id, 'request', '操作号已用于另一份交付')
    ensure(!r.get('abandoned-request', options.requestId), 'abandoned',
      '原操作已由群主核对结束，写入结果未知。请重新验收并使用新请求')
  }
  checkRequest()
  const expected = options.grantId === undefined ? undefined : required(options.grantId)
  const previous = c.deliveryId ? r.delivery(c.deliveryId) : r.get<WriteIntent>('intent', id)
  if (previous) {
    ensure(expected === undefined || previous.grantId === expected, 'approval', '原交付使用了不同的授权')
    return recover(r, id, actorId)
  }
  const grantId = preflight(r, c, actorId, expected)
  ensure(!options.backup || c.operation !== 'delete', 'deleted', '没有可备份的版本')
  const operationId = randomUUID()
  const intent: WriteIntent = {
    id: operationId, candidateId: id, grantId, backup: options.backup === true, requestId: options.requestId,
    before: '.maxfo-' + operationId + '.old', phase: 'preparing',
    ...((c.operation === 'create' || c.operation === 'replace' && options.trackReplacement === true) &&
      { publisherPid: process.pid }),
  }
  const bytes = c.operation === 'delete' ? null : r.bytes(c)
  const dest = destination(r, c)
  const prior = join(dest.parent, intent.before)
  const temp = join(dest.parent, '.maxfo-' + operationId + '.tmp')
  r.store.transaction(() => {
    checkRequest()
    r.assertCurrent(c)
    ensure(!r.list<WriteIntent>('intent').some(i => pathKey(r.candidate(i.candidateId).path) === pathKey(c.path)),
      'pending', '目标有尚未核对的提交')
    r.set('intent', id, intent)
    if (options.requestId) r.set('commit-request', options.requestId, c.id)
  })
  let moved = false
  let installed = false
  let staged: string | undefined
  try {
    if (bytes) {
      staged = writeNew(temp, bytes)
      intent.object = staged
      r.set('intent', id, intent)
      const check = capture(temp, r.limit)
      ensure(check?.version === c.version && check.object === staged, 'content', '待提交副本校验失败')
      intent.staged = descriptor(check)!
    }
    ensure(preflight(r, c, actorId, grantId) === grantId, 'approval', '预授权已改变')
    intent.phase = 'installing'
    r.set('intent', id, intent)
    // Persisting the installing intent releases the database lock. Recheck
    // the approval and exact staged file before moving the original aside.
    if (c.operation === 'replace') {
      ensure(preflight(r, c, actorId, grantId) === grantId, 'approval', '预授权已改变')
      ensure(intent.staged && sameFile(intent.staged, capture(temp, r.limit)), 'changed', '待提交副本已变化')
      r.assertCurrent(c, intent)
    } else validateBase(r, c)
    if (c.baseline) {
      ensure(!lstatSync(prior, { throwIfNoEntry: false }), 'pending', '原件保护位置被占用')
      renameSync(dest.full, prior)
      moved = true
      ensure(sameFile(c.baseline, capture(prior, r.limit)),
        'baseline', '写入前原文件发生变化，已停止替换')
    }
    if (bytes) {
      if (moved) {
        r.authorized(c, actorId, 'commit', true)
        const live = r.candidate(id)
        ensure(live.acceptance, 'acceptance', '该版本尚未验收')
        ensure(JSON.stringify(c) === JSON.stringify(live), 'stale', '验收或审批已更换')
        ensure(grantFor(r, live, grantId) === grantId, 'approval', '预授权已改变')
      }
      destination(r, c)
      if (intent.staged) {
        ensure(sameFile(intent.staged, capture(temp, r.limit)), 'changed', '待提交副本已变化')
        r.assertCurrent(c, intent)
        if (grantId) grantFor(r, c, grantId)
      }
      try {
        // No-replace publication. The private staging file is newly allocated and never shared
        // with tools, source files, retained history or user previews.
        linkSync(temp, dest.full)
        installed = true
        if (objectAt(temp) === staged && staged) {
          verifyInstalledPair(temp, dest.full, staged, c.version, r.limit)
          unlinkSync(temp)
        }
      } catch (error) {
        if (installed || !['ENOTSUP', 'EPERM', 'ENOSYS', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          throw error
        }
        // Removable media can lack hard links. Open exclusively and persist the identity before
        // writing. A partial copy stays pending and cannot be misreported as a complete file.
        destination(r, c)
        r.assertCurrent(c, intent)
        if (grantId) grantFor(r, c, grantId)
        writeNew(dest.full, bytes, object => {
          installed = true
          intent.object = object
          r.set('intent', id, intent)
        })
        cleanupStage(r, c, intent, staged)
      }
    }
    return finish(r, c, intent)
  } catch (error) {
    if (!moved && !installed) {
      r.store.transaction(() => {
        if (r.get<WriteIntent>('intent', id)?.id === operationId) r.remove('intent', id)
      })
      cleanupStage(r, c, intent, staged)
      if (error instanceof WorkspaceError) throw error
      throw new WorkspaceError('write', '文件被占用或不可写，未提交')
    }
    if (intent.publisherPid && c.operation === 'create') {
      r.store.transaction(() => {
        const live = r.get<WriteIntent>('intent', id)
        if (live?.id === operationId) {
          delete live.publisherPid
          r.set('intent', id, live)
        }
      })
    }
    // Never overwrite a file that arrived while replacing the baseline. Retain both versions.
    throw new WorkspaceError('pending', '交付需要核对，已保留原操作及版本，请勿重复提交')
  }
}

/** A batch is a receipt ledger, never an assertion of filesystem-wide atomicity. */
export function publishBatch(r: Records, batchId: string, ids: string[], actorId: string, backup: boolean) {
  r.outsideTransaction()
  r.guard({ action: 'commit', actorId, path: '' }, true)
  required(batchId)
  const candidates = ids.map(id => r.candidate(id))
  ensure(ids.length && new Set(candidates.map(c => pathKey(c.path))).size === ids.length,
    'batch', '交付清单为空或包含重复路径')
  let batch = r.get<DeliveryBatch>('batches', batchId)
  if (batch) {
    ensure(batch.backup === backup && JSON.stringify(ids) === JSON.stringify(batch.files.map(f => f.candidateId)),
      'batch', '原清单内容已变化，请重新确认')
  } else {
    // Verify the entire list before attempting even the first file.
    for (const c of candidates) {
      ensure(!r.get('intent', c.id) && !(backup && c.operation === 'delete'), 'batch', '清单中存在待核对项')
      preflight(r, c, actorId)
    }
    batch = { id: batchId, backup, status: 'pending', files: candidates.map(c => ({
      candidateId: c.id, path: c.path, version: c.version, baseline: c.baseline?.version ?? null,
    })) }
    r.set('batches', batchId, batch)
  }
  if (batch.status === 'complete') return batch
  for (const entry of batch.files) {
    try {
      const delivery = publish(r, entry.candidateId, actorId, {
        backup, requestId: JSON.stringify(['batch', batchId, entry.candidateId]),
      })
      entry.deliveryId = delivery.id
      delete entry.error
    } catch (error) {
      entry.error = error instanceof WorkspaceError ? error.code : 'io'
    }
    r.set('batches', batchId, batch)
  }
  for (const entry of batch.files) {
    if (!entry.deliveryId || entry.error) continue
    try {
      const d = r.delivery(entry.deliveryId)
      const actual = capture(destination(r, r.candidate(entry.candidateId)).full, r.limit)
      ensure(d.operation === 'delete' ? !actual :
        actual?.object === d.receipt.object && actual.version === d.version, 'changed', '文件已变动')
    } catch { entry.error = 'changed' }
  }
  batch.status = batch.files.every(f => f.deliveryId && !f.error) ? 'complete'
    : batch.files.some(f => f.deliveryId) ? 'partial' : 'pending'
  r.set('batches', batchId, batch)
  return batch
}
