// Self-contained trusted fixture. Tests install different fault variants by hashing
// the exact source bytes before admission. No request can choose a startup fault.
const fault = 'none'
let step = 0
let pending = Buffer.alloc(0)
let cancelled = 0
let acknowledged = 0
let sequence = 0
const callbacks = new Map()
const services = ['echo', 'delay', 'info', 'reverse', 'stream', 'crash', 'malformed', 'write']
  .map(method => ({ slot: 'text@1', method, version: '1.0.0', effect: method === 'write' ? 'write' : 'read' }))

function frame(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }))
  return Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body])
}
function send(message) {
  process.stdout.write(frame(message))
}
function reverse(params, reply) {
  const id = 'callback-' + ++sequence
  callbacks.set(id, reply)
  const { callRef, input } = params
  const extra = input.impostor ? { pluginId: 'another-author' } : {}
  send({ id, method: input.control ?? 'host.invoke', params: {
    callRef: input.override ?? callRef, slot: 'facts@1', method: 'get', input: input.key, ...extra
  } })
}

function receive({ id, method, params, result, error }) {
  const reply = value => send({ id, result: value })
  if (!method) {
    const resolve = callbacks.get(id)
    callbacks.delete(id)
    return resolve?.(error ? { denied: error.code } : result)
  }
  if (method === '$/cancelRequest') { cancelled++; return }
  if (method === '$/progressAck') { acknowledged++; return }
  if (method === 'host.hello' && step++ === 0) {
    if (fault === 'timeout') return
    if (fault === 'earlyExit') process.exit(2)
    const hello = {
      versions: fault === 'transport' ? [8] : [1, 2, 3],
      challenge: fault === 'challenge' ? 'wrong' : params.challenge,
      planDigest: params.planDigest
    }
    if (fault === 'slow') return setTimeout(() => reply(hello), 100)
    return reply(hello)
  }
  if (method === 'plugin.initialize' && step++ === 1) return reply({ protocol: params.protocol })
  if (method === 'plugin.start' && step++ === 2) return reply(true)
  if (method === 'plugin.ready' && step++ === 3) {
    if (fault === 'contract') services[0].version = '2.0.0'
    if (fault === 'additional') services.push({ ...services[0], method: 'newMethod' })
    if (fault === 'duplicate') return send({ id, method: 'host.hello', params: {} })
    return reply({ services })
  }
  if (method === 'host.ping') return reply(fault !== 'dead')
  if (method === 'plugin.stop' && fault === 'hungStop') return
  if (['plugin.pause', 'plugin.resume', 'plugin.stop'].includes(method)) return reply(true)
  if (method === 'plugin.checkpoint') return reply({ cancelled, acknowledged })
  if (method !== 'service.invoke' || step !== 4) process.exit(3)
  const { input, callRef } = params
  switch (params.method) {
    case 'echo': return reply(input)
    case 'delay': return setTimeout(() => reply(input.value), input.delay)
    case 'info': return reply({
      pid: process.pid,
      keys: Object.keys(process.env),
      child: process.permission.has('child'),
      write: process.permission.has('fs.write'),
      cancelled, acknowledged
    })
    case 'reverse': return reverse(params, reply)
    case 'stream': {
      const frames = []
      for (let seq = 1; seq <= input.count; seq++) {
        frames.push(frame({ method: '$/progress', params: { callRef, streamId: 's', seq, value: seq } }))
      }
      process.stdout.write(Buffer.concat(frames))
      return reply('done')
    }
    case 'write':
      if (input.drop) process.exit(5)
      if (input.wait) return setTimeout(() => reply('late'), 130)
      return reply({ accepted: true })
    case 'crash': process.exit(4)
    case 'malformed':
      return process.stdout.write('Content-Length: 9999999999999\r\n\r\n')
    default: process.exit(6)
  }
}
process.stdin.on('data', chunk => {
  pending = Buffer.concat([pending, chunk])
  while (pending.length) {
    const end = pending.indexOf('\r\n\r\n')
    if (end < 0) return
    const size = Number(pending.toString('ascii', 16, end))
    if (pending.length < end + 4 + size) return
    const message = JSON.parse(pending.toString('utf8', end + 4, end + 4 + size))
    pending = pending.subarray(end + 4 + size)
    receive(message)
  }
})
process.stdin.on('end', () => process.exit(0))
process.stdout.on('error', () => process.exit(0))
