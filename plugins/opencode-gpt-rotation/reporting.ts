/**
 * Rotation evidence reporting for OpenAI OAuth credentials.
 *
 * Evidence is reduced to an allowlisted, payload-free log line. Logging uses a
 * process-shared bounded queue, owner-only paths and descriptor validation.
 * macOS notifications are best-effort and never feed failures back to rotation.
 */
import { constants as fsConstants, type Stats } from 'node:fs'
import {
  mkdir,
  open,
  rename,
  type FileHandle,
} from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { win32PrivateStorageEnabled } from './flags.ts'
import { dataDirectory, privateStorageSupported } from './paths.ts'
import { assertWindowsPath } from './storage-safety.ts'
import { isStaleDetail } from './stale-reasons.ts'
import type { FailureCause, FailureSource } from './failure.ts'
import type { RotationResult } from './policy.ts'

export type RecoveryReason =
  | 'scheduled'
  | 'no-seed'
  | 'disabled'
  | 'activity'
  | 'superseded'
  | 'waiting-idle'
  | 'waiting-goal'
  | 'expired'
  | 'goal-ineligible'
  | 'inspection-invalid'
  | 'policy-rejected'
  | 'target-mismatch'
  | 'claim-denied'
  | 'api-unavailable'
  | 'schedule-error'
  | 'check-error'
  | 'prompt-attempt'
  | 'prompt-returned'
  | 'prompt-error'
  | 'goal-attempt'
  | 'goal-returned'
  | 'goal-error'

export type RecoveryEvidence = { reason: 'recovery'; code: RecoveryReason }

export type Evidence =
  | { reason: 'quota'; result: RotationResult }
  | RecoveryEvidence
  | {
      reason: 'observed-error'
      source: FailureSource
      cause: FailureCause
      profile?: number
    }
  | {
      reason: 'rotation-exhausted'
      profiles: number
      category: 'quota' | 'account' | 'mixed'
    }
  | {
      reason: 'stale-detail'
      detail: string
    }
  | {
      reason:
        | 'retired'
        | 'quarantine'
        | 'ambiguous'
        | 'unmatched'
        | 'unmatched-pending'
        | 'unmatched-no-request'
        | 'unmatched-mismatch'
        | 'unmatched-epoch'
        | 'unmatched-missing'
        | 'fallback'
    }

export type Reporter = (event: Evidence) => Promise<void>

export type ReportingIO = Readonly<{
  directory: string
  platform: string
  now: () => number
  execute: (file: string, args: readonly string[]) => Promise<void>
}>

type Activation = Readonly<{
  from: number
  to: number
  verified: number
}>

type EvidenceSnapshot = Readonly<{
  line: string
  activation?: Activation
}>

const OUTCOMES: ReadonlySet<string> = new Set([
  'ignored',
  'busy',
  'cooldown',
  'stale',
  'unavailable',
  'activated',
  'failed',
])

const SUPPRESSED_REASONS: ReadonlySet<string> = new Set([
  'retired',
  'quarantine',
  'ambiguous',
  'unmatched',
  'unmatched-pending',
  'unmatched-no-request',
  'unmatched-mismatch',
  'unmatched-epoch',
  'unmatched-missing',
  'fallback',
])

const RECOVERY_REASONS: ReadonlySet<string> = new Set([
  'scheduled',
  'no-seed',
  'disabled',
  'activity',
  'superseded',
  'waiting-idle',
  'waiting-goal',
  'expired',
  'goal-ineligible',
  'inspection-invalid',
  'policy-rejected',
  'target-mismatch',
  'claim-denied',
  'api-unavailable',
  'schedule-error',
  'check-error',
  'prompt-attempt',
  'prompt-returned',
  'prompt-error',
  'goal-attempt',
  'goal-returned',
  'goal-error',
])

// Record keys keep the allowlist exhaustive at compile time.
const SOURCE_NAMES: Readonly<Record<FailureSource, true>> = {
  step: true,
  execution: true,
  tool: true,
  compaction: true,
  retry: true,
}

const CAUSE_NAMES: Readonly<Record<FailureCause, true>> = {
  quota: true,
  'workspace-quota': true,
  'account-needs-auth': true,
  'account-invalid-user': true,
  'account-invalid-context': true,
  'region-restricted': true,
  forbidden: true,
  transport: true,
  timeout: true,
  'rate-limit': true,
  'provider-error': true,
  'auth-unconfirmed': true,
  'invalid-error': true,
  unknown: true,
}

const CATEGORY_NAMES: Readonly<
  Record<'quota' | 'account' | 'mixed', true>
> = {
  quota: true,
  account: true,
  mixed: true,
}

