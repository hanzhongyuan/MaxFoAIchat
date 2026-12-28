// Let the foreground runner unwind its own resource stack on a replay mismatch.
// On Windows a forced process termination skips application cleanup.
if (!process.connected) throw new Error('请通过 replay.ts 启动重放')
const stop = () => process.emit('SIGTERM', 'SIGTERM')
const message = (value: unknown) => { if (value === 'abort') stop() }
process.on('message', message)
process.once('disconnect', stop)
try {
  await import('./run.ts')
} finally {
  process.off('disconnect', stop)
  process.off('message', message)
  if (process.connected) process.disconnect()
}
