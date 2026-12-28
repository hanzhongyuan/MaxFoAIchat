import type { Draft } from '../drafts.ts'

export const outsideWorkspace = '请选择正式成果目录内的文件。也可以改用「添加附件」，或在「设置 → 通用设置」更改正式成果目录。'
export const localFileTypes = '支持正式成果目录内不超过 32 KiB 的 UTF-8 文本文件（TXT、MD、Markdown、CSV）。'
export class LocalSelectionError extends Error {}
const pathError = '文件路径包含特殊名称或字符，请重命名后再选择。'

// This is only a lexical check of the desktop picker's absolute path. The host
// verifies the real directory, links, file version, size and contents at use.
export function relativeLocalFile(workspace: string, selected: string) {
  const windows = /^[A-Za-z]:[\\/]/.test(workspace)
  function parts(input: string, directory = false) {
    if (windows ? !/^[A-Za-z]:[\\/]/.test(input) : !/^\/[^/]/.test(input) || input.includes('\\')) {
      throw new LocalSelectionError(outsideWorkspace)
    }
    const path = windows ? input.replaceAll('\\','/') : input.slice(1)
    const names = (directory ? path.replace(/\/+$/,'') : path).split('/')
    if (names.some(name => !name || name==='.' || name==='..') || windows && names.length < 2) {
      throw new LocalSelectionError(outsideWorkspace)
    }
    return names
  }
  const root = parts(workspace,true)
  const file = parts(selected)
  if (file.length <= root.length || !root.every((name,i) => windows ?
    name.toLowerCase() === file[i].toLowerCase() : name === file[i])) throw new LocalSelectionError(outsideWorkspace)

  const names = file.slice(root.length)
  const relative = names.join('/')
  if (relative.length > 4096 || names.some(name => name.length > 255 || name !== name.trim() ||
    /^[.]|^~\$|\.$|\.(?:lnk|url|scf)$/i.test(name) ||
    /[<>:"|?*「」\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) ||
    /^(?:con(?:in\$|out\$)?|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name))) throw new LocalSelectionError(pathError)
  if (!/\.(txt|md|markdown|csv)$/i.test(relative)) throw new LocalSelectionError(localFileTypes)
  return relative
}

export const localFileLine = /^请?读取本地文件「([^「」\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+\.(?:txt|md|markdown|csv))」[ \t]*(?:\r?\n|$)/iu

// Reopening a conversation reuses the in-memory draft. A later workspace
// change must not silently retarget this selection to another directory.
export const pickedFiles = new WeakMap<Draft, { scope: string, path: string }>()