const FAILURE_SOURCES: ReadonlySet<string> = new Set(Object.keys(SOURCE_NAMES))
const FAILURE_CAUSES: ReadonlySet<string> = new Set(Object.keys(CAUSE_NAMES))
const EXHAUSTION_CATEGORIES: ReadonlySet<string> = new Set(
  Object.keys(CATEGORY_NAMES),
)

const MAX_LOG_BYTES = 256 * 1024
const MAX_PROFILE_ORDINAL = 1_000_000
const LOG_FILE = 'rotation.log'
const BACKUP_FILE = 'rotation.log.1'
const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600
const PERMISSION_MASK = 0o7777
const MAX_QUEUE = 64
const QUEUE_KEY = Symbol.for('openai-oauth-rotation.reporting.v1')
const OSASCRIPT = '/usr/bin/osascript'
const NOTIFICATION_SCRIPT: readonly string[] = [
  '-e',
  'on run argv',
  '-e',
  'display notification (item 1 of argv) with title "OpenCode"',
  '-e',
  'end run',
]
const NOTIFICATION_TIMEOUT_MS = 3_000
const NOTIFICATION_MAX_OUTPUT = 1_024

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

const EXISTING_LOG_FLAGS = withOptionalFlags(
  fsConstants.O_WRONLY | fsConstants.O_APPEND,
  [fsConstants.O_NOFOLLOW, fsConstants.O_NONBLOCK],
)

const NEW_LOG_FLAGS = withOptionalFlags(
  fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_APPEND,
  [fsConstants.O_NOFOLLOW, fsConstants.O_NONBLOCK],
)

const DIRECTORY_FLAGS = withOptionalFlags(fsConstants.O_RDONLY, [
  fsConstants.O_DIRECTORY,
  fsConstants.O_NOFOLLOW,
])

const BACKUP_FLAGS = withOptionalFlags(fsConstants.O_RDONLY, [
  fsConstants.O_NOFOLLOW,
  fsConstants.O_NONBLOCK,
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isErrno(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code
}

function isPositiveOrdinal(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0
  )
}

function isoTimestamp(at: number): string {
  if (typeof at !== 'number' || !Number.isFinite(at)) {
    throw new TypeError('Invalid evidence timestamp')
  }
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) {
    throw new TypeError('Invalid evidence timestamp')
  }
  return date.toISOString()
}

function snapshotEvidence(event: unknown, at: number): EvidenceSnapshot {
  const stamp = isoTimestamp(at)
  if (!isRecord(event)) {
    throw new TypeError('Invalid evidence')
  }

  const reason = event.reason
  if (reason === 'quota') {
    const result = (event as { result?: unknown }).result
    if (!isRecord(result)) {
      throw new TypeError('Invalid quota evidence')
    }

    const outcome = result.outcome
    if (typeof outcome !== 'string' || !OUTCOMES.has(outcome)) {
      throw new TypeError('Invalid quota outcome')
    }

    if (outcome === 'activated') {
      const from = result.from
      const to = result.to
      const verified = result.verified
      if (
        isPositiveOrdinal(from) &&
        isPositiveOrdinal(to) &&
        isPositiveOrdinal(verified) &&
        from !== to &&
        to === verified
      ) {
        return {
          line: `${stamp} quota activated from=#${from} to=#${to} verified=#${verified}`,
          activation: { from, to, verified },
        }
      }
      throw new TypeError('Invalid quota activation')
    }

    return { line: `${stamp} quota suppressed reason=${outcome}` }
  }

  if (reason === 'recovery') {
    const code = (event as { code?: unknown }).code
    if (typeof code !== 'string' || !RECOVERY_REASONS.has(code)) {
      throw new TypeError('Invalid recovery code')
    }

    return { line: `${stamp} recovery reason=${code}` }
  }

  if (reason === 'observed-error') {
    const source = (event as { source?: unknown }).source
    const cause = (event as { cause?: unknown }).cause
    if (typeof source !== 'string' || !FAILURE_SOURCES.has(source)) {
      throw new TypeError('Invalid error source')
    }
    if (typeof cause !== 'string' || !FAILURE_CAUSES.has(cause)) {
      throw new TypeError('Invalid error cause')
    }

    const profile = (event as { profile?: unknown }).profile
    if (profile === undefined) {
      return { line: `${stamp} error observed source=${source} cause=${cause}` }
    }
    if (
      !isPositiveOrdinal(profile) ||
      profile > MAX_PROFILE_ORDINAL
    ) {
      throw new TypeError('Invalid error profile')
    }
    return {
      line: `${stamp} error observed source=${source} cause=${cause} profile=#${profile}`,
    }
  }

  if (reason === 'rotation-exhausted') {
    const profiles = (event as { profiles?: unknown }).profiles
    const category = (event as { category?: unknown }).category
    if (!isPositiveOrdinal(profiles) || profiles > MAX_PROFILE_ORDINAL) {
      throw new TypeError('Invalid exhaustion profiles')
    }
    if (typeof category !== 'string' || !EXHAUSTION_CATEGORIES.has(category)) {
      throw new TypeError('Invalid exhaustion category')
    }
    return {
      line: `${stamp} rotation exhausted profiles=${profiles} category=${category}`,
    }
  }

  // TEMPORARY diagnostics for stale grants; remove after root cause is known.
  if (reason === 'stale-detail') {
    const detail = (event as { detail?: unknown }).detail
    if (!isStaleDetail(detail)) {
      throw new TypeError('Invalid stale detail')
    }
    return { line: `${stamp} quota stale detail=${detail}` }
  }

  if (typeof reason === 'string' && SUPPRESSED_REASONS.has(reason)) {
    return { line: `${stamp} quota suppressed reason=${reason}` }
  }

  throw new TypeError('Invalid evidence reason')
}

