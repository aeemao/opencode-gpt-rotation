/**
 * Opt-in, authenticated, loopback-only control surface for the live dashboard.
 *
 * Nothing here exists unless `dashboardEnabled()` is true: no socket, no
 * launcher file, no timer. When enabled, the server binds only
 * `127.0.0.1:0`, requires private owner-only storage, and writes an owner-only
 * atomic `dashboard-launch.html` containing a fresh reusable 256-bit launch
 * capability in the URL fragment for that server start. The same bookmark
 * file can be opened repeatedly until the server stops; on stop it is
 * overwritten atomically with an inert page carrying no token or redirect.
 *
 * A successful bootstrap exchanges the capability for a 256-bit session bearer
 * (at most four sessions, 15 minutes idle) without consuming the capability.
 * `POST /view` and `POST /switch`
 * require that session. Every request must carry the exact loopback `Host`,
 * every `POST` the exact `Origin`, and foreign fetch metadata is rejected,
 * except cross-site top-level `GET /` navigations to the inert shell. Read
 * polling never extends a session's idle window. Responses never carry CORS
 * headers, never cache and never log tokens.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { lstat, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { Socket } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'
import type { HistoryEntry } from './dashboard-history.ts'
import { renderLiveShell } from './dashboard-live.ts'
import { dashboardEnabled, win32PrivateStorageEnabled } from './flags.ts'
import { privateStorageSupported } from './paths.ts'
import type { ManualResult } from './policy.ts'
import {
  parsePreferencePatch,
  parsePreferences,
  type PreferencePatch,
  type Preferences,
} from './preferences.ts'
import { assertWindowsPath } from './storage-safety.ts'
import type { DashboardData } from './usage.ts'

export type LiveProfile = {
  number: number
  label?: string
  selectable: boolean
}

export type LiveView = {
  data: DashboardData
  profiles: readonly LiveProfile[]
  history: readonly HistoryEntry[]
  revision: string
  recoverable: boolean
}

export type SwitchRequest = {
  target: number
  revision: string
  resume: boolean
}

export type SwitchReply = {
  outcome: ManualResult['outcome']
  recovery: 'not-requested' | 'scheduled' | 'ineligible'
}

export type NextRequest = {
  readonly revision: string
  readonly resume: boolean
}

export type NextReply =
  | {
      readonly outcome: 'activated'
      readonly recovery: 'not-requested' | 'scheduled' | 'ineligible'
    }
  | {
      readonly outcome: 'no-candidate' | 'stale' | 'failed' | 'unavailable'
      readonly recovery: 'not-requested'
    }

export type DashboardHost = {
  view(): Promise<LiveView | undefined>
  switch(request: SwitchRequest): Promise<SwitchReply>
  getPreferences?(): Promise<Preferences | undefined>
  updatePreferences?(patch: PreferencePatch): Promise<Preferences | undefined>
  next?(request: NextRequest): Promise<NextReply>
  onClose?(): void
}

export type DashboardHandle = {
  close(): Promise<void>
}

type InfraError =
  | 'bad-request'
  | 'forbidden'
  | 'not-found'
  | 'method-not-allowed'
  | 'payload-too-large'
  | 'unavailable'

type Launch = {
  digest: Buffer
}

type Session = {
  digest: Buffer
  lastSeen: number
}

type ControlState = {
  host: DashboardHost
  directory: string
  port: number
  closed: boolean
  closing: Promise<void> | undefined
  launch: Launch | undefined
  launcher: Buffer | undefined
  launchWrite: Promise<void>
  sessions: Session[]
  abortHandler: (() => void) | undefined
}

const LOOPBACK = '127.0.0.1'
const LAUNCHER_FILE = 'dashboard-launch.html'
const LAUNCHER_LOCK_FILE = `.${LAUNCHER_FILE}.lock`
const LAUNCHER_LOCK_RECLAIM_FILE = `${LAUNCHER_LOCK_FILE}.reclaim`
const LAUNCHER_LOCK_TIMEOUT_MS = 2000
const LAUNCHER_LOCK_RETRY_MS = 25
const LAUNCHER_LOCK_INVALID_GRACE_MS = 250
const LAUNCHER_LOCK_MAX_BYTES = 128
const LAUNCHER_LOCK_TOKEN_BYTES = 16
const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600
const PERMISSION_MASK = 0o7777
const MAX_LAUNCHER_BYTES = 32 * 1024
const TOKEN_BYTES = 32
const NONCE_BYTES = 16
const TOKEN_PATTERN = /^Bearer ([A-Za-z0-9_-]{43})$/
const SESSION_IDLE_MS = 15 * 60_000
const MAX_SESSIONS = 4
const MAX_BODY_BYTES = 4096
const REQUEST_TIMEOUT_MS = 5000
const MAX_HEADER_BYTES = 8192
const MIN_TARGET = 1
const MAX_TARGET = 512
const MAX_REVISION_LENGTH = 256
const MAX_PROFILES = 512
const MAX_HISTORY_ROWS = 100
const MAX_PROFILE_NUMBER = 1_000_000
const MAX_PROFILE_LABEL_LENGTH = 200
const PRINTABLE = /^[\x21-\x7e]+$/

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

const OUTCOMES: ReadonlySet<string> = new Set([
  'activated',
  'already-active',
  'busy',
  'stale',
  'unavailable',
  'failed',
])

const RECOVERIES: ReadonlySet<string> = new Set([
  'not-requested',
  'scheduled',
  'ineligible',
])

const SWITCH_KEYS = ['target', 'revision', 'resume'] as const
const NEXT_KEYS = ['revision', 'resume'] as const
const NEXT_NO_CANDIDATE_OUTCOMES: ReadonlySet<string> = new Set([
  'no-candidate',
  'stale',
  'failed',
  'unavailable',
])

class UnsafeDashboardError extends Error {}
class LauncherLockUnavailableError extends UnsafeDashboardError {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value)
  if (actual.length !== keys.length) return false
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false
  }
  return true
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  )
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function sameDigest(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right)
}

function sameBytes(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right)
}

function bearerToken(req: IncomingMessage): string | undefined {
  const value = req.headers.authorization
  if (typeof value !== 'string') return undefined
  const match = TOKEN_PATTERN.exec(value)
  return match === null ? undefined : match[1]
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
 * Private storage on win32 is reachable only through the opt-in
 * `OPENAI_OAUTH_WIN32_STORAGE` flag; the POSIX branch is unchanged.
 */
