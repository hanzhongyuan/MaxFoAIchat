// Read the evidence after all.mjs. Exit 2 means the complete handoff remains open.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const staged = process.argv.includes('--staged')
const root = new URL('../../../artifacts/restart-trial/' + (staged ? 'staged/' : ''), import.meta.url)
const evidence = []
for (const mode of ['cooperative', 'expired', 'quit', 'pending']) {
  const filename = mode + '.json'
  const raw = readFileSync(new URL(filename, root))
  const trial = JSON.parse(raw)
  assert.equal(trial.mode, mode)
  assert.equal(!!trial.source?.staged, staged)
  assert.ok(trial.result && trial.result !== 'interrupted', filename + ' incomplete')
  const step = id => trial.steps.find(row => row.step === id)
  const active = step('两项真实调度均在途')
  assert.equal(active.tasks.filter(t => t.status === 'running').length, 2)
  const mail = step('核验本机模拟回执')
  const applied = trial.steps.filter(r => r.step === '明确验收' && r.input.taskId === 'base')
  assert.equal(applied.length, new Set(applied.map(r => r.input.requestId)).size)
  const late = trial.modelCalls.filter(c => c.name === 'old' && ['read', 'write'].includes(c.key))
  assert.equal(late.length, 2)
  const reopens = trial.steps.filter(r => r.step.startsWith('独立进程读取重启后的设备'))
  if (mode === 'pending') {
    assert.equal(reopens.length, 2)
    assert.ok(reopens.every(r => r.modelRequests === 0 && !r.control.canRun))
    assert.equal(reopens[0].control.paused, true)
    assert.deepEqual(reopens[1].mail, [{status: 'unknown', attempts: 1}])
  }
  const row = {
    mode, filename, sha256: createHash('sha256').update(raw).digest('hex'), result: trial.result,
    failedChecks: trial.checks.filter(c => !c.pass).map(c => c.name),
    initialPending: step('新端接管预览').preview.pending, peerSeesSimulator: trial.localMailVisibleAtTakeover,
    simulatorWrites: mail.oldDeliveries.length + mail.nextDeliveries.length,
    freshProcesses: reopens.length,
    simulatorReceiptVerified: mail.status === 'succeeded' && mail.attempts === 1 &&
      mail.oldDeliveries[0]?.receipt === mail.receipt && mail.nextDeliveries.length === 0,
    candidatePosts: trial.proactive.candidatePosts.length, takeoverPosts: trial.proactive.handoffPosts.length,
    explicitBasisAcceptances: applied.length, basisAcceptancePosts: trial.proactive.basisAcceptancePosts.length,
    priorAcceptanceRecognized: trial.receiptLookup.priorAcceptanceRecognized,
    newDeviceCanFindOriginalRequest: trial.receiptLookup.originalRequestVisible,
    returned: trial.returned.old.label, published: trial.returned.published,
    conflictSimulatorStatus: trial.conflictInventory?.localMail[0]?.status,
    conflictFileListPartial: trial.conflictInventory?.partial,
    schedulerRecoveredOnSpare: trial.conflictFallback?.reclaimedAfterTimeout,
    spareCanPublish: trial.conflictFallback?.newDeviceCouldPublish,
    returnRetried: trial.conflictFallback?.oldAfterSecondAttempt?.label,
    adopted: trial.resolution?.adopted,
    savedLocalLists: trial.resolution?.saved?.length,
    resumedAfterAbandon: trial.resolution?.recoveredAfterAbandon,
    confirmedReplays: trial.steps.filter(r => r.step.startsWith('重放同一次确认 ')).map(r =>
      r.step.slice('重放同一次确认 '.length)),
  }
  evidence.push(row)
}
const outstanding = evidence.filter(row => !row.published || !row.peerSeesSimulator || !row.priorAcceptanceRecognized ||
  row.failedChecks.length || !row.simulatorReceiptVerified || row.simulatorWrites !== 1)
writeFileSync(new URL('summary.json', root), JSON.stringify({ outstanding: outstanding.map(r => r.mode), evidence }, null, 2) + '\n')
console.table(evidence.map(({mode, simulatorWrites, explicitBasisAcceptances, published, schedulerRecoveredOnSpare,
  conflictSimulatorStatus, result}) => ({mode, simulatorWrites, explicitBasisAcceptances, published,
  schedulerRecoveredOnSpare, conflictSimulatorStatus, result})))
if (outstanding.length) {
  console.error('尚未满足跨设备验收、待核对提示或正式交付要求：' + outstanding.map(r => r.mode).join('、'))
  process.exitCode = 2
}