export function formatEvidence(event: Evidence, at: number): string {
  return snapshotEvidence(event, at).line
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
      throw new Error('Unsafe log directory')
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
    throw new Error('Unsafe log directory')
  }
}

function assertSafeFile(stats: Stats): void {
  if (win32PrivateStorage()) {
    // A second hard link would let the append escape into an unrelated file.
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new Error('Unsafe log file')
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
    throw new Error('Unsafe log file')
  }
}

async function createLogDirectory(directory: string): Promise<boolean> {
  try {
    await mkdir(directory, { mode: DIRECTORY_MODE })
    return true
  } catch (error) {
    if (isErrno(error, 'EEXIST')) return false
    if (!isErrno(error, 'ENOENT')) throw error
  }

  await mkdir(dirname(directory), { recursive: true, mode: DIRECTORY_MODE })
  try {
    await mkdir(directory, { mode: DIRECTORY_MODE })
    return true
  } catch (error) {
    if (isErrno(error, 'EEXIST')) return false
    throw error
  }
}

async function openLogDirectory(directory: string): Promise<FileHandle> {
  const created = await createLogDirectory(directory)
  let handle: FileHandle | undefined
  try {
    handle = await open(directory, DIRECTORY_FLAGS)
    // Win32 cannot fchmod a directory descriptor (EPERM); modes are a POSIX
    // concept there, so only the flag-gated win32 path skips it.
    if (created && !win32PrivateStorage()) await handle.chmod(DIRECTORY_MODE)
    const stats = await handle.stat()
    assertSafeDirectory(stats)
    // Win32 has no `O_NOFOLLOW`, so the descriptor may have resolved through a
    // junction instead of the real data directory.
    await assertWindowsPath(directory, 'directory', stats)
    return handle
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close()
      } catch {
        // Best-effort cleanup.
      }
    }
    throw error
  }
}

async function openExistingLog(file: string): Promise<FileHandle | undefined> {
  try {
    return await open(file, EXISTING_LOG_FLAGS)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined
    throw error
  }
}

async function createLogFile(file: string): Promise<FileHandle> {
  return open(file, NEW_LOG_FLAGS, FILE_MODE)
}

async function validateBackup(file: string): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(file, BACKUP_FLAGS)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return
    throw error
  }

  try {
    const stats = await handle.stat()
    assertSafeFile(stats)
    await assertWindowsPath(file, 'file', stats)
  } finally {
    try {
      await handle.close()
    } catch {
      // Best-effort cleanup.
    }
  }
}

async function closeLogHandle(handle: FileHandle | undefined): Promise<void> {
  if (handle === undefined) return
  try {
    await handle.close()
  } catch {
    // Best-effort cleanup.
  }
}

async function rotateLog(logPath: string, backupPath: string): Promise<void> {
  // Neither side may be a link: on win32 `rename` replaces the link while an
  // earlier descriptor still points at the real file.
  await assertWindowsPath(logPath, 'file')
  await validateBackup(backupPath)
  await rename(logPath, backupPath)
}

async function appendLogLine(directory: string, line: string): Promise<void> {
  if (!privateStorageSupported(process.platform)) return
  const payload = Buffer.from(`${line}\n`, 'utf8')
  if (payload.length > MAX_LOG_BYTES) {
    throw new Error('Log line too large')
  }

  const directoryHandle = await openLogDirectory(directory)
  const logPath = join(directory, LOG_FILE)
  const backupPath = join(directory, BACKUP_FILE)
  let fileHandle: FileHandle | undefined

  try {
    fileHandle = await openExistingLog(logPath)
    let created = false
    if (fileHandle === undefined) {
      fileHandle = await createLogFile(logPath)
      created = true
    }
    if (created) await fileHandle.chmod(FILE_MODE)

    let stats = await fileHandle.stat()
    assertSafeFile(stats)
    await assertWindowsPath(logPath, 'file', stats)

    if (stats.size + payload.length > MAX_LOG_BYTES) {
      try {
        await fileHandle.close()
      } finally {
        fileHandle = undefined
      }
      await rotateLog(logPath, backupPath)
      fileHandle = await createLogFile(logPath)
      await fileHandle.chmod(FILE_MODE)
      stats = await fileHandle.stat()
      assertSafeFile(stats)
      await assertWindowsPath(logPath, 'file', stats)
      if (stats.size + payload.length > MAX_LOG_BYTES) {
        throw new Error('Log rotation failed')
      }
    }

    await fileHandle.writeFile(payload)
  } finally {
    await closeLogHandle(fileHandle)
    await closeLogHandle(directoryHandle)
  }
}

