import type { WorkbookCandidate, WorkbookCopy, WorkbookPair } from '../../src/shared/workbook-candidates.ts'

export function relativePath(value: string) {
  return value.replaceAll('\\', '/')
}

/** Immediate form feedback only. The host checks the actual files and directory. */
export function workbookError(paths: string[]) {
  const seen = new Set<string>()
  for (const value of paths) {
    if (!value) continue
    const path = relativePath(value)
    if (path.length > 4096 || /\p{Cf}/u.test(path) || path.split('/').some(part => !part || part.length > 255 ||
      /[ .]$|[<>:"|?*\x00-\x1f\x7f]|^\.maxfo-|\.(lnk|url|scf)$/i.test(part))) {
      return '请填写正式成果目录内的相对路径，不能包含上级目录或快捷方式。'
    }
    if (!/[^/]\.xlsx$/i.test(path)) return '请填写完整的 .xlsx 文件名。'
    const key = path.normalize('NFC').toUpperCase()
    if (seen.has(key)) return '每份工作簿都要使用不同的文件路径。'
    seen.add(key)
  }
  return ''
}

export function pathsOf(pair: WorkbookPair) {
  return [pair.path, ...pair.candidates.map(c => c.source)]
}

function validFile(path: string, version: string, bytes: number) {
  return typeof path === 'string' && !!path && path === relativePath(path) &&
    typeof version === 'string' && /^[a-f0-9]{64}$/.test(version) &&
    Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 32 * 1024 * 1024
}

// Candidate order is significant. A refreshed pair must still describe the two
// specific versions the owner selected from history, even for identical files.
export function asPair(result: unknown, paths?: string[], prior?: WorkbookPair) {
  const pair = result as WorkbookPair
  if (typeof pair?.id !== 'string' || !pair.id.trim() || !Number.isSafeInteger(pair.createdAt) ||
    !validFile(pair.path, pair.baseVersion, pair.baseBytes) ||
    !Array.isArray(pair.candidates) || pair.candidates.length !== 2 ||
    pair.candidates.some(c => typeof c?.id !== 'string' || !c.id.trim() || !validFile(c.source, c.version, c.bytes)) ||
    pair.candidates[0].id === pair.candidates[1].id || workbookError(pathsOf(pair)) ||
    (paths && pathsOf(pair).some((path, index) => path !== paths[index])) ||
    (prior && (pair.id !== prior.id || pair.createdAt !== prior.createdAt ||
      pair.baseVersion !== prior.baseVersion || pair.baseBytes !== prior.baseBytes ||
      pair.candidates.some((c, i) => c.id !== prior.candidates[i].id ||
        c.version !== prior.candidates[i].version || c.bytes !== prior.candidates[i].bytes)))) {
    throw new Error('工作簿候选或版本与记录不符，请重新核对。')
  }
  return pair
}

export function asCopy(result: unknown, path: string, candidate: WorkbookCandidate) {
  const copy = result as WorkbookCopy
  if (copy?.path !== path || copy.version !== candidate.version || copy.bytes !== candidate.bytes ||
    typeof copy.deliveryId !== 'string' || !copy.deliveryId.trim()) {
    throw new Error('未能核实副本回执，请先检查本机目标文件。')
  }
  return copy
}
