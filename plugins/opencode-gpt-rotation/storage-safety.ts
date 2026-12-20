/**
 * Win32 path safety shared by the log writer and the usage observer.
 *
 * Node cannot pass `O_NOFOLLOW` on win32, so a descriptor opened there may
 * resolve through a symbolic link, a directory junction or another reparse
 * point instead of the private directory or file itself. `lstat` never follows
 * the last component, so this module re-checks the path itself and requires a
 * plain directory or a single-link regular file. When the caller already holds
 * a descriptor, the `dev`/`ino` identity of both views must match, which closes
 * the window between the path check and the descriptor that is actually used.
 *
 * The check is a no-op off win32, where the POSIX descriptor validation of
 * `reporting.ts` and `usage.ts` stays authoritative. This module is a leaf: it
 * imports no project file, and callers reach it only when private storage is
 * enabled, so no flag or path resolution is duplicated here.
 */
import { lstat } from 'node:fs/promises'
import type { Stats } from 'node:fs'

export type WindowsPathKind = 'directory' | 'file'

/**
 * `lstat` failures propagate unchanged: an absent path keeps its `ENOENT` so
 * the caller's existing "file does not exist yet" branch still runs, while a
 * link, junction, wrong type or extra hard link throws a plain error that must
 * never be reported as absence.
 */
export async function assertWindowsPath(
  path: string,
  kind: WindowsPathKind,
  opened?: Stats,
): Promise<void> {
  if (process.platform !== 'win32') return

  const stats = await lstat(path)
  if (kind === 'directory') {
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error('Unsafe storage directory')
    }
  } else if (
    stats.isSymbolicLink() ||
    !stats.isFile() ||
    stats.nlink !== 1
  ) {
    throw new Error('Unsafe storage file')
  }

  if (opened !== undefined) {
    if (opened.dev !== stats.dev || opened.ino !== stats.ino) {
      throw new Error('Unsafe storage path identity')
    }
  }
}