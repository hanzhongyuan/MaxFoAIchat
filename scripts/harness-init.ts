import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { harnessParts } from '../src/harness/parts/index.ts'

// Generate a single editable file per requested part. Do not load, execute or
// overwrite existing user files, including an existing file in another language.
delete process.env.MAXFO_HARNESS_DIR
await import('../src/host/harness-catalog.ts')
const [folder, ...names] = process.argv.slice(2)
const parts = harnessParts()
if (!folder || names.some(name => !parts.some(part => part.name === name))) {
  throw new Error('用法 npm run harness:init -- 目录 [部件名 ...]，名称见 npm run harness:check -- --list')
}
const dir = resolve(folder)
mkdirSync(dir, { recursive: true })
const api = fileURLToPath(new URL('../src/host/harness-catalog.ts', import.meta.url))
let specifier = relative(dir, api).replaceAll('\\', '/')
if (!specifier.startsWith('.') && !specifier.includes(':')) specifier = './' + specifier
for (const { name, kind } of parts) {
  if (names.length && !names.includes(name)) continue
  if (['.ts', '.mts', '.mjs', '.js'].some(ext => existsSync(join(dir, name + ext)))) {
    console.log('保留已有文件 ' + name)
    continue
  }
  const lines = [
    'import type { Builtin } from ' + JSON.stringify(specifier),
    '',
    kind === 'class'
      ? "export default (Base: Builtin<'" + name + "'>) => class extends Base {\n  // 在这里覆盖需要改变的方法，其余方法沿用内置实现。\n}"
      : "export default (original: Builtin<'" + name + "'>): Builtin<'" + name + "'> => {\n  // 返回你自己的函数，需要时调用 original。\n  return original\n}",
    '',
  ]
  writeFileSync(join(dir, name + '.ts'), lines.join('\n'), { flag: 'wx' })
  console.log('已创建 ' + name + '.ts')
}
