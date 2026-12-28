import type { PatchGrant, PatchReview, TextPatch } from '../../src/shared/patches.ts'
import { directoryError } from '../directory-grant/index.ts'

export const statusLabel = {
  review: '待验收', accepted: '已验收，待授权', approved: '已授权，待提交', delivered: '已正式提交',
  conflict: '存在冲突', stale: '原稿已变化', pending: '提交待核对',
} satisfies Record<PatchReview['status'], string>

export function pathError(path: string) {
  if (!path) return ''
  if (path.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || part.includes(':'))) {
    return '请从正式成果目录开始填写相对路径，例如 周报/进展.md。'
  }
  if (!/\.(?:md|txt)$/i.test(path)) return '请选择 .md 或 .txt 文本。工作簿等完整文件需分开保留。'
  return ''
}

export function replacementDirectoryError(directory: string) {
  if (!directory.trim() || directory === '.') return '请指定已有的子目录，不能授权整个工作区。'
  return directoryError(directory)
}

export function asGrant(result: unknown): PatchGrant | null {
  if (result === null) return null
  const grant = result as PatchGrant
  if (typeof grant?.id !== 'string' || !grant.id.trim() || grant.operation !== 'replace' ||
    (grant.type !== 'md' && grant.type !== 'txt') || typeof grant.available !== 'boolean' ||
    typeof grant.directory !== 'string' || grant.directory.includes('\\') || replacementDirectoryError(grant.directory)) {
    throw new Error('无法核对本群的替换授权，请重新查看。')
  }
  return grant
}

export function coversFile(grant: PatchGrant | null, path: string) {
  const slash = path.lastIndexOf('/')
  const dot = path.lastIndexOf('.')
  return grant?.operation === 'replace' && grant.available === true && !pathError(path) && !path.includes('\\') && slash > 0 &&
    grant.directory === path.slice(0, slash) && dot > slash + 1 && path.slice(dot + 1).toLowerCase() === grant.type
}

export function newlines(text: string) {
  return text.replace(/\r\n?/g, '\n')
}

// The browser exposes UTF-16 offsets after newline normalization. Keep the original
// BOM and every byte outside the user's selection, including on mixed-EOL files.
export function editorText(text: string) {
  return newlines(text.replace(/^\uFEFF/, ''))
}
function rawOffset(text: string, offset: number) {
  let index = offset + Number(text.startsWith('\uFEFF'))
  for (let pos = text.indexOf('\r\n'); pos >= 0 && pos < index; pos = text.indexOf('\r\n', pos + 2)) index++
  if (offset < 0 || !Number.isSafeInteger(offset) || index > text.length || /[\udc00-\udfff]/.test(text.charAt(index))) {
    throw new Error('请在原稿中重新选择完整的文字。')
  }
  return index
}

export function selectPatch(text: string, from: number, to: number): TextPatch {
  const start = rawOffset(text, from)
  const end = rawOffset(text, to)
  if (end < start) throw new Error('请重新选择修改范围。')
  const before = text.slice(start, end)
  return { start, end, before, replacement: newlines(before) }
}

export function preparePatch(text: string, patch: TextPatch): TextPatch {
  const endings = patch.before.match(/\r\n?|\n/g) ?? []
  const eol = endings[0] ?? text.match(/\r\n?|\n/)?.[0] ?? '\n'
  let n = 0
  return { ...patch, replacement: newlines(patch.replacement).replaceAll('\n', () => endings[n++] ?? eol) }
}

export function location(text: string, start: number) {
  const prefix = editorText(text.slice(0, start))
  const line = 1 + (prefix.match(/\n/g)?.length ?? 0)
  const column = 1 + Array.from(prefix.slice(prefix.lastIndexOf('\n') + 1)).length
  return '第 ' + line + ' 行，第 ' + column + ' 列'
}

export interface Expected {
  path: string
  id?: string
  version?: string
  baseVersion?: string
  grantId?: string
}
// Acceptance is meaningful only when the displayed changes explain the entire
// candidate. Independently verify the preview, without constructing a write request.
function matchesPreview(item: PatchReview) {
  if (item.status === 'conflict') {
    return item.variants?.length === item.patches.length && item.patches.every((p, i) =>
      item.variants?.[i]?.text === item.baseText.slice(0, p.start) + p.replacement + item.baseText.slice(p.end))
  }
  if (item.variants?.length) return false
  let cursor = 0
  let previous = -1
  const parts = []
  for (const p of item.patches.toSorted((a, b) => a.start - b.start)) {
    if (p.start < cursor || p.start === previous) return false
    parts.push(item.baseText.slice(cursor, p.start), p.replacement)
    previous = p.start
    cursor = p.end
  }
  return parts.join('') + item.baseText.slice(cursor) === item.text
}

export function asReview(result: unknown, expected: Expected) {
  const item = result as PatchReview
  if (!item?.id || !item.version || !item.baseVersion || item.path !== expected.path || !Object.hasOwn(statusLabel, item.status) ||
    (expected.id && (item.id !== expected.id || item.version !== expected.version)) ||
    (expected.baseVersion && item.baseVersion !== expected.baseVersion) ||
    !Array.isArray(item.patches) || item.patches.length < 2 || item.patches.length > 8 || typeof item.baseText !== 'string' ||
    typeof item.text !== 'string' || (item.status === 'delivered' && !item.deliveryId) ||
    (item.grantId !== undefined && (typeof item.grantId !== 'string' || !item.grantId.trim() ||
      !['delivered','pending'].includes(item.status))) ||
    (expected.grantId && !['accepted','stale'].includes(item.status) && item.grantId !== expected.grantId) ||
    (['accepted','approved'].includes(item.status) && !item.evidence?.trim())) {
    throw new Error('候选版本或回执不完整，请重新核对。')
  }
  if (item.patches.some(p => !Number.isInteger(p.start) || !Number.isInteger(p.end) || p.start < 0 ||
      p.end < p.start || p.end > item.baseText.length || p.before !== item.baseText.slice(p.start, p.end) ||
      typeof p.replacement !== 'string') || !matchesPreview(item)) {
    throw new Error('候选差异与原稿不一致，请重新核对。')
  }
  return item
}