function win32PrivateStorage(): boolean {
  return process.platform === 'win32' && win32PrivateStorageEnabled()
}

function assertSafeDirectory(stats: Stats): void {
  if (win32PrivateStorage()) {
    if (!stats.isDirectory()) {
      throw new UnsafeDashboardError('Unsafe dashboard directory')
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
    throw new UnsafeDashboardError('Unsafe dashboard directory')
  }
}

function assertSafeFile(stats: Stats): void {
  if (win32PrivateStorage()) {
    // A second hard link to a private file is a leak on win32 too: only a
    // single-link regular file may carry the launcher.
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new UnsafeDashboardError('Unsafe dashboard file')
    }
    return
  }
  const uid = expectedUid()
  if (
    !stats.isFile() ||
    stats.nlink !== 1 ||
    uid === undefined ||
    stats.uid !== uid ||
    (stats.mode & PERMISSION_MASK) !== FILE_MODE
  ) {
    throw new UnsafeDashboardError('Unsafe dashboard file')
  }
}

function assertSafeLockFile(stats: Stats): void {
  if (win32PrivateStorage()) {
    // Win32 reports no uid and `0o666` for every file, so the launcher lock is
    // held to the only invariants left there: a regular file with exactly one
    // link, never a link or a junction target.
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
    }
    return
  }
  const uid = expectedUid()
  if (
    !stats.isFile() ||
    stats.nlink !== 1 ||
    uid === undefined ||
    stats.uid !== uid ||
    ((stats.mode & PERMISSION_MASK) & ~FILE_MODE) !== 0
  ) {
    throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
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

async function ensureDirectory(directory: string): Promise<void> {
  let created = false
  try {
    await mkdir(directory, { mode: DIRECTORY_MODE })
    created = true
  } catch (error) {
    if (!isErrno(error, 'EEXIST')) {
      if (!isErrno(error, 'ENOENT')) {
        throw new UnsafeDashboardError('Unsafe dashboard directory')
      }
      try {
        await mkdir(dirname(directory), {
          recursive: true,
          mode: DIRECTORY_MODE,
        })
      } catch {
        throw new UnsafeDashboardError('Unsafe dashboard directory')
      }
      try {
        await mkdir(directory, { mode: DIRECTORY_MODE })
        created = true
      } catch (retryError) {
        if (!isErrno(retryError, 'EEXIST')) {
          throw new UnsafeDashboardError('Unsafe dashboard directory')
        }
      }
    }
  }

  let handle: FileHandle | undefined
  try {
    handle = await open(directory, DIRECTORY_FLAGS)
    // Win32 cannot fchmod a directory descriptor (EPERM); modes are a POSIX
    // concept there, so only the flag-gated win32 path skips it.
    if (created && !win32PrivateStorage()) await handle.chmod(DIRECTORY_MODE)
    const stats = await handle.stat()
    assertSafeDirectory(stats)
    // Win32 cannot pass `O_NOFOLLOW`, so the descriptor may have resolved
    // through a junction instead of the private directory itself.
    await assertWindowsPath(directory, 'directory', stats)
  } catch (error) {
    if (error instanceof UnsafeDashboardError) throw error
    throw new UnsafeDashboardError('Unsafe dashboard directory')
  } finally {
    await closeQuietly(handle)
  }
}

async function assertDirectorySafe(directory: string): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(directory, DIRECTORY_FLAGS)
    const stats = await handle.stat()
    assertSafeDirectory(stats)
    await assertWindowsPath(directory, 'directory', stats)
  } catch (error) {
    if (error instanceof UnsafeDashboardError) throw error
    throw new UnsafeDashboardError('Unsafe dashboard directory')
  } finally {
    await closeQuietly(handle)
  }
}

async function validateExistingLauncher(file: string): Promise<boolean> {
  let handle: FileHandle | undefined
  try {
    try {
      handle = await open(file, READ_FLAGS)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return false
      throw new UnsafeDashboardError('Unsafe dashboard launcher')
    }
    const stats = await handle.stat()
    assertSafeFile(stats)
    try {
      await assertWindowsPath(file, 'file', stats)
    } catch (error) {
      // The launcher disappeared between `open` and `lstat`: treat it as absent
      // so the caller keeps its existing "no launcher yet" branch.
      if (isErrno(error, 'ENOENT')) return false
      throw error
    }
    if (stats.size > MAX_LAUNCHER_BYTES) {
      throw new UnsafeDashboardError('Unsafe dashboard launcher')
    }
    return true
  } catch (error) {
    if (error instanceof UnsafeDashboardError) throw error
    throw new UnsafeDashboardError('Unsafe dashboard launcher')
  } finally {
    await closeQuietly(handle)
  }
}

async function readLauncherContent(file: string): Promise<Buffer | undefined> {
  let handle: FileHandle | undefined
  try {
    try {
      handle = await open(file, READ_FLAGS)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined
      throw new UnsafeDashboardError('Unsafe dashboard launcher')
    }
    const stats = await handle.stat()
    assertSafeFile(stats)
    try {
      await assertWindowsPath(file, 'file', stats)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    }
    if (stats.size > MAX_LAUNCHER_BYTES) {
      throw new UnsafeDashboardError('Unsafe dashboard launcher')
    }
    const data = Buffer.alloc(stats.size + 1)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(
        data,
        offset,
        data.length - offset,
        offset,
      )
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== stats.size) {
      throw new UnsafeDashboardError('Unsafe dashboard launcher')
    }
    return data.subarray(0, stats.size)
  } catch (error) {
    if (error instanceof UnsafeDashboardError) throw error
    throw new UnsafeDashboardError('Unsafe dashboard launcher')
  } finally {
    await closeQuietly(handle)
  }
}