type QueueJob = () => Promise<void>

type QueueState = {
  jobs: QueueJob[]
  running: boolean
  count: number
}

function isQueueState(value: unknown): value is QueueState {
  return (
    isRecord(value) &&
    Array.isArray(value.jobs) &&
    typeof value.running === 'boolean' &&
    typeof value.count === 'number' &&
    Number.isSafeInteger(value.count) &&
    value.count >= 0
  )
}

function sharedQueue(): QueueState {
  const existing = Reflect.get(globalThis, QUEUE_KEY)
  if (isQueueState(existing)) return existing

  const state: QueueState = { jobs: [], running: false, count: 0 }
  Reflect.set(globalThis, QUEUE_KEY, state)
  return state
}

function pumpQueue(state: QueueState): void {
  if (state.running) return
  state.running = true
  void (async () => {
    try {
      while (state.jobs.length > 0) {
        const job = state.jobs.shift()
        if (job === undefined) continue
        try {
          await job()
        } catch {
          // Jobs isolate their own failures.
        }
      }
    } finally {
      state.running = false
      if (state.jobs.length > 0) pumpQueue(state)
    }
  })()
}

function enqueue(job: QueueJob): Promise<void> {
  return new Promise<void>((resolvePromise) => {
    let state: QueueState
    try {
      state = sharedQueue()
    } catch {
      resolvePromise()
      return
    }

    if (state.count >= MAX_QUEUE) {
      resolvePromise()
      return
    }

    state.count += 1
    state.jobs.push(async () => {
      try {
        await job()
      } catch {
        // Reporting failures never escape to rotation.
      } finally {
        state.count -= 1
        resolvePromise()
      }
    })
    pumpQueue(state)
  })
}

function notificationMessage(activation: Activation): string {
  return `Квота OpenAI исчерпана: профиль #${activation.from} переключён на профиль #${activation.to}, подтверждён #${activation.verified}.`
}

function executeOsascript(file: string, args: readonly string[]): Promise<void> {
  if (file !== OSASCRIPT) {
    return Promise.reject(new Error('Unsupported executable'))
  }

  return new Promise<void>((resolvePromise, rejectPromise) => {
    try {
      execFile(
        OSASCRIPT,
        [...args],
        {
          shell: false,
          timeout: NOTIFICATION_TIMEOUT_MS,
          killSignal: 'SIGKILL',
          maxBuffer: NOTIFICATION_MAX_OUTPUT,
          encoding: 'utf8',
          env: { PATH: '/usr/bin:/bin' },
        },
        (error) => {
          if (error !== null) rejectPromise(error)
          else resolvePromise()
        },
      )
    } catch (error) {
      rejectPromise(error)
    }
  })
}

export function createReporter(io: ReportingIO): Reporter {
  let directory = ''
  try {
    if (
      typeof io.directory === 'string' &&
      io.directory.length > 0 &&
      !io.directory.includes('\0')
    ) {
      directory = resolve(io.directory)
    }
  } catch {
    directory = ''
  }

  return (event: Evidence): Promise<void> => {
    let snapshot: EvidenceSnapshot
    try {
      snapshot = snapshotEvidence(event, io.now())
    } catch {
      return Promise.resolve()
    }

    return enqueue(async () => {
      if (directory.length > 0 && privateStorageSupported(io.platform)) {
        try {
          await appendLogLine(directory, snapshot.line)
        } catch {
          // Logging failure is isolated from notification and rotation.
        }
      }

      const activation = snapshot.activation
      if (io.platform === 'darwin' && activation !== undefined) {
        try {
          await io.execute(OSASCRIPT, [
            ...NOTIFICATION_SCRIPT,
            notificationMessage(activation),
          ])
        } catch {
          // Notification failure is isolated from logging and rotation.
        }
      }
    })
  }
}

export function localReporter(): Reporter {
  let directory = ''
  try {
    if (privateStorageSupported(process.platform)) {
      directory = dataDirectory(process.platform)
    }
  } catch {
    directory = ''
  }

  return createReporter({
    directory,
    platform: process.platform,
    now: () => Date.now(),
    execute: executeOsascript,
  })
}
