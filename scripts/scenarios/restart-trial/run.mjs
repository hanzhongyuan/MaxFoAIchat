// Run with node scripts/scenarios/restart-trial/run.mjs. No email or external provider.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
const staged = process.argv.includes('--staged')
const source = new URL(staged ? '../../../.cache/return-project-dev/src/' : '../../../src/', import.meta.url)
const { createCloud, createCloudClient, listenCloud } = await import(new URL('cloud/index.ts', source))
const { installation } = await import(new URL('host/config.ts', source))
const { Session } = await import(new URL('host/session.ts', source))
const { SqliteStore } = await import(new URL('kernel/store/index.ts', source))
const out = fileURLToPath(new URL('../../../artifacts/restart-trial/' + (staged ? 'staged/' : ''), import.meta.url))
mkdirSync(out, { recursive: true })
const titles = { base: '核验基准值', read: '读数复核', write: '草拟摘要', extra: '整理独立索引' }
const values = { base: '基准值 316', read: '读数复核结果 316', write: '摘要已按 316 编写', extra: '独立索引第 8 项' }
const mode = process.argv[2] || 'expired'
assert.ok(['expired', 'quit', 'cooperative', 'pending'].includes(mode))
const report = { mode, time: new Date().toISOString(), node: process.version, steps: [], modelCalls: [], controls: [], checks: [] }
report.source = { staged, files: Object.fromEntries(['host/control.ts','host/control-snapshots.ts','host/outbound.ts',
  'host/desk.ts','app/automation/index.ts','app/automation/transfer.ts','host/session.ts'].map(file =>
    [file, createHash('sha256').update(readFileSync(new URL(file, source))).digest('hex')])) }
const save = () => writeFileSync(join(out, mode + '.json'), JSON.stringify(report, null, 2) + '\n')
const note = (step, details) => {
  report.steps.push({ step, ...details })
  console.log(step, JSON.stringify(details).slice(0, 520))
  save()
}
const check = (name, ok) => {
  report.checks.push({ name, pass: !!ok })
  if (!ok) console.warn('FAIL', name)
}
async function refused(run, label) {
  try { await run() } catch (err) {
    note(label, { rejected: err.message })
    return true
  }
  note(label, { rejected: false })
  return false
}
function actualDeliveries(home) {
  const paths = readdirSync(join(home, 'accounts')).filter(f => f.endsWith('.sqlite'))
  assert.ok(paths.length > 0)
  return paths.flatMap(path => {
    const db = new DatabaseSync(join(home, 'accounts', path), { readOnly: true })
    try {
      return db.prepare('SELECT value FROM kv WHERE bucket = ?').all(JSON.stringify('app.outbound.deliveries.v1'))
        .map(({ value }) => {
          const { receipt, digest, outcome } = JSON.parse(value)
          return { receipt, digest, outcome }
        })
    } finally { db.close() }
  })
}
const temp = mkdtempDisposableSync(join(out, 'data-'))
const home = realpathSync.native(temp.path)
const db = new SqliteStore(join(home, 'cloud.db'))
let offset = 0
const cloud = createCloud(db, { auth: { now: () => Date.now() + offset }, files: { objectRoot: join(home, 'objects') } })
const credentials = { username: '换机复测', password: randomUUID() }
const delayed = Promise.withResolvers()
const devices = []
let recoveryKey, room