type LauncherLockOwner = {
  pid: number
  token: string
}

type LauncherLockSnapshot = {
  dev: number
  ino: number
  mtimeMs: number
  pid: number | undefined
  token: string | undefined
}

type LauncherLockInspection =
  | { state: 'missing' }
  | { state: 'wait' }
  | { state: 'reclaim'; snapshot: LauncherLockSnapshot }

function launcherLockContent(token: string): Buffer {
  return Buffer.from(`${process.pid}\n${token}\n`, 'utf8')
}

function parseLauncherLockOwner(content: string): LauncherLockOwner | undefined {
  const trimmed = content.endsWith('\n') ? content.slice(0, -1) : content
  const parts = trimmed.split('\n')
  if (parts.length !== 2) return undefined
  if (!/^[1-9][0-9]*$/.test(parts[0])) return undefined
  const pid = Number(parts[0])
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) {
    return undefined
  }
  const token = parts[1]
  if (
    token.length !== LAUNCHER_LOCK_TOKEN_BYTES * 2 ||
    !/^[0-9a-f]+$/.test(token)
  ) {
    return undefined
  }
  return { pid, token }
}

function isLauncherLockOwnerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !isErrno(error, 'ESRCH')
  }
}

function sameLauncherLockSnapshot(
  left: LauncherLockSnapshot,
  right: LauncherLockSnapshot,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mtimeMs === right.mtimeMs &&
    left.pid === right.pid &&
    left.token === right.token
  )
}

function waitForLauncherLock(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function readLauncherLock(
  path: string,
): Promise<LauncherLockInspection> {
  let handle: FileHandle | undefined
  try {
    try {
      handle = await open(path, READ_FLAGS)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return { state: 'missing' }
      throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
    }
    const stats = await handle.stat()
    assertSafeLockFile(stats)
    try {
      await assertWindowsPath(path, 'file', stats)
    } catch (error) {
      // A lock unlinked between `open` and `lstat` is simply absent again, so
      // the caller retries or reclaims instead of failing the whole write.
      if (isErrno(error, 'ENOENT')) return { state: 'missing' }
      throw error
    }
    const snapshot: LauncherLockSnapshot = {
      dev: stats.dev,
      ino: stats.ino,
      mtimeMs: stats.mtimeMs,
      pid: undefined,
      token: undefined,
    }
    if (stats.size <= LAUNCHER_LOCK_MAX_BYTES) {
      const data = Buffer.alloc(stats.size + 1)
      let offset = 0
      while (offset < data.length) {
        const { bytesRead } = await handle.read(
          data,
          offset,
          data.length - offset,
          offset,
        )
        if (bytesRead === 0) break
        offset += bytesRead
      }
      if (offset !== stats.size) {
        throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
      }
      const owner = parseLauncherLockOwner(
        data.subarray(0, stats.size).toString('utf8'),
      )
      if (owner !== undefined) {
        snapshot.pid = owner.pid
        snapshot.token = owner.token
      }
    }
    if (snapshot.pid !== undefined) {
      if (isLauncherLockOwnerAlive(snapshot.pid)) return { state: 'wait' }
      return { state: 'reclaim', snapshot }
    }
    if (Date.now() - stats.mtimeMs > LAUNCHER_LOCK_INVALID_GRACE_MS) {
      return { state: 'reclaim', snapshot }
    }
    return { state: 'wait' }
  } catch (error) {
    if (error instanceof UnsafeDashboardError) throw error
    throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
  } finally {
    await closeQuietly(handle)
  }
}

async function releaseLauncherLockFile(
  path: string,
  handle: FileHandle,
): Promise<void> {
  try {
    const own = await handle.stat()
    let current: Stats | undefined
    try {
      current = await lstat(path)
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error
    }
    if (
      current !== undefined &&
      current.dev === own.dev &&
      current.ino === own.ino
    ) {
      try {
        await unlink(path)
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) throw error
      }
    }
  } finally {
    await closeQuietly(handle)
  }
}

async function reclaimLauncherLock(
  directory: string,
  lockPath: string,
  reclaimPath: string,
  expected: LauncherLockSnapshot,
): Promise<boolean> {
  await assertDirectorySafe(directory)
  let reclaim: FileHandle | undefined
  try {
    try {
      reclaim = await open(reclaimPath, TEMP_FLAGS, FILE_MODE)
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) {
        throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
      }
      const state = await readLauncherLock(reclaimPath)
      if (state.state === 'reclaim') {
        try {
          await unlink(reclaimPath)
        } catch (unlinkError) {
          if (!isErrno(unlinkError, 'ENOENT')) {
            throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
          }
        }
      }
      return false
    }
    const reclaimHandle = reclaim
    try {
      await reclaimHandle.chmod(FILE_MODE)
      const reclaimStats = await reclaimHandle.stat()
      assertSafeLockFile(reclaimStats)
      await assertWindowsPath(reclaimPath, 'file', reclaimStats)
      await reclaimHandle.writeFile(
        launcherLockContent(
          randomBytes(LAUNCHER_LOCK_TOKEN_BYTES).toString('hex'),
        ),
      )
      const current = await readLauncherLock(lockPath)
      if (current.state === 'missing') return true
      if (
        current.state !== 'reclaim' ||
        !sameLauncherLockSnapshot(current.snapshot, expected)
      ) {
        return false
      }
      try {
        await unlink(lockPath)
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) {
          throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
        }
      }
      return true
    } catch (error) {
      if (error instanceof UnsafeDashboardError) throw error
      throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
    }
  } finally {
    if (reclaim !== undefined) {
      try {
        await releaseLauncherLockFile(reclaimPath, reclaim)
      } catch {
        // Best-effort cleanup of our exclusive reclaim marker.
      }
    }
  }
}

