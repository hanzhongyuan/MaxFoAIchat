import { chmodSync, mkdirSync, mkdtempDisposableSync, statfsSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { Workspace } from './index.ts'
import { capture, digest, locate, locateRoot, pathKey, safePath, verifyRoot, writeNew } from './paths.ts'
import { required, type Records } from './records.ts'
import { ensure, WorkspaceError, type Candidate, type InputManifest, type ToolOutput } from './types.ts'

export interface ExitEvidence {
  reaped: boolean
  exitCode: number
  outputs?: ToolOutput[]
}

function original(workspace: Workspace, m: InputManifest, path: string, version: string) {
  try {
    const snapshot = workspace.snapshot(path, m.taskId, m.actorId)
    ensure(snapshot.version === version, 'source', '工具输入的选定版本已变化')
    return snapshot.content
  } catch (error) {
    if (version === 'deleted' && error instanceof WorkspaceError && error.code === 'deleted') return null
    throw error
  }
}

function unique(paths: string[]) {
  const keys = new Set(paths.map(pathKey))
  ensure(keys.size === paths.length, 'alias', '工具清单存在重名')
  for (const key of keys) {
    for (let pos = key.indexOf('/'); pos !== -1; pos = key.indexOf('/', pos + 1)) {
      ensure(!keys.has(key.slice(0, pos)), 'alias', '文件占用了所需的目录位置')
    }
  }
}

/**
 * Prepare only the selected task view. This does not start a process or claim OS isolation.
 * The trusted launcher must independently confine access and attest that the process tree exited.
 */
export function prepare(r: Records, workspace: Workspace, manifest: InputManifest) {
  r.outsideTransaction()
  const m = structuredClone(manifest)
  required(m.actorId)
  required(m.taskId)
  const maxFiles = m.maxFiles ?? 256
  const maxBytes = m.maxBytes ?? 64 * 1024 * 1024
  ensure(Number.isSafeInteger(maxFiles) && maxFiles >= m.inputs.length &&
    Number.isSafeInteger(maxBytes) && maxBytes >= 0, 'limit', '请缩小工具所需的输入范围')
  const scratch = locateRoot(m.scratch)
  const source = r.root()
  const rel = relative(source.root, scratch.root)
  ensure(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel), 'directory', '临时目录不能位于工作区内')
  for (const entry of m.inputs) entry.path = safePath(entry.path)
  unique(m.inputs.map(e => e.path))
  let total = 0
  const files = m.inputs.map(({ path, version }) => {
    const content = original(workspace, m, path, version)
    total += content?.length ?? 0
    ensure(total <= maxBytes, 'limit', '已超过临时区字节限制')
    return { path, version, content }
  })
  const free = statfsSync(scratch.root, { bigint: true })
  ensure(free.bavail * free.bsize >= BigInt(total), 'limit', '临时区空间不足')
  const temporary = mkdtempDisposableSync(join(scratch.root, 'maxfo-view-'))
  const shell = locateRoot(temporary.path)
  let closed = false
  function cleanup() {
    verifyRoot(shell)
    closed = true
    temporary.remove()
  }
  try {
    mkdirSync(join(shell.root, 'in'), { mode: 0o700 })
    mkdirSync(join(shell.root, 'out'), { mode: 0o700 })
    const input = locateRoot(join(shell.root, 'in'))
    const output = locateRoot(join(shell.root, 'out'))
    let copied = 0
    for (const { path, version, content } of files) {
      if (!content) continue
      const dest = locate(input, path, true)
      writeNew(dest.full, content)
      ensure(capture(dest.full, r.limit)?.version === version, 'content', '输入副本完整性校验失败')
      chmodSync(dest.full, 0o400)
      copied++
    }
    return {
      inputDirectory: input.root, outputDirectory: output.root, copied, bytes: total,
      finish(evidence: ExitEvidence): Candidate[] {
        ensure(!closed, 'stale', '隔离目录已关闭')
        // Leave the directory quarantined if the launcher cannot verify process-tree exit.
        ensure(evidence.reaped === true, 'pending', '工具尚未完全退出，暂不导入或清理')
        try {
          if (evidence.exitCode !== 0) return []
          r.root(source.id)
          verifyRoot(input)
          verifyRoot(output)
          for (const { path, version } of m.inputs) {
            original(workspace, m, path, version)
            if (version !== 'deleted') {
              ensure(capture(locate(input, path).full, r.limit)?.version === version,
                'content', '工具输入副本已变化')
            }
          }
          const outputs = evidence.outputs ?? []
          ensure(outputs.length <= maxFiles, 'limit', '工具输出过多')
          unique(outputs.map(item => safePath(item.path)))
          let bytes = 0
          const ready = outputs.map(item => {
            const path = safePath(item.path)
            const from = m.inputs.find(entry => entry.path === path)
            ensure((from?.version ?? null) === item.expectedVersion,
              'baseline', '工具输出的原版本未获批准')
            const file = capture(locate(output, path).full, r.limit)
            ensure(file && digest(file.content) === item.version, 'content', '输出校验失败')
            bytes += file.bytes
            ensure(bytes <= maxBytes, 'limit', '工具输出超过限制')
            return { path, content: file.content, from }
          })
          return r.store.transaction(() => ready.map(({ path, content, from }) => {
            const id = r.get<string>('view', JSON.stringify([source.id, m.taskId, path]))
            if (id && !r.candidate(id).deliveryId) {
              ensure(from && r.candidate(id).version === from.version, 'baseline', '该任务已有其他候选')
              return workspace.edit(id, m.actorId, content)
            }
            return workspace.propose({ path, content, taskId: m.taskId, authorId: m.actorId,
              expectedVersion: from?.version ?? null })
          }))
        } finally {
          cleanup()
        }
      },
    }
  } catch (error) {
    cleanup()
    throw error
  }
}
