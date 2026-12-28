// Run manually with node scripts/check-doc-paths.mjs. Only follow local Markdown
// links, never recursively scan the historical design documents they reference.
import { readFileSync, readdirSync } from 'node:fs'
import { join, posix } from 'node:path'

const root = join(import.meta.dirname, '..')
const ignored = /^(?:\.git|\.cache|\.local|node_modules|artifacts)$/i
const directories = new Map()
const lengths = new Map()
let links = 0
let anchors = 0
let errors = 0

function entries(folder) {
  if (!directories.has(folder)) {
    directories.set(folder, readdirSync(join(root, folder), { withFileTypes: true }))
  }
  return directories.get(folder)
}

function* documents(folder, pattern) {
  for (const entry of entries(folder)) {
    if (ignored.test(entry.name)) continue
    const path = posix.join(folder, entry.name)
    if (entry.isDirectory()) yield* documents(path, pattern)
    else if (entry.isFile() && pattern.test(entry.name)) yield path
  }
}

function lineCount(file) {
  if (!lengths.has(file)) {
    const lines = readFileSync(join(root, file), 'utf8').split(/\r\n?|\n/)
    // A final newline terminates the last line, it does not add an empty line.
    if (lines.at(-1) === '') lines.pop()
    lengths.set(file, lines.length)
  }
  return lengths.get(file)
}

function check(source, href) {
  if (/^(?:[a-z][\w+.-]*:|[/\\#?])/i.test(href)) return
  const [url, fragment] = href.split('#')
  let path
  try {
    path = decodeURIComponent(url.split('?')[0]).replaceAll('\\', '/')
  } catch {
    return '路径编码无效'
  }
  if (!path || path.startsWith('/') || path.includes(':')) return
  if (!/[./]/.test(path) && !/^[a-z0-9_-]+$/i.test(path)) return
  const target = posix.join(posix.dirname(source), path)
  const parts = target.split('/').filter(part => part && part !== '.')
  if (parts[0] === '..' || parts.some(part => ignored.test(part))) return
  links++

  // existsSync accepts the wrong spelling on a case-insensitive Windows drive.
  let folder = ''
  let isDirectory = true
  for (const part of parts) {
    if (!isDirectory) return '中间路径不是目录'
    const names = entries(folder)
    const entry = names.find(item => item.name === part)
    if (!entry) {
      const actual = names.find(item => item.name.toLowerCase() === part.toLowerCase())
      return actual ? '大小写不符，应为 ' + actual.name : '路径不存在'
    }
    if (entry.isSymbolicLink()) return
    folder = posix.join(folder, part)
    isDirectory = entry.isDirectory()
  }
  if (!isDirectory && path.endsWith('/')) return '目标不是目录'
  const range = /^L(\d+)(?:-L?(\d+))?$/.exec(fragment)
  if (!range) return
  anchors++
  if (isDirectory) return '目录没有行号'
  const first = Number(range[1])
  const last = Number(range[2] ?? range[1])
  const count = lineCount(folder)
  if (first < 1 || last < first || last > count) return '行号无效，文件共 ' + count + ' 行'
}

const sources = [
  'README.md', 'DEVELOPMENT.md', 'docs/quickstart.md',
  ...documents('docs/verification', /\.md$/i),
  ...documents('scripts', /^README\.md$/),
]

for (const file of sources.sort()) {
  const lines = readFileSync(join(root, file), 'utf8').split(/\r\n?|\n/)
  let fence
  for (const [index, line] of lines.entries()) {
    if (fence) {
      if (fence.test(line)) fence = undefined
      continue
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      fence = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$')
      continue
    }
    const prose = line.replace(/(`+).*?\1/g, '')
    for (const match of prose.matchAll(/\]\(\s*(?:<([^>]+)>|([^\s()]+))(?:\s+["'][^"']*["'])?\s*\)/g)) {
      const href = match[1] ?? match[2]
      const issue = check(file, href)
      if (!issue) continue
      console.error(file + ':' + (index + 1) + '  ' + href + '  ' + issue)
      errors++
    }
  }
}

console.log(sources.length + ' 份文档，' + links + ' 个本地链接，' + anchors + ' 个行号引用，' + errors + ' 个错误')
if (errors) process.exitCode = 1