async function acquireLauncherLock(
  directory: string,
): Promise<{ release(): Promise<void> }> {
  const lockPath = join(directory, LAUNCHER_LOCK_FILE)
  const reclaimPath = join(directory, LAUNCHER_LOCK_RECLAIM_FILE)
  const token = randomBytes(LAUNCHER_LOCK_TOKEN_BYTES).toString('hex')
  const deadline = Date.now() + LAUNCHER_LOCK_TIMEOUT_MS
  await assertDirectorySafe(directory)
  for (;;) {
    let handle: FileHandle | undefined
    try {
      handle = await open(lockPath, TEMP_FLAGS, FILE_MODE)
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) {
        throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
      }
    }
    if (handle !== undefined) {
      const lockHandle = handle
      try {
        await lockHandle.chmod(FILE_MODE)
        const lockStats = await lockHandle.stat()
        assertSafeLockFile(lockStats)
        await assertWindowsPath(lockPath, 'file', lockStats)
        await lockHandle.writeFile(launcherLockContent(token))
      } catch (error) {
        try {
          await releaseLauncherLockFile(lockPath, lockHandle)
        } catch {
          // Best-effort cleanup of our exclusive lock file.
        }
        if (error instanceof UnsafeDashboardError) throw error
        throw new UnsafeDashboardError('Unsafe dashboard launcher lock')
      }
      let released = false
      return {
        release: async () => {
          if (released) return
          released = true
          await releaseLauncherLockFile(lockPath, lockHandle)
        },
      }
    }
    const state = await readLauncherLock(lockPath)
    if (state.state === 'missing') continue
    if (state.state === 'reclaim') {
      if (
        await reclaimLauncherLock(
          directory,
          lockPath,
          reclaimPath,
          state.snapshot,
        )
      ) {
        continue
      }
    }
    const now = Date.now()
    if (now >= deadline) {
      throw new LauncherLockUnavailableError(
        'Dashboard launcher lock unavailable',
      )
    }
    await waitForLauncherLock(
      Math.min(LAUNCHER_LOCK_RETRY_MS, Math.max(1, deadline - now)),
    )
  }
}

async function withLauncherLock<T>(
  directory: string,
  action: () => Promise<T>,
): Promise<T> {
  const lock = await acquireLauncherLock(directory)
  try {
    return await action()
  } finally {
    await lock.release()
  }
}

async function neutralizeLauncher(
  directory: string,
  owned: Buffer,
): Promise<void> {
  await withLauncherLock(directory, async () => {
    const target = join(directory, LAUNCHER_FILE)
    await assertDirectorySafe(directory)
    const exists = await validateExistingLauncher(target)
    if (!exists) return

    const temp = join(
      directory,
      `.${LAUNCHER_FILE}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
    )
    let handle: FileHandle | undefined
    let tempExists = false
    try {
      handle = await open(temp, TEMP_FLAGS, FILE_MODE)
      tempExists = true
      await handle.chmod(FILE_MODE)
      assertSafeFile(await handle.stat())
      await handle.writeFile(Buffer.from(stoppedHtml(), 'utf8'))
      await handle.sync()
      await handle.close()
      handle = undefined

      await assertDirectorySafe(directory)
      const current = await readLauncherContent(target)
      if (current === undefined || !sameBytes(current, owned)) return
      await rename(temp, target)
      tempExists = false
    } finally {
      await closeQuietly(handle)
      if (tempExists) {
        try {
          await unlink(temp)
        } catch {
          // Best-effort cleanup of our exclusive temporary file.
        }
      }
    }
  })
}

async function writeLauncherAtomic(
  directory: string,
  payload: Buffer,
): Promise<void> {
  await withLauncherLock(directory, async () => {
    const target = join(directory, LAUNCHER_FILE)
    await assertDirectorySafe(directory)
    await validateExistingLauncher(target)

    const temp = join(
      directory,
      `.${LAUNCHER_FILE}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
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
      await validateExistingLauncher(target)
      await rename(temp, target)
      tempExists = false
    } finally {
      await closeQuietly(handle)
      if (tempExists) {
        try {
          await unlink(temp)
        } catch {
          // Best-effort cleanup of our exclusive temporary file.
        }
      }
    }
  })
}

async function removeLauncherIfOwned(
  directory: string,
  owned: readonly (Buffer | undefined)[],
): Promise<void> {
  await withLauncherLock(directory, async () => {
    await assertDirectorySafe(directory)
    const target = join(directory, LAUNCHER_FILE)
    const exists = await validateExistingLauncher(target)
    if (!exists) return
    const current = await readLauncherContent(target)
    if (current === undefined) return
    if (
      !owned.some(
        (candidate) => candidate !== undefined && sameBytes(current, candidate),
      )
    ) {
      return
    }
    try {
      await unlink(target)
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error
    }
  })
}

