import { ensure, WorkspaceError, type TextPatch } from './types.ts'

const plainText = /\.(?:text|txt|md|markdown|csv|tsv|log|rst|json|jsonl|yaml|yml|toml|ini|xml|html|css|svg|ts|tsx|js|jsx|mjs|py|go|rs|java|c|cc|cpp|h|hpp|cs|sql|vue)$/i

/** Never invent a patch by diffing two unknown files or two whole Office archives. */
export function patchText(path: string, baseline: Uint8Array, patches: readonly TextPatch[]): Buffer {
  ensure(plainText.test(path), 'format', '当前格式仅保留独立候选')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(baseline)
  } catch {
    throw new WorkspaceError('format', '文本编码不支持自动合并')
  }
  ensure(!text.includes('\0') && Array.isArray(patches) && patches.length > 0,
    'patch', '需提供可核对的文本修改范围')
  const ordered = [...patches].sort((a, b) => a.start - b.start || a.end - b.end)
  let cursor = 0
  const result = []
  for (const [i, patch] of ordered.entries()) {
    const { start, end, before, replacement } = patch
    ensure(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 &&
      end >= start && end <= text.length && typeof replacement === 'string' &&
      text.slice(start, end) === before && !/[\0\ud800-\udfff]/u.test(replacement),
    'patch', '修改区间、前像或替换文本不匹配')
    for (const index of [start, end]) {
      ensure(!/[\udc00-\udfff]/.test(text.charAt(index)) &&
        !(text.charAt(index - 1) === '\r' && text.charAt(index) === '\n'),
      'patch', '修改不得切断字符或换行序列')
    }
    ensure(start >= cursor && !(i && ordered[i - 1].start === start), 'overlap', '修改重叠或插入顺序不明')
    result.push(text.slice(cursor, start), replacement)
    cursor = end
  }
  result.push(text.slice(cursor))
  const output = result.join('')
  if (path.toLowerCase().endsWith('.json')) {
    try { JSON.parse(output.replace(/^\ufeff/, '')) } catch {
      throw new WorkspaceError('format', '合并后的 JSON 结构无效')
    }
  }
  return Buffer.from(output)
}
