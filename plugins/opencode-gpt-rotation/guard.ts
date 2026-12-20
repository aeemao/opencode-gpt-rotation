/**
 * Persistent memory of credentials whose OpenAI sign-in was revoked.
 *
 * Only credential ids are kept: never an email, a token or any other secret.
 * The state lives in the shared plugin data directory as
 * `{ version: 1, blocked: { [id]: { at, reason: 'auth-revoked' } } }` and every
 * failure is swallowed, so an unusable directory or a corrupt file can neither
 * break the plugin nor block a rotation by accident.
 *
 * Persistence is gated by `privateStorageSupported()`: where private storage is
 * unavailable the module neither reads nor writes anything and only remembers
 * the ids for the current process.
 *
 * Reads and writes run through one in-process queue, so a concurrent
 * `block`/`unblock` can neither interleave with a load nor leave a temporary
 * file behind; the queue tail always settles, so a failed operation never
 * wedges the next one. Every write uses a unique exclusive temporary file that
 * is removed on failure, and a symlinked, junctioned or multiply-linked
 * directory or state file is refused instead of being followed.
 */
import { randomBytes } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { win32PrivateStorageEnabled } from './flags.ts'
import { dataDirectory, privateStorageSupported } from './paths.ts'

const FILE_NAME = 'guard.json'
const VERSION = 1
const FILE_MODE = 0o600
const DIRECTORY_MODE = 0o700
const PERMISSION_MASK = 0o7777
/**
 * Upper bound of a state file. A few hundred blocked ids stay far below it, so
 * a larger file is a wrong path or a corrupted target rather than guard state.
 */
const MAX_STATE_BYTES = 64 * 1024

type BlockedReason = 'auth-revoked'

type BlockedEntry = Readonly<{ at: number; reason: BlockedReason }>

type State = Readonly<{
  version: 1
  blocked: Record<string, BlockedEntry>
}>

/**
 * In-memory set of blocked credential ids, mapped to the instant they were
 * blocked so a rewrite keeps the original time instead of the write time.
 */
const blocked = new Map<string, number>()

/**
 * Tail of the operation queue. It never rejects: every gated operation releases
 * the tail in `finally`, so an error is never carried to the next caller.
 */
let queue: Promise<void> = Promise.resolve()

/**
 * Combine base open flags with optional protection bits.
 *
 * `O_NOFOLLOW`, `O_NONBLOCK` and `O_DIRECTORY` do not exist on win32, so a
 * straightforward bitwise OR turns the mask into `NaN` and every `open` fails.
 * Bits are applied only when the platform actually provides them; otherwise the
 * plain base flags are used.
 */
function withOptionalFlags(
  base: number,
  optional: readonly unknown[],
): number {
  let flags = base
  for (const constant of optional) {
    if (
      typeof constant !== 'number' ||
      !Number.isFinite(constant) ||
      constant <= 0
    ) {
      return base
    }
    flags |= constant
  }
  return flags
}

const DIRECTORY_FLAGS = withOptionalFlags(fsConstants.O_RDONLY, [
  fsConstants.O_DIRECTORY,
  fsConstants.O_NOFOLLOW,
])

const READ_FLAGS = withOptionalFlags(fsConstants.O_RDONLY, [
  fsConstants.O_NOFOLLOW,
  fsConstants.O_NONBLOCK,
])

const TEMP_FLAGS = withOptionalFlags(
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
  [fsConstants.O_NOFOLLOW],
)

class UnsafeStateError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isErrno(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code
}