function launchHtml(port: number, token: string): string {
  const url = `http://${LOOPBACK}:${port}/#${token}`
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<meta http-equiv="refresh" content="0;url=${url}">`,
    '<title>OpenCode rotation dashboard</title>',
    '</head>',
    '<body>',
    `<p><a href="${url}">Open dashboard</a></p>`,
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

function stoppedHtml(): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    '<title>OpenCode rotation dashboard</title>',
    '</head>',
    '<body>',
    '<p>Panel stopped. Open dashboard-launch.html again when OpenCode is running.</p>',
    '<p lang="ru">Панель остановлена. Откройте dashboard-launch.html снова, когда OpenCode запущен.</p>',
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

function publishLauncher(state: ControlState): Promise<void> {
  state.launchWrite = state.launchWrite
    .then(async () => {
      if (state.closed) return
      const token = randomBytes(TOKEN_BYTES).toString('base64url')
      const next: Launch = {
        digest: digest(token),
      }
      state.launch = next
      const previousLauncher = state.launcher
      const payload = Buffer.from(launchHtml(state.port, token), 'utf8')
      try {
        await writeLauncherAtomic(state.directory, payload)
        state.launcher = payload
      } catch (error) {
        if (state.launch === next) state.launch = undefined
        if (!(error instanceof LauncherLockUnavailableError)) {
          const owned = [previousLauncher, payload].filter(
            (candidate): candidate is Buffer => candidate !== undefined,
          )
          try {
            await removeLauncherIfOwned(state.directory, owned)
          } catch {
            // Best-effort revocation of only our own launcher bytes.
          }
        }
      }
    })
    .catch(() => {})
  return state.launchWrite
}

function commonHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  res.setHeader('Connection', 'close')
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  commonHeaders(res)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(payload.length))
  res.end(payload)
}

function sendError(
  res: ServerResponse,
  status: number,
  error: InfraError,
  allow?: string,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return
  if (allow !== undefined) res.setHeader('Allow', allow)
  sendJson(res, status, { error })
}

function headerCount(req: IncomingMessage, name: string): number {
  const raw = req.rawHeaders
  let count = 0
  for (let index = 0; index + 1 < raw.length; index += 2) {
    if (raw[index].toLowerCase() === name) count += 1
  }
  return count
}

function requestTrusted(
  state: ControlState,
  req: IncomingMessage,
  method: string,
  path: string | undefined,
): boolean {
  const expectedHost = `${LOOPBACK}:${state.port}`
  const expectedOrigin = `http://${LOOPBACK}:${state.port}`
  if (headerCount(req, 'host') !== 1) return false
  const host = req.headers.host
  if (typeof host !== 'string' || host.length === 0) return false
  if (host !== expectedHost) return false
  for (const name of [
    'origin',
    'authorization',
    'sec-fetch-site',
    'sec-fetch-mode',
    'sec-fetch-dest',
  ]) {
    if (headerCount(req, name) > 1) return false
  }
  const origin = req.headers.origin
  if (origin === 'null') return false
  if (origin !== undefined) {
    if (typeof origin !== 'string' || origin !== expectedOrigin) return false
  }
  if (method === 'POST') {
    if (typeof origin !== 'string' || origin !== expectedOrigin) return false
  }
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && typeof site !== 'string') return false
  const mode = req.headers['sec-fetch-mode']
  if (mode !== undefined && typeof mode !== 'string') return false
  const dest = req.headers['sec-fetch-dest']
  if (dest !== undefined && typeof dest !== 'string') return false
  const crossSiteTopLevel =
    method === 'GET' &&
    path === '/' &&
    site === 'cross-site' &&
    mode === 'navigate' &&
    dest === 'document'
  if (site !== undefined) {
    if (method === 'POST') {
      if (site !== 'same-origin') return false
    } else if (site === 'cross-site') {
      if (!crossSiteTopLevel) return false
    } else if (site !== 'same-origin' && site !== 'none') {
      return false
    }
  }
  if (mode !== undefined) {
    if (method === 'POST') {
      if (mode !== 'cors' && mode !== 'same-origin') return false
    } else if (
      mode !== 'cors' &&
      mode !== 'same-origin' &&
      mode !== 'navigate'
    ) {
      return false
    }
  }
  return true
}

type BodyResult =
  | { ok: true; value: unknown }
  | {
      ok: false
      status: 400 | 413
      error: 'bad-request' | 'payload-too-large'
    }

function readBody(
  req: IncomingMessage,
): Promise<
  | { ok: true; text: string }
  | {
      ok: false
      status: 400 | 413
      error: 'bad-request' | 'payload-too-large'
    }
> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const cleanup = (): void => {
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onBad)
      req.removeListener('aborted', onBad)
      req.removeListener('close', onClose)
    }
    const finish = (
      result:
        | { ok: true; text: string }
        | {
            ok: false
            status: 400 | 413
            error: 'bad-request' | 'payload-too-large'
          },
    ): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const onData = (chunk: Buffer | string): void => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buffer.length
      if (total > MAX_BODY_BYTES) {
        finish({ ok: false, status: 413, error: 'payload-too-large' })
        try {
          req.resume()
        } catch {
          // Socket may already be gone.
        }
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => {
      finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') })
    }
    const onBad = (): void => {
      finish({ ok: false, status: 400, error: 'bad-request' })
    }
    const onClose = (): void => {
      finish({ ok: false, status: 400, error: 'bad-request' })
    }
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onBad)
    req.once('aborted', onBad)
    req.once('close', onClose)
  })
}

async function readJson(req: IncomingMessage): Promise<BodyResult> {
  const contentType = req.headers['content-type']
  if (typeof contentType !== 'string') {
    return { ok: false, status: 400, error: 'bad-request' }
  }
  const mime = contentType.split(';', 1)[0].trim().toLowerCase()
  if (mime !== 'application/json') {
    return { ok: false, status: 400, error: 'bad-request' }
  }
  const lengthHeader = req.headers['content-length']
  if (lengthHeader !== undefined) {
    if (
      typeof lengthHeader !== 'string' ||
      !/^(0|[1-9][0-9]*)$/.test(lengthHeader)
    ) {
      return { ok: false, status: 400, error: 'bad-request' }
    }
    const declared = Number(lengthHeader)
    if (!Number.isSafeInteger(declared)) {
      return { ok: false, status: 400, error: 'bad-request' }
    }
    if (declared > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'payload-too-large' }
    }
  }
  const body = await readBody(req)
  if (!body.ok) return body
  let parsed: unknown
  try {
    parsed = JSON.parse(body.text)
  } catch {
    return { ok: false, status: 400, error: 'bad-request' }
  }
  return { ok: true, value: parsed }
}

function isExactObject(value: unknown, keys: readonly string[]): boolean {
  return isRecord(value) && hasExactKeys(value, keys)
}

function parseSwitchRequest(value: unknown): SwitchRequest | undefined {
  if (!isExactObject(value, SWITCH_KEYS)) return undefined
  const record = value as Record<string, unknown>
  const target = record.target
  if (
    typeof target !== 'number' ||
    !Number.isSafeInteger(target) ||
    target < MIN_TARGET ||
    target > MAX_TARGET
  ) {
    return undefined
  }
  const revision = record.revision
  if (
    typeof revision !== 'string' ||
    revision.length === 0 ||
    revision.length > MAX_REVISION_LENGTH ||
    !PRINTABLE.test(revision)
  ) {
    return undefined
  }
  const resume = record.resume
  if (typeof resume !== 'boolean') return undefined
  return { target, revision, resume }
}

