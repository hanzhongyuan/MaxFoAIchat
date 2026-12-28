import { isDeepStrictEqual as equal } from 'node:util'
import type { SourceProposal } from '../../src/app/maintenance/index.ts'
import { digest } from '../../src/app/workspace/paths.ts'

export const hunkFormat = 'exact-hunks-v1'
const limit = 16
export const hunkSuffix = '【同文件多段 ' + hunkFormat + '】仅返回 JSON 对象 ' +
  '{"path":"给定路径","sha256":"原文件摘要","hunks":[{"before":"唯一原文","after":"替换文本"},{"before":"另一处唯一原文","after":"替换文本"}]}。' +
  '提交 2 至 ' + limit + ' 处最小替换。每段须在同一原件中唯一、非空且互不重叠。严格按所示字段，无围栏或解释。不得运行程序、修改测试或弱化校验。'

/** Compile against one immutable preimage. All intervening bytes belong to the one reviewed replacement. */
export function compileHunks(raw: string, source: { path: string, sha256: string, text: string }): SourceProposal {
  const { path, sha256, text } = source
  const value = JSON.parse(raw)
  const hunks: unknown = value?.hunks
  if (!Array.isArray(hunks) || hunks.length < 2 || hunks.length > limit ||
    !equal(value, { path, sha256, hunks }) || digest(text) !== sha256) {
    throw new Error('多段提案的路径、版本、段数或字段不符')
  }
  // JSON.parse keeps only the last occurrence of each key. Count members in
  // the validated JSON, skipping string contents (including escaped quotes).
  if (raw.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length - 1 !== 3 + 2 * hunks.length) {
    throw new Error('多段提案含重复或多余字段')
  }
  const edits = hunks.map(hunk => {
    const { before, after } = hunk ?? {}
    if (typeof before !== 'string' || !before.trim() || typeof after !== 'string' || before === after ||
      !equal(hunk, { before, after }) || /[\0\ud800-\udfff]/u.test(before) || /[\0\ud800-\udfff]/u.test(after)) {
      throw new Error('每段仅接受非空原文和有效替换文本，须产生实际修改')
    }
    const start = text.indexOf(before)
    if (start < 0 || text.indexOf(before, start + 1) !== -1) throw new Error('每段原文必须在原件中恰好出现一次')
    return { start, end: start + before.length, after }
  }).sort((a, b) => a.start - b.start)
  const first = edits[0].start
  let cursor = first
  let after = ''
  for (const edit of edits) {
    if (edit.start < cursor) throw new Error('多段原文重复或重叠')
    after += text.slice(cursor, edit.start) + edit.after
    cursor = edit.end
  }
  const before = text.slice(first, cursor)
  if (before === after) throw new Error('多段合并后没有实际修改')
  if (Buffer.byteLength(before) > 64 * 1024 || Buffer.byteLength(after) > 64 * 1024) {
    throw new Error('多段合并后的替换范围超过字节上限')
  }
  return { path, sha256, before, after }
}
