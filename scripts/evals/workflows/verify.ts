// Optional provenance check. Treat the upstream scenario definitions only as UTF-8 data.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { load, revision, sources, verify } from './source.ts'

const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--from' || !args[1])) {
  throw new Error('用法 node scripts/evals/workflows/verify.ts [--from <ToolSandbox 根目录>]')
}

async function upstream(file: typeof sources.tasks) {
  if (args.length) {
    const raw = await readFile(join(args[1], file.path), 'utf8')
    const text = raw.replaceAll('\r\n', '\n')
    verify(file, Buffer.from(text))
    return text
  }
  const url = 'https://api.github.com/repos/apple-aiml-research/ToolSandbox/contents/' + file.path + '?ref=' + revision
  const response = await fetch(url, {
    redirect: 'error', headers: { Accept: 'application/vnd.github.raw+json' }, signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok || !response.body) throw new Error(file.path + ' HTTP ' + response.status)
  const data = Buffer.alloc(file.bytes)
  let size = 0
  for await (const chunk of response.body) {
    if (size + chunk.length > file.bytes) throw new Error(file.path + ' 超出预期大小')
    data.set(chunk, size)
    size += chunk.length
  }
  verify(file, data.subarray(0, size))
  return data.toString('utf8')
}

const data = load()
await upstream(sources.license)
const tasks = (await upstream(sources.tasks)).split('\n')
const base = (await upstream(sources.base)).split('\n')
// One-based line numbers at the pinned commit. Extract only the user-to-agent turn.
const selected = [1015, 1151, 4307, 4505, 4705, 4976, 5340, 5534]
assert.deepEqual(data.scenarios, selected.map((line, i) => {
  const block = tasks.slice(line - 1, line + 25).join('\n')
  const name = block.match(/name="(\w+)"/u)![1]
  const request = JSON.parse(block.match(/"recipient": RoleType\.AGENT,\s+"content": (".*?"),/u)![1])
  const list = block.match(/tool_allow_list=\[([\s\S]+?)\]/u)![1]
  return { id: 'W0' + (i + 1), name, request, tools: [...list.matchAll(/"(\w+)"/gu)].map(m => m[1]) }
}))

function offset(line: string) {
  const [, sign, unit, count] = line.match(/now\(\) ([-+]) datetime\.timedelta\((\w+)=(\d+)\)/u)!
  const seconds: Record<string, number> = { days: 86_400, hours: 3600, minutes: 60 }
  return (sign === '-' ? -1 : 1) * seconds[unit] * Number(count)
}

assert.deepEqual(data.reminders, [177, 189, 201].map(line => ({
  reminder_id: base[line - 1].match(/payload="(\w+)"/u)![1],
  content: JSON.parse(base[line].match(/"content": (".*?"),/u)![1]),
  created: offset(base[line + 2]), due: offset(base[line + 5]),
})))
console.log('ToolSandbox @ ' + revision + ' · 8 条请求、工具清单、3 条模拟提醒及许可校验通过')