export function parseNextRequest(value: unknown): NextRequest | undefined {
  if (!isExactObject(value, NEXT_KEYS)) return undefined
  const record = value as Record<string, unknown>
  const revision = record.revision
  if (
    typeof revision !== 'string' ||
    revision.length === 0 ||
    revision.length > MAX_REVISION_LENGTH ||
    !PRINTABLE.test(revision)
  ) {
    return undefined
  }
  const resume = record.resume
  if (typeof resume !== 'boolean') return undefined
  return { revision, resume }
}

function isLiveView(value: unknown): value is LiveView {
  if (!isExactObject(value, ['data', 'profiles', 'history', 'revision', 'recoverable'])) {
    return false
  }
  const record = value as Record<string, unknown>
  if (!isRecord(record.data)) return false
  const profiles = record.profiles
  if (!Array.isArray(profiles) || profiles.length > MAX_PROFILES) return false
  for (const profile of profiles) {
    if (!isRecord(profile)) return false
    const keys = Object.keys(profile)
    if (keys.length < 2 || keys.length > 3) return false
    for (const key of keys) {
      if (key !== 'number' && key !== 'label' && key !== 'selectable') {
        return false
      }
    }
    const number = profile.number
    if (
      typeof number !== 'number' ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      number > MAX_PROFILE_NUMBER
    ) {
      return false
    }
    if (
      profile.label !== undefined &&
      (typeof profile.label !== 'string' ||
        profile.label.length > MAX_PROFILE_LABEL_LENGTH)
    ) {
      return false
    }
    if (typeof profile.selectable !== 'boolean') return false
  }
  const history = record.history
  if (!Array.isArray(history) || history.length > MAX_HISTORY_ROWS) return false
  for (const entry of history) {
    if (!isRecord(entry)) return false
  }
  const revision = record.revision
  if (
    typeof revision !== 'string' ||
    revision.length === 0 ||
    revision.length > MAX_REVISION_LENGTH ||
    !PRINTABLE.test(revision)
  ) {
    return false
  }
  return typeof record.recoverable === 'boolean'
}

function normalizeReply(value: unknown): SwitchReply | undefined {
  if (!isRecord(value)) return undefined
  const outcome = value.outcome
  const recovery = value.recovery
  if (typeof outcome !== 'string' || !OUTCOMES.has(outcome)) return undefined
  if (typeof recovery !== 'string' || !RECOVERIES.has(recovery)) {
    return undefined
  }
  return {
    outcome: outcome as SwitchReply['outcome'],
    recovery: recovery as SwitchReply['recovery'],
  }
}

export function normalizeNextReply(value: unknown): NextReply | undefined {
  if (!isExactObject(value, ['outcome', 'recovery'])) return undefined
  const record = value as Record<string, unknown>
  const outcome = record.outcome
  const recovery = record.recovery
  if (typeof outcome !== 'string' || typeof recovery !== 'string') {
    return undefined
  }
  if (outcome === 'activated') {
    if (!RECOVERIES.has(recovery)) return undefined
    return {
      outcome,
      recovery: recovery as Extract<NextReply, { outcome: 'activated' }>['recovery'],
    }
  }
  if (!NEXT_NO_CANDIDATE_OUTCOMES.has(outcome)) return undefined
  if (recovery !== 'not-requested') return undefined
  return {
    outcome: outcome as Exclude<NextReply['outcome'], 'activated'>,
    recovery,
  }
}

function switchStatus(outcome: string): number {
  if (outcome === 'activated') return 200
  if (outcome === 'unavailable') return 503
  return 409
}

function nextStatus(outcome: string): number {
  if (outcome === 'activated') return 200
  if (outcome === 'unavailable') return 503
  return 409
}

function pruneSessions(state: ControlState, now: number): void {
  state.sessions = state.sessions.filter(
    (session) => now - session.lastSeen <= SESSION_IDLE_MS,
  )
}

function authenticate(
  state: ControlState,
  req: IncomingMessage,
  now: number,
  renew: boolean,
): boolean {
  const token = bearerToken(req)
  if (token === undefined) return false
  const candidate = digest(token)
  let matched: Session | undefined
  for (const session of state.sessions) {
    if (sameDigest(candidate, session.digest)) matched = session
  }
  if (matched === undefined) return false
  if (now - matched.lastSeen > SESSION_IDLE_MS) {
    state.sessions = state.sessions.filter((session) => session !== matched)
    return false
  }
  if (renew) matched.lastSeen = now
  pruneSessions(state, now)
  return true
}

