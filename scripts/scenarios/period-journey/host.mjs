// Child process for one installation. Time is local to this process, never changed on the OS.
import { once } from 'node:events'
const [init] = await once(process, 'message')
const realNow = Date.now
let offset = init.offset
Date.now = () => realNow() + offset
const { openApp } = await import('../../../src/host/main.ts')
const host = await openApp({ home: init.home, vaultKey: init.vault, cloudUrl: init.server,
  webRoot: init.ui, port: 0 })
process.on('message', async command => {
  if (command.kind === 'clock') {
    offset = command.offset
    process.send({ clock: Date.now() })
  }
  if (command.kind === 'close') {
    await host.close()
    process.disconnect()
  }
})
process.send({ url: host.url, pid: process.pid })
