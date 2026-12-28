import { setTimeout as delay } from 'node:timers/promises'

/** Wait for two uninterrupted, byte-identical samples before decoding a reply. */
export async function waitForReply<T>(
  path: string, signal: AbortSignal, interval: number, read: (path: string) => Buffer,
  decode: (bytes: Buffer) => T | undefined,
): Promise<T> {
  let previous: Buffer | undefined
  let sharingFailures = 0
  for (;;) {
    await delay(interval, undefined, { signal })
    signal.throwIfAborted()
    let bytes: Buffer
    try {
      bytes = read(path)
      sharingFailures = 0
    } catch (error) {
      signal.throwIfAborted()
      previous = undefined
      const failure = error as NodeJS.ErrnoException
      // Editors may replace or briefly lock the answer. Directory errors and
      // failures elsewhere must still reach the caller immediately.
      if (failure.path === path) {
        if (failure.code === 'ENOENT') continue
        if ((failure.code === 'EBUSY' || failure.code === 'EPERM') && ++sharingFailures <= 8) continue
      }
      throw error
    }
    signal.throwIfAborted()
    if (!bytes.length || !previous?.equals(bytes)) { previous = bytes; continue }
    const result = decode(bytes)
    if (result !== undefined) return result
  }
}
