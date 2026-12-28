import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const extra = process.argv.includes('--staged') ? ['--staged'] : []
for (const mode of ['cooperative','expired','quit','pending']) {
  const test = spawnSync(process.execPath, [fileURLToPath(new URL('./run.mjs', import.meta.url)), mode, ...extra],
    { encoding: 'utf8', windowsHide: true, timeout: 120000 })
  console.log(mode, test.status, test.stdout.trim().split('\n').slice(-2).join('\n').slice(0, 900))
  if (test.stderr) console.error(test.stderr.slice(-900))
  if (test.error || test.status !== 0) process.exitCode = 1
}
