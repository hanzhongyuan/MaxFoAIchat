import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { runFiles } from './files.ts'
import { filename } from './report.ts'

const root = resolve('artifacts/annual')
mkdirSync(root, { recursive: true })
const directory = realpathSync.native(mkdtempSync(join(root, 'round-')))
const stop = new AbortController()
process.once('SIGINT', () => stop.abort())
process.once('SIGTERM', () => stop.abort())
try {
  console.log('P27 仅使用独立的本机临时账号，等待两次文件代答。输出目录', directory)
  console.log('请分别交给两个答复人，每人仅查看自己的一份 JSON 请求。按指定文件名保存 UTF-8 Markdown 原文。')
  console.log('中文通过后才会生成英文岗位请求，英文岗位请在三分钟内答复。')
  const evidence = await runFiles(directory, stop.signal)
  console.log('双语金额核对、退群和换机取回均已通过。正式版本', join(directory, filename))
  console.log('文件 SHA-256', evidence.backup.retrievedDigest)
  console.log('验收记录', join(directory, 'receipts.json'))
} catch (error) {
  console.error('P27 未通过', error instanceof Error ? error.message : '本机运行中断')
  process.exitCode = 1
}
