import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fingerprint } from '../../review/bridge.ts'
import { cases, prompt, truth } from './cases.ts'
import { filename } from './score.ts'

export const root = resolve('artifacts/zh-office-multi')
export function snapshot() {
  const files = ['cases.ts', 'score.ts', 'freeze.ts', 'run.ts', 'README.md', '../roles/index.ts',
    '../../review/bridge.ts', '../../wait-for-reply.ts', '../../../src/app/defaults/index.ts',
    '../../../src/host/intelligence.ts', '../../../src/harness/tools/builtins.ts']
  return {
    digests: Object.fromEntries(files.map(p => [p, fingerprint(readFileSync(join(import.meta.dirname, p), 'utf8'))])),
    scenarios: cases.map((item, i) => ({
      number: i + 1, slot: i % 3 + 1, template: item.template, filename: filename(item),
      turns: [0, 1].map(t => ({ text: prompt(item, t), source: item.csv[t], ...truth(item, t) })),
    })),
  }
}
