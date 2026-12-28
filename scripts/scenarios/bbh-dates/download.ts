import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { hash, revision, root, sources } from './selection.ts'

const files = [
  { path: 'LICENSE', sha256: '4ef2ff4295d26ab6211235039c132697408cec5391d2c091b41e983771978db8' },
  { path: 'bbh/README.md', sha256: '2273d9fd5fc2fd175deb939b99ed52e2945b0225dd1f290a836308ca36efec18' },
  ...sources.map(({ task, sha256 }) => ({ path: 'bbh/' + task + '.json', sha256 })),
]
const source = join(root, 'source')
mkdirSync(source, { recursive: true })
for (const { path, sha256 } of files) {
  const destination = join(source, basename(path))
  if (!existsSync(destination)) {
    const url = 'https://api.github.com/repos/suzgunmirac/BIG-Bench-Hard/contents/' + path + '?ref=' + revision
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(45000) })
    assert.equal(res.status, 200, 'GitHub Contents ' + path)
    const data = await res.json() as { encoding: string, content: string }
    assert.equal(data.encoding, 'base64')
    const bytes = Buffer.from(data.content, 'base64')
    assert.equal(hash(bytes), sha256)
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 })
  }
  assert.equal(hash(readFileSync(destination)), sha256)
  console.log(path, sha256)
}