/** A usable credential id: a non-empty string. */
function usableID(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function expectedUid(): number | undefined {
  try {
    if (typeof process.geteuid === 'function') return process.geteuid()
    if (typeof process.getuid === 'function') return process.getuid()
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Win32 keeps no POSIX owner uid and reports mode `0o666` for both files and
 * directories, so the uid and permission-mode comparison cannot hold there.
 * Private persistence on win32 is reachable only through the opt-in
 * `OPENAI_OAUTH_WIN32_STORAGE` flag; the POSIX branch is unchanged.
 */
function win32PrivateStorage(): boolean {
  return process.platform === 'win32' && win32PrivateStorageEnabled()
}

function assertSafeDirectory(stats: Stats): void {
  if (win32PrivateStorage()) {
    if (!stats.isDirectory()) {
      throw new UnsafeStateError('Unsafe guard directory')
    }
    return
  }
  const uid = expectedUid()
  if (
    !stats.isDirectory() ||
    uid === undefined ||
    stats.uid !== uid ||
    (stats.mode & PERMISSION_MASK) !== DIRECTORY_MODE
  ) {
    throw new UnsafeStateError('Unsafe guard directory')
  }
}

/**
 * A state file is refused when it is not a plain file or when it has more than
 * one link: a hard link would let the write escape into an unrelated file.
 */
function assertSafeFile(stats: Stats): void {
  if (!stats.isFile() || stats.nlink !== 1) {
    throw new UnsafeStateError('Unsafe guard file')
  }
  if (win32PrivateStorage()) return
  const uid = expectedUid()
  if (
    uid === undefined ||
    stats.uid !== uid ||
    (stats.mode & PERMISSION_MASK) !== FILE_MODE
  ) {
    throw new UnsafeStateError('Unsafe guard file')
  }
}

async function closeQuietly(handle: FileHandle | undefined): Promise<void> {
  if (handle === undefined) return
  try {
    await handle.close()
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Refuse a path that is a symbolic link, a junction or (for a file) anything
 * but a plain file. `lstat` never follows the last component, so a substituted
 * directory or state file is rejected before any descriptor is opened.
 */
async function lstatSafe(
  path: string,
  kind: 'directory' | 'file',
): Promise<Stats | undefined> {
  let stats: Stats
  try {
    stats = await lstat(path)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined
    throw new UnsafeStateError('Unsafe guard path')
  }
  if (kind === 'directory') {
    if (!stats.isDirectory()) throw new UnsafeStateError('Unsafe guard path')
    return stats
  }
  if (!stats.isFile() || stats.nlink !== 1) {
    throw new UnsafeStateError('Unsafe guard path')
  }
  return stats
}

/** Create the private directory when absent, then validate the real one. */
async function ensureDirectory(directory: string): Promise<void> {
  let created = false
  try {
    await mkdir(directory, { mode: DIRECTORY_MODE })
    created = true
  } catch (error) {
    if (!isErrno(error, 'EEXIST')) {
      if (!isErrno(error, 'ENOENT')) {
        throw new UnsafeStateError('Unsafe guard directory')
      }
      try {
        await mkdir(dirname(directory), {
          recursive: true,
          mode: DIRECTORY_MODE,
        })
      } catch {
        throw new UnsafeStateError('Unsafe guard directory')
      }
      try {
        await mkdir(directory, { mode: DIRECTORY_MODE })
        created = true
      } catch (retryError) {
        if (!isErrno(retryError, 'EEXIST')) {
          throw new UnsafeStateError('Unsafe guard directory')
        }
      }
    }
  }

  await lstatSafe(directory, 'directory')
  let handle: FileHandle | undefined
  try {
    handle = await open(directory, DIRECTORY_FLAGS)
    // Win32 cannot fchmod a directory descriptor (EPERM); modes are a POSIX
    // concept there, so only the flag-gated win32 path skips it.
    if (created && !win32PrivateStorage()) await handle.chmod(DIRECTORY_MODE)
    assertSafeDirectory(await handle.stat())
  } catch (error) {
    if (error instanceof UnsafeStateError) throw error
    throw new UnsafeStateError('Unsafe guard directory')
  } finally {
    await closeQuietly(handle)
  }
}

/**
 * Re-read the directory descriptor immediately before a rename, so a directory
 * swapped for a link between the earlier check and the write is refused.
 */
async function assertDirectorySafe(directory: string): Promise<void> {
  await lstatSafe(directory, 'directory')
  let handle: FileHandle | undefined
  try {
    handle = await open(directory, DIRECTORY_FLAGS)
    assertSafeDirectory(await handle.stat())
  } catch (error) {
    if (error instanceof UnsafeStateError) throw error
    throw new UnsafeStateError('Unsafe guard directory')
  } finally {
    await closeQuietly(handle)
  }
}

/**
 * Validate an existing state file without following it; `undefined` means the
 * file does not exist yet. An empty file is accepted structurally here and
 * rejected later as invalid state.
 */
async function validateExistingFile(file: string): Promise<void> {
  const stats = await lstatSafe(file, 'file')
  if (stats === undefined) return
  if (stats.size > MAX_STATE_BYTES) {
    throw new UnsafeStateError('Guard state too large')
  }
  let handle: FileHandle | undefined
  try {
    try {
      handle = await open(file, READ_FLAGS)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return
      throw new UnsafeStateError('Unsafe guard file')
    }
    assertSafeFile(await handle.stat())
  } catch (error) {
    if (error instanceof UnsafeStateError) throw error
    throw new UnsafeStateError('Unsafe guard file')
  } finally {
    await closeQuietly(handle)
  }
}

/** Absolute state file path, or `''` when no safe location exists. */
function statePath(): string {
  try {
    // Without private storage the guard stays in memory for this process only.
    if (!privateStorageSupported()) return ''
    const directory = dataDirectory(process.platform)
    if (directory.length === 0) return ''
    return join(directory, FILE_NAME)
  } catch {
    return ''
  }
}

/**
 * Validate a parsed state file, keeping only well-formed revoked entries.
 * Anything else yields `undefined`, which callers treat as "nothing stored".
 */
function readState(value: unknown): Map<string, number> | undefined {
  if (!isRecord(value)) return undefined
  if (value.version !== VERSION) return undefined
  if (!isRecord(value.blocked)) return undefined
  const parsed = new Map<string, number>()
  for (const [id, entry] of Object.entries(value.blocked)) {
    if (!usableID(id)) continue
    if (!isRecord(entry)) continue
    if (entry.reason !== 'auth-revoked') continue
    const at =
      typeof entry.at === 'number' && Number.isFinite(entry.at)
        ? entry.at
        : Date.now()
    parsed.set(id, at)
  }
  return parsed
}

/**
 * Read the stored ids, or `undefined` when the file is absent, unsafe,
 * oversized or not a valid state. No in-memory state is touched here.
 */
async function readStateFile(
  file: string,
): Promise<Map<string, number> | undefined> {
  const existing = await lstatSafe(file, 'file')
  if (existing === undefined) return undefined
  if (existing.size > MAX_STATE_BYTES) {
    throw new UnsafeStateError('Guard state too large')
  }
  let handle: FileHandle | undefined
  try {
    try {
      handle = await open(file, READ_FLAGS)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined
      throw new UnsafeStateError('Unsafe guard file')
    }
    const stats = await handle.stat()
    assertSafeFile(stats)
    if (stats.size > MAX_STATE_BYTES) {
      throw new UnsafeStateError('Guard state too large')
    }
    const data = await handle.readFile()
    if (data.length > MAX_STATE_BYTES) {
      throw new UnsafeStateError('Guard state too large')
    }
    return readState(JSON.parse(data.toString('utf8')))
  } catch (error) {
    if (error instanceof UnsafeStateError) throw error
    throw new UnsafeStateError('Invalid guard state')
  } finally {
    await closeQuietly(handle)
  }
}

/**
 * Write the payload through a unique, exclusive temporary file in the same
 * directory. Only the temporary file created here is ever removed; a leftover
 * from another process is neither read, rewritten nor deleted.
 */
async function writeStateFile(file: string, payload: Buffer): Promise<void> {
  const directory = dirname(file)
  await ensureDirectory(directory)
  await validateExistingFile(file)

  const temp = join(
    directory,
    `.${FILE_NAME}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  )
  let handle: FileHandle | undefined
  let tempExists = false
  try {
    handle = await open(temp, TEMP_FLAGS, FILE_MODE)
    tempExists = true
    await handle.chmod(FILE_MODE)
    assertSafeFile(await handle.stat())
    await handle.writeFile(payload)
    await handle.sync()
    await handle.close()
    handle = undefined

    await assertDirectorySafe(directory)
    await validateExistingFile(file)
    await rename(temp, file)
    tempExists = false
  } catch (error) {
    if (error instanceof UnsafeStateError) throw error
    throw new UnsafeStateError('Guard write failed')
  } finally {
    await closeQuietly(handle)
    if (tempExists) {
      try {
        await unlink(temp)
      } catch {
        // Best-effort cleanup of our own exclusive temporary file.
      }
    }
  }
}

/** Write the whole in-memory set through a temporary file, silently. */
async function persist(): Promise<void> {
  try {
    const file = statePath()
    // No safe directory: the in-memory set still guards this process, only the
    // persistence is skipped.
    if (file.length === 0) return
    const entries: Record<string, BlockedEntry> = {}
    for (const [id, at] of blocked) {
      entries[id] = { at, reason: 'auth-revoked' }
    }
    const state: State = { version: VERSION, blocked: entries }
    const payload = Buffer.from(`${JSON.stringify(state)}\n`, 'utf8')
    // A state that cannot be bounded is never written; memory still holds it.
    if (payload.length > MAX_STATE_BYTES) return
    await writeStateFile(file, payload)
  } catch {
    // Guard state is best-effort: an unwritable path never reaches the plugin.
  }
}

/**
 * Run one state operation after every earlier one has finished.
 *
 * The tail always settles, so a rejected or slow-failing operation cannot leave
 * the queue rejected and cannot keep later callers waiting.
 */
async function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const previous = queue
  let release: () => void = () => {}
  const gate = new Promise<void>((settle) => {
    release = settle
  })
  queue = previous.then(
    () => gate,
    () => gate,
  )
  try {
    await previous.catch(() => undefined)
    return await operation()
  } finally {
    release()
  }
}

/**
 * Load the persisted ids into the in-memory set and return a snapshot of every
 * blocked id. A missing, unreadable or corrupt file simply leaves the set as it
 * is.
 */
export async function loadBlockedAuth(): Promise<Set<string>> {
  try {
    return await serialize(async () => {
      const file = statePath()
      if (file.length > 0) {
        try {
          const restored = await readStateFile(file)
          if (restored !== undefined) {
            for (const [id, at] of restored) blocked.set(id, at)
          }
        } catch {
          // Missing or invalid state keeps the in-memory set unchanged.
        }
      }
      return new Set(blocked.keys())
    })
  } catch {
    return new Set(blocked.keys())
  }
}

/** Remember `id` as revoked and persist the set. */
export async function blockAuthCredential(id: string): Promise<void> {
  if (!usableID(id)) return
  try {
    await serialize(async () => {
      blocked.set(id, Date.now())
      await persist()
    })
  } catch {
    // Contained: the id stays blocked in memory for this process.
  }
}

/** Forget `id` again, e.g. after the host reported a fresh sign-in. */
export async function unblockAuthCredential(id: string): Promise<void> {
  if (!usableID(id)) return
  try {
    await serialize(async () => {
      blocked.delete(id)
      await persist()
    })
  } catch {
    // Contained: the id stays forgotten in memory for this process.
  }
}