async function serveShell(res: ServerResponse): Promise<void> {
  const nonce = randomBytes(NONCE_BYTES).toString('base64url')
  let html: string
  try {
    const rendered = await renderLiveShell(nonce)
    if (typeof rendered !== 'string') throw new Error('Invalid shell')
    html = rendered
  } catch {
    sendError(res, 503, 'unavailable')
    return
  }
  if (res.headersSent || res.writableEnded || res.destroyed) return
  commonHeaders(res)
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`,
  )
  res.end(html)
}

async function serveBootstrap(
  state: ControlState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const token = bearerToken(req)
  const current = state.launch
  if (token === undefined || current === undefined) {
    sendError(res, 403, 'forbidden')
    return
  }
  if (!sameDigest(digest(token), current.digest)) {
    sendError(res, 403, 'forbidden')
    return
  }
  const body = await readJson(req)
  if (!body.ok) {
    sendError(res, body.status, body.error)
    return
  }
  if (!isExactObject(body.value, [])) {
    sendError(res, 400, 'bad-request')
    return
  }
  const committedAt = Date.now()
  if (state.closed || state.launch !== current) {
    sendError(res, 403, 'forbidden')
    return
  }
  const sessionToken = randomBytes(TOKEN_BYTES).toString('base64url')
  const sessionDigest = digest(sessionToken)
  pruneSessions(state, committedAt)
  if (state.sessions.length >= MAX_SESSIONS) {
    let oldestIndex = 0
    for (let index = 1; index < state.sessions.length; index += 1) {
      if (state.sessions[index].lastSeen < state.sessions[oldestIndex].lastSeen) {
        oldestIndex = index
      }
    }
    state.sessions.splice(oldestIndex, 1)
  }
  state.sessions.push({ digest: sessionDigest, lastSeen: committedAt })
  sendJson(res, 200, { token: sessionToken })
}

async function serveView(
  state: ControlState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJson(req)
  if (!body.ok) {
    sendError(res, body.status, body.error)
    return
  }
  if (!isExactObject(body.value, [])) {
    sendError(res, 400, 'bad-request')
    return
  }
  const now = Date.now()
  if (state.closed || !authenticate(state, req, now, false)) {
    sendError(res, 403, 'forbidden')
    return
  }
  let view: LiveView | undefined
  try {
    view = await state.host.view()
  } catch {
    view = undefined
  }
  if (view === undefined || !isLiveView(view)) {
    sendError(res, 503, 'unavailable')
    return
  }
  let language: 'en' | 'ru' | undefined
  let automaticTraversal: '0' | '1' | undefined
  const getPreferences = state.host.getPreferences
  if (typeof getPreferences === 'function') {
    try {
      const preferences = parsePreferences(
        await getPreferences.call(state.host),
      )
      if (preferences !== undefined) {
        language = preferences.language
        automaticTraversal = preferences.automaticTraversal ? '1' : '0'
      }
    } catch {
      language = undefined
      automaticTraversal = undefined
    }
  }
  /*
   * A caller that vanished while the host was awaited never receives this
   * view, so it must not renew the session: only a deliverable response does,
   * using the same non-delivery guard as `sendJson`. `req.destroyed` is
   * deliberately not consulted, because a fully read body leaves the request
   * closed on a connection that is still live.
   */
  if (res.headersSent || res.writableEnded || res.destroyed) return
  if (state.closed || !authenticate(state, req, Date.now(), true)) {
    sendError(res, 403, 'forbidden')
    return
  }
  if (language !== undefined && automaticTraversal !== undefined) {
    res.setHeader('X-Rotation-Language', language)
    res.setHeader('X-Rotation-Automatic-Traversal', automaticTraversal)
  }
  sendJson(res, 200, view)
}

async function serveSwitch(
  state: ControlState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJson(req)
  if (!body.ok) {
    sendError(res, body.status, body.error)
    return
  }
  const request = parseSwitchRequest(body.value)
  if (request === undefined) {
    sendError(res, 400, 'bad-request')
    return
  }
  const now = Date.now()
  if (state.closed || !authenticate(state, req, now, false)) {
    sendError(res, 403, 'forbidden')
    return
  }
  let reply: SwitchReply | undefined
  try {
    reply = normalizeReply(await state.host.switch(request))
  } catch {
    reply = undefined
  }
  if (reply === undefined) {
    const unavailable: SwitchReply = {
      outcome: 'unavailable' as SwitchReply['outcome'],
      recovery: 'not-requested',
    }
    sendJson(res, 503, unavailable)
    return
  }
  sendJson(res, switchStatus(reply.outcome), reply)
}

export async function servePreferences(
  state: ControlState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJson(req)
  if (!body.ok) {
    sendError(res, body.status, body.error)
    return
  }
  const patch = parsePreferencePatch(body.value)
  if (patch === undefined) {
    sendError(res, 400, 'bad-request')
    return
  }
  if (state.closed || !authenticate(state, req, Date.now(), false)) {
    sendError(res, 403, 'forbidden')
    return
  }
  const updatePreferences = state.host.updatePreferences
  if (typeof updatePreferences !== 'function') {
    sendError(res, 503, 'unavailable')
    return
  }
  let preferences: Preferences | undefined
  try {
    preferences = parsePreferences(
      await updatePreferences.call(state.host, patch),
    )
  } catch {
    preferences = undefined
  }
  if (preferences === undefined) {
    sendError(res, 503, 'unavailable')
    return
  }
  sendJson(res, 200, preferences)
}

export async function serveNext(
  state: ControlState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJson(req)
  if (!body.ok) {
    sendError(res, body.status, body.error)
    return
  }
  const request = parseNextRequest(body.value)
  if (request === undefined) {
    sendError(res, 400, 'bad-request')
    return
  }
  if (state.closed || !authenticate(state, req, Date.now(), false)) {
    sendError(res, 403, 'forbidden')
    return
  }
  const next = state.host.next
  let reply: NextReply | undefined
  if (typeof next === 'function') {
    try {
      reply = normalizeNextReply(await next.call(state.host, request))
    } catch {
      reply = undefined
    }
  }
  if (reply === undefined) {
    sendJson(res, 503, {
      outcome: 'unavailable',
      recovery: 'not-requested',
    } satisfies NextReply)
    return
  }
  sendJson(res, nextStatus(reply.outcome), reply)
}

async function route(
  state: ControlState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (state.closed) {
    sendError(res, 503, 'unavailable')
    return
  }
  const method = typeof req.method === 'string' ? req.method.toUpperCase() : ''
  const url = typeof req.url === 'string' ? req.url : ''
  const path =
    url === '/' ||
    url === '/bootstrap' ||
    url === '/view' ||
    url === '/switch' ||
    url === '/preferences' ||
    url === '/next'
      ? url
      : undefined
  if (!requestTrusted(state, req, method, path)) {
    sendError(res, 403, 'forbidden')
    return
  }
  if (path === undefined) {
    sendError(res, 404, 'not-found')
    return
  }
  if (method === 'OPTIONS') {
    sendError(res, 405, 'method-not-allowed', path === '/' ? 'GET' : 'POST')
    return
  }
  if (path === '/') {
    if (method !== 'GET') {
      sendError(res, 405, 'method-not-allowed', 'GET')
      return
    }
    await serveShell(res)
    return
  }
  if (method !== 'POST') {
    sendError(res, 405, 'method-not-allowed', 'POST')
    return
  }
  if (path === '/bootstrap') {
    await serveBootstrap(state, req, res)
    return
  }
  const now = Date.now()
  const renew = path === '/switch'
  if (!authenticate(state, req, now, renew)) {
    sendError(res, 403, 'forbidden')
    return
  }
  if (path === '/view') {
    await serveView(state, req, res)
    return
  }
  if (path === '/preferences') {
    await servePreferences(state, req, res)
    return
  }
  if (path === '/next') {
    await serveNext(state, req, res)
    return
  }
  await serveSwitch(state, req, res)
}

async function handleRequest(
  state: ControlState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const timer = setTimeout(() => {
    if (res.headersSent || res.writableEnded || res.destroyed) {
      try {
        res.destroy()
      } catch {
        // Already gone.
      }
      return
    }
    try {
      sendError(res, 503, 'unavailable')
    } catch {
      // Best effort.
    }
    try {
      req.destroy()
    } catch {
      // Best effort.
    }
  }, REQUEST_TIMEOUT_MS)
  timer.unref()
  const clear = (): void => {
    clearTimeout(timer)
  }
  res.once('close', clear)
  res.once('finish', clear)
  try {
    await route(state, req, res)
  } catch {
    sendError(res, 503, 'unavailable')
  }
}

function validDirectory(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.includes('\0') &&
    isAbsolute(value)
  )
}

function validHost(value: unknown): value is DashboardHost {
  return (
    isRecord(value) &&
    typeof value.view === 'function' &&
    typeof value.switch === 'function' &&
    (value.getPreferences === undefined ||
      typeof value.getPreferences === 'function') &&
    (value.updatePreferences === undefined ||
      typeof value.updatePreferences === 'function') &&
    (value.next === undefined || typeof value.next === 'function') &&
    (value.onClose === undefined || typeof value.onClose === 'function')
  )
}

function validSignal(value: unknown): value is AbortSignal {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as {
    aborted?: unknown
    addEventListener?: unknown
    removeEventListener?: unknown
  }
  return (
    typeof candidate.aborted === 'boolean' &&
    typeof candidate.addEventListener === 'function' &&
    typeof candidate.removeEventListener === 'function'
  )
}

function listenOnce(
  server: Server,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      server.removeListener('error', onError)
      server.removeListener('listening', onListening)
      signal.removeEventListener('abort', onAbort)
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onListening = (): void => {
      cleanup()
      resolve()
    }
    const onAbort = (): void => {
      cleanup()
      reject(new Error('Dashboard aborted'))
    }
    server.once('error', onError)
    server.once('listening', onListening)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      server.listen(0, LOOPBACK)
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

function notifyClosed(state: ControlState): void {
  const onClose = state.host.onClose
  if (typeof onClose !== 'function') return
  try {
    onClose.call(state.host)
  } catch {
    // Cleanup must not fail when the host callback throws.
  }
}

function closeControl(
  state: ControlState,
  server: Server,
  sockets: ReadonlySet<Socket>,
  signal: AbortSignal,
): Promise<void> {
  if (state.closing !== undefined) return state.closing
  state.closing = (async () => {
    state.closed = true
    if (state.abortHandler !== undefined) {
      signal.removeEventListener('abort', state.abortHandler)
      state.abortHandler = undefined
    }
    state.launch = undefined
    state.sessions = []
    await state.launchWrite.catch(() => {})
    state.launch = undefined
    state.sessions = []
    const owned = state.launcher
    state.launcher = undefined
    if (owned !== undefined) {
      try {
        await neutralizeLauncher(state.directory, owned)
      } catch {
        // Best-effort neutralization of the owner-only launcher.
      }
    }
    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        // Already gone.
      }
    }
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      try {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections()
        }
        server.close(() => done())
      } catch {
        done()
      }
    })
    notifyClosed(state)
  })()
  return state.closing
}

export async function startDashboard(
  host: DashboardHost,
  directory: string,
  signal: AbortSignal,
): Promise<DashboardHandle> {
  if (!dashboardEnabled()) throw new Error('Dashboard disabled')
  if (!privateStorageSupported()) {
    throw new Error('Dashboard private storage unsupported')
  }
  if (!validHost(host)) throw new Error('Invalid dashboard host')
  if (!validDirectory(directory)) {
    throw new Error('Invalid dashboard directory')
  }
  if (!validSignal(signal)) throw new Error('Invalid dashboard signal')
  if (signal.aborted) throw new Error('Dashboard aborted')

  await ensureDirectory(directory)

  const state: ControlState = {
    host,
    directory,
    port: 0,
    closed: false,
    closing: undefined,
    launch: undefined,
    launcher: undefined,
    launchWrite: Promise.resolve(),
    sessions: [],
    abortHandler: undefined,
  }

  const sockets = new Set<Socket>()
  const server = createServer(
    {
      requestTimeout: REQUEST_TIMEOUT_MS,
      headersTimeout: REQUEST_TIMEOUT_MS - 1000,
      keepAliveTimeout: 1000,
      maxHeaderSize: MAX_HEADER_BYTES,
    },
    (req, res) => {
      void handleRequest(state, req, res)
    },
  )
  server.maxHeadersCount = 32
  server.on('clientError', (_error, socket) => {
    try {
      if (socket.writable) {
        socket.end(
          'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n',
        )
      }
    } catch {
      // Socket already gone.
    }
    try {
      socket.destroy()
    } catch {
      // Socket already gone.
    }
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
    })
  })

  const shutdown = (): Promise<void> =>
    closeControl(state, server, sockets, signal)

  try {
    await listenOnce(server, signal)
    if (signal.aborted) throw new Error('Dashboard aborted')
    server.unref()
    const address = server.address()
    if (
      typeof address !== 'object' ||
      address === null ||
      typeof address.port !== 'number' ||
      address.address !== LOOPBACK
    ) {
      throw new Error('Invalid dashboard listener')
    }
    state.port = address.port
    state.abortHandler = (): void => {
      void shutdown()
    }
    signal.addEventListener('abort', state.abortHandler, { once: true })
    if (signal.aborted) throw new Error('Dashboard aborted')
    await publishLauncher(state)
    if (state.launch === undefined) {
      throw new Error('Dashboard launcher unavailable')
    }
    if (state.closed) throw new Error('Dashboard aborted')
  } catch (error) {
    await shutdown()
    if (error instanceof Error) throw error
    throw new Error('Dashboard start failed')
  }

  return { close: shutdown }
}