async function install(name) {
  const vault = randomBytes(32).toString('base64')
  const folder = join(home, name)
  let session, listener, client, initialDevice, generation = 0
  async function connect() {
    listener = await listenCloud(cloud, { port: 0, host: '127.0.0.1' })
    client = createCloudClient(listener.url)
  }
  await connect()
  const network = {
    call: async (action, input, token) => {
      const value = await client.call(action, input, token)
      if (['control.acquire','control.confirmRecovery','control.acceptPause','control.handoff','control.resume',
        'control.approve','control.prepare','control.release','control.receipt'].includes(action)) {
        report.controls.push({ name, generation, action, fence: value?.fence })
      }
      return value
    },
    watch: (...args) => client.watch(...args),
    authenticate: (...args) => client.authenticate(...args),
  }
  function start() {
    const config = installation(folder, 'remote', vault)
    initialDevice ??= config.deviceId
    assert.equal(config.deviceId, initialDevice)
    generation++
    config.modelPort = {
      // The transport deliberately ignores cancellation, so old work can finish late.
      fetch: async (_, init) => {
        const messages = JSON.parse(init.body).messages
        const prompt = messages.findLast(m => m.role === 'user')?.content ?? ''
        const key = Object.keys(titles).find(id => prompt.includes(titles[id]))
        assert.ok(key, '模型请求必须对应明确派工')
        const row = { name, generation, key, basis316: prompt.includes('基准值 316') }
        report.modelCalls.push(row)
        const hold = name === 'old' && generation === 1 && ['read','write'].includes(key)
        if (hold) await delayed.promise
        row.abortedWhenReturning = !!init.signal?.aborted
        const content = hold ? '过期结果 999 ' + key : values[key]
        row.returned = content
        return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
      },
    }
    session = new Session(config, network)
  }
  start()
  const call = (action, input = {}) => session.call(action, { requestId: randomUUID(), ...input })
  const state = async () => (await call('state')).data
  const focused = async () => (await call('open', room)).data
  const login = async () => {
    const { data } = await call('login', credentials)
    if (data.session.locked) await call('unlock', { recoveryKey })
    assert.equal((await state()).session.locked, false)
  }
  const setup = async () => {
    const { settings } = await state()
    await call('settings.save', { settings: { ...settings, model: { ...settings.model, provider: 'local',
      model: 'restart-controlled', roles: ['chat'] } } })
  }
  const restart = async () => {
    await session.close()
    if (mode === 'pending' && generation === 1) {
      const checkpoint = await new Promise((resolve, reject) => {
        const probe = fork(fileURLToPath(new URL('./reopen.mjs', import.meta.url)), [],
          { windowsHide: true, timeout: 30000, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
        let output
        probe.once('message', value => { output = value })
        probe.once('error', reject)
        probe.once('exit', code => {
          if (!code && output) resolve(output)
          else reject(new Error('独立进程重启核对未完成 ' + code))
        })
        probe.send({ staged, name, tempName: basename(home), address: listener.url, vault,
          credentials, recoveryKey, conversationId: room.conversationId })
      })
      note('独立进程读取重启后的设备 ' + name, checkpoint)
      check('独立进程复用原设备且未重派 ' + name, checkpoint.pid !== process.pid &&
        checkpoint.deviceId === initialDevice && checkpoint.modelRequests === 0 && !checkpoint.control.canRun)
      if (name === 'old') {
        check('独立进程仍有且仅有一次未知模拟发件', checkpoint.mail.length === 1 &&
          checkpoint.mail[0].status === 'unknown' && checkpoint.mail[0].attempts === 1)
      } else check('独立进程保持整个项目暂停', checkpoint.control.paused)
    }
    start()
    await login()
    return focused()
  }
  const device = { folder, call, state, focused, login, setup, restart, connect, id: initialDevice,
    disconnect: async () => { await listener.close(); listener = undefined },
    close: async () => { await session.close(); await listener?.close() } }
  devices.push(device)
  return device
}
const group = data => data.projects.find(p => p.conversationId === room.conversationId)
const task = (data, id) => group(data).tasks.find(t => t.id === id)
const summary = data => ({
  online: data.online, control: group(data)?.control,
  tasks: group(data)?.tasks.map(({ id, status, text, reason, modelSelectionRequired }) => ({ id, status, text, reason, modelSelectionRequired })),
  notice: data.notice, messages: data.messages.map(m => m.text), todos: data.todos.map(t => t.taskId),
})
async function resolvePreview(old, next, original, reconcile) {
  const preview = async device => (await device.call('control.preview', room)).result
  const details = { original: original.tasks, local: original.conflict.localTasks, canAdopt: original.conflict.canAdopt }
  report.resolution = details
  const available = (p, key) => p.some(t => t.id === key || t.taskId === key)
  check('对照清单区分本机三项与最新四项', details.original.length === 4 && details.local.length === 3 &&
    !available(details.local, 'extra') && available(details.original, 'extra'))
  const choice = async (operation, confirmation = true) => {
    const { conflict } = await preview(old)
    assert.ok(conflict?.token)
    const input = { ...room, requestId: randomUUID(), token: conflict.token, confirmed: confirmation }
    const result = await old.call(operation, input)
    if (confirmation) {
      // The original acknowledgement may have been lost after the host committed.
      const repeated = await old.call(operation, input)
      const original = group(result.data).control
      const duplicate = group(repeated.data).control
      note('重放同一次确认 ' + operation, { requestId: input.requestId, original, duplicate })
      check('重放同一次确认保持调度状态 ' + operation, original.holderId === duplicate.holderId &&
        original.canRun === duplicate.canRun && original.paused === duplicate.paused)
    }
    return result
  }
  if (mode === 'quit') {
    check('放弃接回前须明确确认', await refused(() => choice('control.abandonTakeover', false), '未确认放弃接回'))
    await choice('control.abandonTakeover')
    const abandoned = await old.focused()
    const newState = await next.focused()
    note('放弃接回释放冲突租约', { old: summary(abandoned), next: summary(newState) })
    check('放弃接回保留旧任务且未自动写入', !group(abandoned).control.canRun &&
      !task(abandoned, 'extra') && task(abandoned, 'base')?.status === 'accepted' &&
      !existsSync(join(abandoned.settings.workspace, '交班索引.md')))
    if (!group(newState).control.canRun) {
      const p = await preview(next)
      await next.call('control.takeover', { ...room, confirmed: true, expectedFence: p.expectedFence, headHash: p.headHash })
    }
    const resumed = await next.focused()
    details.recoveredAfterAbandon = group(resumed).control.canRun && task(resumed, 'extra')?.status === 'accepted'
    check('放弃后新机无需等待租期可继续工作', details.recoveredAfterAbandon)
    const p = await preview(old)
    await old.call('control.takeover', { ...room, confirmed: true, expectedFence: p.expectedFence, headHash: p.headHash })
    await next.focused()
    await old.focused()
    note('放弃后重新接回', summary(await old.focused()))
  }
  check('采纳新端版本必须明确确认', await refused(() => choice('control.adoptProgress', false), '未确认采纳'))
  const unchanged = await old.focused()
  check('未确认时原机记录不变', !task(unchanged, 'extra') && !group(unchanged).control.canRun)
  let reconciled = mode !== 'pending'
  if (!reconciled && !(await preview(old)).conflict?.canAdopt) {
    await reconcile()
    reconciled = true
  }
  const latest = await preview(old)
  if (!latest.conflict?.canAdopt) {
    note('当前冲突不能采纳', { canAdopt: latest.conflict?.canAdopt, localTasks: latest.conflict?.localTasks })
    check('明确确认后原机可恢复新端进度', false)
    return
  }
  await choice('control.adoptProgress')
  const adopted = await old.restart()
  const saved = (await old.call('control.savedProgress', room)).result
  const [outgoing] = await outbound(old, 'list')
  const after = await next.focused()
  note('明确采纳并重登', { old: summary(adopted), next: group(after).control, saved,
    localMail: { status: outgoing.status, attempts: outgoing.attempts } })
  details.adopted = group(adopted).control.canRun && group(adopted).control.canCaptureWorkspace &&
    !group(after).control.canRun && task(adopted, 'extra')?.status === 'accepted' &&
    Object.keys(titles).every(id => task(adopted,id)?.text === values[id])
  details.saved = saved
  details.localMail = { status: outgoing.status, attempts: outgoing.attempts }
  check('明确采纳后原机可执行并保留原工作区', details.adopted)
  check('重复确认并重登后原机未同步工作清单仅保留一份', Array.isArray(saved) && saved.length === 1 &&
    saved[0].tasks.length === 3 && !available(saved[0].tasks, 'extra') &&
    saved[0].tasks.some(t => t.id === 'base' && t.version === 'v1' && t.text === values.base && t.status === 'accepted'))
  check('采纳保留本机发件状态与次数', outgoing.status === (reconciled ? 'succeeded' : 'unknown') && outgoing.attempts === 1)
  if (!reconciled) await reconcile()
}
async function recoverConflict(old, next, publication, reconcile) {
  const events = []
  const control = async (device, action, more = {}) => {
    const label = device === old ? '原机' : '新机'
    let response, error
    try { response = await device.call(action, { ...room, ...more }) } catch (e) { error = e.message }
    const view = group(await device.focused()).control
    events.push({ device: label, action, error, control: view })
    note('冲突后尝试 ' + label + ' ' + action, { error, control: view })
    return response?.result
  }
  const take = async device => {
    const preview = (await device.call('control.preview', room)).result
    return control(device, 'control.takeover', { confirmed: true, expectedFence: preview.expectedFence, headHash: preview.headHash })
  }
  const oldState = await old.focused()
  const snapshot = (await old.call('control.preview', room)).result
  const entries = (await old.call('records.list', { project: '模拟交接日报' })).result
  const receipts = (await old.call('projectReceipt.list', room)).result
  const localMail = (await outbound(old, 'list')).map(({ status, attempts, receipt }) => ({ status, attempts, receipt }))
  const inventory = (await old.call('restore.inventory')).result
  report.conflictInventory = { remotePending: snapshot.pending, projectReceipts: receipts.length,
    localMail, files: inventory.items, partial: inventory.partial, remoteTaskIds: snapshot.tasks.map(t => t.id),
    localTaskIds: group(oldState).tasks.map(t => t.id) }
  const { conflict, ...remotePreview } = snapshot
  note('冲突后原机公开可读范围', { remotePreview, originalLocalTasks: summary(oldState).tasks,
    originalProjectEvents: group(oldState).events, records: entries, projectReceipts: receipts, localMail, inventory })
  if (conflict) return resolvePreview(old, next, snapshot, reconcile)
  if (mode === 'pending') {
    await reconcile()
    const after = await old.focused()
    note('在冲突中核对完本机模拟回执', { old: group(after).control, next: group(await next.focused()).control })
  }
  await take(old) // Diagnostic. The UI hides this command on the current holder.
  await control(old, 'control.pause')
  if (group(await old.focused()).control.pending) await control(old, 'control.withdraw')
  await control(old, 'control.resume')
  await take(next)
  await old.focused()
  const live = group(await next.focused()).control
  note('原机在线时再次请求移交', { old: group(await old.focused()).control, next: live })
  if (live.transfer && mode === 'quit') {
    await control(next, 'control.cancel')
    await control(old, 'control.backup', { deviceId: next.id })
  }
  const before = group(await next.focused()).control
  await old.call('logout')
  offset += 301000
  let resumed = await next.focused()
  if (!group(resumed).control.canRun && group(resumed).control.holderId !== next.id) {
    await take(next)
    resumed = await next.focused()
  }
  const after = group(resumed).control
  note('原机退出并超过调度有效期后', { before, next: summary(resumed) })
  const spareCopy = task(resumed, 'extra')
  const summaryFallback = { mode: mode === 'quit' ? 'cancel_then_backup' : 'pending_transfer', events,
    reclaimedAfterTimeout: after.canRun, workspaceWritable: after.canCaptureWorkspace ?? false,
    acceptedPreserved: spareCopy?.status === 'accepted' && spareCopy.text === values.extra }
  if (after.canRun) {
    const canPublish = !(await refused(() => next.call('project.deliver', { ...publication, requestId: randomUUID() }),
      '新机取回调度权后再次尝试新机正式交付'))
    summaryFallback.newDeviceCouldPublish = canPublish
    const latest = await old.restart()
    note('原机再登录并再次确认接回前', summary(latest))
    await take(old)
    await next.focused()
    await old.focused()
    await next.focused()
    summaryFallback.oldAfterSecondAttempt = group(await old.focused()).control
    summaryFallback.nextAfterSecondAttempt = group(await next.focused()).control
    note('第二次按新端最新快照接回', { old: summaryFallback.oldAfterSecondAttempt, next: summaryFallback.nextAfterSecondAttempt })
  }
  report.conflictFallback = summaryFallback
}
async function until(device, condition, stage) {
  const deadline = Date.now() + 15000
  let data
  do {
    data = await device.state()
    if (condition(data)) return data
    await wait(60)
  } while (Date.now() < deadline)
  note('超时 ' + stage, summary(data))
  throw new Error(stage)
}
const outbound = async (device, action, input) => (await device.call('outbound.' + action, input)).result.items
const gate = async (device, key, requestId = randomUUID()) => {
  const current = task(await device.state(), key)
  const input = { ...room, taskId: key, version: current.version, requestId }
  const { result } = await device.call('project.accept', input)
  note('明确验收', { device: devices.indexOf(device) ? 'next' : 'old', input, result })
  return { input, result }
}
async function main() {
  const old = await install('old')
  const registered = await old.call('register', credentials)
  recoveryKey = registered.result.recoveryKey
  await old.setup()
  const makeAgent = async name => (await old.call('agent.create', { name, role: '资料编辑' })).data.agents.find(a => a.name === name).id
  const read = await makeAgent('复核员'), write = await makeAgent('编辑员')
  room = { conversationId: (await old.call('create', { title: '模拟交接日报', kind: 'project', agentIds: [read, write] })).result.conversationId }
  const step = (id, assigneeId, dependsOn = []) => ({ id, title: titles[id], assigneeId, dependsOn })
  await old.call('project.plan', { ...room, steps: [step('base', read), step('read', read, ['base']), step('write', write, ['base'])] })
  await until(old, s => task(s, 'base')?.status === 'submitted', '基准候选未生成')
  const scope = { ...room, taskId: 'base', actorId: read }
  const path = '依据.txt'
  writeFileSync(join((await old.state()).settings.workspace, path), '第一行\n核对记录 316\n第三行')
  const copy = (await old.call('temporary.capture', { ...scope, path, from: 2, to: 2, confirmed: true })).result
  note('旧端已同步候选和两项后续任务', summary(await old.focused()))
  const next = await install('next')
  await next.login()
  await next.setup()
  assert.equal((await next.focused()).session.accountId, registered.data.session.accountId)
  assert.notEqual(old.id, next.id)
  const basePreview = (await next.call('control.preview', room)).result
  assert.equal(basePreview.tasks.length, 3)
  const initialAcceptance = await gate(old, 'base')
  const active = await until(old, s => ['read', 'write'].every(id => task(s, id)?.status === 'running' &&
    report.modelCalls.some(m => m.key === id && !m.returned)), '两项并发生成未进入模型')
  note('两项真实调度均在途', summary(active))
  const draft = { requestId: 'day316', recipient: '模拟审阅员', title: '模拟交接日报', text: '核对记录 316', version: 'v1', interrupt: true }
  const linked = await refused(() => outbound(old, 'create', { ...room, ...draft }), '发件能否直接关联项目')
  const [item] = await outbound(old, 'create', draft)
  const key = { id: item.id, digest: item.digest }
  await outbound(old, 'approve', key)
  const [unknown] = await outbound(old, 'release', key)
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.attempts, 1)
  note('本机模拟提交丢回执', { linked: !linked, status: unknown.status, attempts: unknown.attempts, reason: unknown.reason,
    oldProjectReceipts: (await old.call('projectReceipt.list', room)).result.length,
    oldAcceptanceLog: (await old.call('records.list', { action: '验收候选', task: 'base' })).result })
  if (mode === 'quit') {
    const loggingOut = old.call('logout')
    await wait(50)
    delayed.resolve()
    assert.equal((await loggingOut).data.session, undefined)
    note('原设备已退出账号', {})
  } else {
    await old.disconnect()
    assert.equal((await old.focused()).online, false)
  }
  const requested = (await next.call('control.pause', room)).data
  note('新端申请暂停', summary(requested))
  check('暂停申请未获受理前明确区分', group(requested).control.pending && !group(requested).control.paused &&
    group(requested).control.label.includes('尚未生效'))
  if (mode !== 'cooperative') offset += 301000
  await next.focused()
  const preview = (await next.call('control.preview', room)).result
  const take = { ...room, requestId: randomUUID(), expectedFence: preview.expectedFence, headHash: preview.headHash }
  const peerMail = await outbound(next, 'list')
  const peerReceipts = (await next.call('projectReceipt.list', room)).result
  note('新端接管预览', { preview, peerMailCount: peerMail.length, projectReceiptCount: peerReceipts.length })
  const hasReminder = !!(preview.pending || peerMail.length || peerReceipts.length)
  report.localMailVisibleAtTakeover = hasReminder
  check('未确认不得接管', await refused(() => next.call('control.takeover', take), '无确认接管'))
  const confirmed = { ...take, confirmed: true }
  const after = (await next.call('control.takeover', confirmed)).data
  note('确认接管', summary(after))
  if (mode === 'cooperative') {
    await old.connect()
    const reconnection = old.focused()
    await wait(80)
    delayed.resolve()
    await reconnection
    await next.focused()
  } else {
    await next.call('control.takeover', confirmed)
  }
  const paused = await until(next, s => group(s).control.holderId === next.id && group(s).control.paused, '未取得调度或未暂停')
  note('新端接管后已暂停', summary(paused))
  const restored = await next.restart()
  note('新端关闭会话并重登', summary(restored))
  check('重启后保持项目暂停', group(restored).control.paused && !group(restored).control.canRun && report.modelCalls.length === 3)
  check('暂停期间拒绝新增项目派工', await refused(() => next.call('project.plan', { ...room,
    steps: [step('hold', write)] }), '暂停期间尝试派工'))
  const resumed = (await next.call('control.resume', room)).data
  note('新端恢复项目', summary(resumed))
  const history = (await next.call('history.page', { ...room, beforeSeq: 10000, limit: 100 })).result.messages
  const acceptance = history.find(m => m.text.includes(titles.base) && m.text.includes('已验收'))
  const localRecords = (await next.call('records.list', { action: '验收候选', task: 'base' })).result
  const externalReceipts = (await next.call('projectReceipt.list', room)).result
  const lookup = { acceptanceMessage: acceptance, task: task(resumed, 'base'), events: group(resumed).events,
    localRecords, externalReceipts, requestIdVisible: JSON.stringify([resumed, history, localRecords, externalReceipts])
      .includes(initialAcceptance.input.requestId) }
  note('新端验收前核对群历史、项目事件、工作记录和回执清单', lookup)
  report.receiptLookup = { originalRequestVisible: lookup.requestIdVisible,
    priorAcceptanceMessageVisible: !!acceptance, priorAcceptanceLogCount: localRecords.total,
    priorAcceptanceRecognized: lookup.task.status === 'accepted',
    messageHasTaskRef: !!(acceptance?.taskId || acceptance?.receipt || acceptance?.requestId) }
  const excerpt = (await next.call('temporary.read', { ...scope, id: copy.id, version: copy.version })).result
  check('异设备可读获准摘录且未复制原件', excerpt.text === '核对记录 316' && !existsSync(join(resumed.settings.workspace, path)))
  await next.call('project.plan', { ...room, steps: [step('extra', write)] })
  const independent = await until(next, s => task(s, 'extra')?.status === 'submitted', '新增独立写作无法生成')
  note('回执仍未知时独立读写', { excerpt: excerpt.text, task: task(independent, 'extra').text, control: group(independent).control })
  check('独立写作完成', task(independent, 'extra').text === values.extra)
  report.reaccepted = task(independent, 'base')?.status === 'submitted'
  if (report.reaccepted) {
    const repeated = await gate(next, 'base')
    assert.notEqual(repeated.input.requestId, initialAcceptance.input.requestId)
  }
  for (const id of ['read', 'write']) {
    const row = task(await next.state(), id)
    if (row?.status === 'paused') await next.call('project.resume', { ...room, taskId: id, pauseId: row.pauseId })
  }
  const fresh = await until(next, s => ['read','write'].every(id => task(s,id)?.status === 'submitted'), '两项恢复任务未同时生成')
  note('新端两项候选完成', summary(fresh))
  check('两项候选仅来自新端并继承基准', ['read','write'].every(id => task(fresh,id)?.text === values[id] &&
    report.modelCalls.filter(m => m.name === 'next' && m.key === id && m.basis316).length === 1))
  if (mode === 'expired' || mode === 'pending') {
    await old.connect()
    delayed.resolve()
    await until(old, s => ['read','write'].every(id => task(s,id)?.status !== 'running'), '旧端未停下')
  }
  if (mode !== 'quit') {
    const stale = await old.focused()
    note('原端晚到结果处理后', summary(stale))
    check('原端失去调度且未录入迟到候选', !group(stale).control.canRun &&
      ['read','write'].every(id => !task(stale,id)?.text?.includes('999')))
  }
  const oldRestored = await old.restart()
  note('旧端关闭会话并重登', summary(oldRestored))
  const [pending] = await outbound(old, 'list')
  assert.equal(pending.status, 'unknown')
  const [replay] = await outbound(old, 'release', key)
  assert.deepEqual(replay, pending)
  async function reconcile() {
    const [done] = await outbound(old, 'reconcile', key)
    const [again] = await outbound(old, 'reconcile', key)
    assert.deepEqual(again, done)
    await old.restart()
    const [durable] = await outbound(old, 'list')
    assert.deepEqual(durable, done)
    const deliveries = actualDeliveries(old.folder)
    note('核验本机模拟回执', { status: durable.status, attempts: durable.attempts, receipt: durable.receipt,
      oldDeliveries: deliveries, nextDeliveries: actualDeliveries(next.folder) })
    check('重试与重启后原机只落一条已核对回执', deliveries.length === 1 && deliveries[0].receipt === durable.receipt &&
      deliveries[0].digest === key.digest && durable.status === 'succeeded' && durable.attempts === 1 && actualDeliveries(next.folder).length === 0)
  }
  if (mode !== 'pending') await reconcile()
  const final = await next.restart()
  note('核验新机结果持久性', { final: summary(final) })
  check('仅确认接管恢复一次', report.controls.filter(c => c.action === 'control.confirmRecovery').length === 1)
  check('迟到内容未写入新端，重启后未重复生成', !JSON.stringify(summary(final)).includes('过期结果 999') &&
    Object.keys(titles).every(id => task(final,id)?.text === values[id]) && report.modelCalls.length === 6)
  const messages = final.messages.map(m => m.text)
  check('每个工作各有且仅有一条主动生成报告', Object.values(titles).every(title =>
    messages.filter(text => text.includes(title) && text.includes('候选稿已生成')).length === 1))
  report.proactive = {
    candidatePosts: messages.filter(text => text.includes('候选稿已生成')),
    basisAcceptancePosts: messages.filter(text => text.includes(titles.base) && text.includes('已验收')),
    handoffPosts: messages.filter(text => /移交|接管|迟到/.test(text)),
    receiptPosts: messages.filter(text => /回执|模拟发件/.test(text)),
    pendingVisibleOnNewDevice: hasReminder,
  }
  // The spare reports that final publication requires the original workspace device.
  // Follow that instruction using only the two publicly available sessions.
  await gate(next, 'extra')
  const publication = { ...room, requestId: randomUUID(), taskId: 'extra', version: task(final, 'extra').version,
    filename: '交班索引.md', backup: false }
  const blocked = await refused(() => next.call('project.deliver', publication), '在新机尝试正式交付')
  check('未复制原设备目录授权', blocked && !existsSync(join(final.settings.workspace, publication.filename)))
  await next.focused()
  await old.focused()
  const previewBack = (await old.call('control.preview', room)).result
  note('原机申请接回前预览', { previewBack: { ...previewBack, conflict: undefined } })
  await old.call('control.takeover', { ...room, confirmed: true, expectedFence: previewBack.expectedFence,
    headHash: previewBack.headHash })
  await next.focused()
  await old.focused()
  await next.focused()
  const returned = await old.focused()
  note('原机接回', summary(returned))
  const afterReturn = await old.restart()
  const other = await next.focused()
  note('接回后原机重登', { ...summary(afterReturn), other: group(other).control })
  report.returned = { old: group(afterReturn).control, next: group(other).control, published: false }
  if (!group(afterReturn).control.canRun) await recoverConflict(old, next, publication, reconcile)
  if (group(afterReturn).control.canRun || report.resolution?.adopted) {
    if (mode === 'pending' && !report.resolution) await reconcile()
    const target = join(afterReturn.settings.workspace, publication.filename)
    const first = await old.call('project.deliver', publication)
    const repeated = await old.call('project.deliver', publication)
    const delivered = readFileSync(target, 'utf8')
    report.returned.published = delivered === values.extra && first.result.deliveryId === repeated.result.deliveryId
    note('原机正式交付并重放同一请求', { delivered, sameReceipt: first.result.deliveryId === repeated.result.deliveryId })
    check('正式交付不重复', report.returned.published)
  }
  report.workflow = { newDeviceSeesOutstandingSimulator: hasReminder, retainedAcceptedBasis: !report.reaccepted,
    uniqueBasisAcceptancePost: report.proactive.basisAcceptancePosts.length === 1,
    restoredWorkspacePublication: report.returned.published, handoffPosted: report.proactive.handoffPosts.length > 0,
    pendingSimulatorPosted: report.proactive.receiptPosts.length > 0 }
  check('接回后未重发或重复生成', actualDeliveries(old.folder).length === 1 &&
    actualDeliveries(next.folder).length === 0 && report.modelCalls.length === 6)
  note('整个流程复核', report.workflow)
  report.result = !report.checks.every(c => c.pass) ? 'completed_with_failures' :
    !report.returned.published ? 'blocked_on_workspace_return' :
      !hasReminder ? 'workspace_delivered_local_mail_separate' : 'completed'
}
try {
  await main()
} catch (error) {
  report.result = 'interrupted'
  report.error = error.stack
  console.error(error)
  process.exitCode = 1
} finally {
  delayed.resolve()
  for (const device of devices.reverse()) await device.close()
  db.close()
  temp.remove()
  save()
}
console.log(report.result, JSON.stringify(report.checks), JSON.stringify(report.proactive))
if (report.checks.some(c => !c.pass)) process.exitCode = 1
