/**
 * Private local accounting for OpenAI OAuth profile usage.
 *
 * Only random-salted credential digests and sequential profile numbers leave
 * memory. State is validated strictly, written atomically in an owner-only
 * directory, and every observer failure is contained.
 */
import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import {
  mkdir,
  open,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { renderDashboard } from './dashboard.ts'
import {
  appendDashboardHistory,
  HISTORY_VERSION,
  parseDashboardHistory,
  type DashboardHistory,
  type ErrorEntry,
  type ExhaustionEntry,
  type HistoryEntry,
} from './dashboard-history.ts'
import { win32PrivateStorageEnabled } from './flags.ts'
import { dataDirectory, privateStorageSupported } from './paths.ts'
import { assertWindowsPath } from './storage-safety.ts'
import {
  applyPreferencePatch,
  DEFAULT_PREFERENCES,
  parsePreferencePatch,
  parsePreferences,
  type PreferencePatch,
  type Preferences,
} from './preferences.ts'

export type UsageTokens = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export type ProfileUsage = {
  number: number
  requests: number
  errors: number
  withTokens: number
  tokens: UsageTokens
  lastUsedAt: number | null
}

export type UsageSwitch = {
  at: number
  from: number | null
  to: number | null
  kind: 'manual' | 'auto' | 'unknown'
}

export type DashboardData = {
  startedAt: number
  updatedAt: number
  active: number | null
  profiles: ProfileUsage[]
  switches: UsageSwitch[]
  unattributed: number
}

export type UsageObserver = {
  inventory(ids: readonly string[], active: string | null): void
  terminal(
    sessionID: string,
    assistantMessageID: string,
    credentialID: string | undefined,
    failed: boolean,
    tokens: unknown,
  ): void
  switched(credentialID: string | null): void
  beginAuto(from: string, to: string): number
  finishAuto(attempt: number, verified: boolean): void
  flush(): Promise<void>
  profileNumbers?(
    ids: readonly string[],
  ): readonly (number | undefined)[] | undefined
  snapshot?(): DashboardData | undefined
  recordError?(entry: ErrorEntry): number | undefined
  updateError?(handle: number, entry: ErrorEntry): void
  exhausted?(entry: ExhaustionEntry): void
  history?(): readonly HistoryEntry[]
  setLiveAvailable?(available: boolean): void
  getPreferences?(): Promise<Preferences | undefined>
  updatePreferences?(patch: PreferencePatch): Promise<Preferences | undefined>
}

type State = DashboardData & {
  version: 1
  salt: string
  identities: Record<string, number>
  nextNumber: number
}

type Attempt = {
  id: number
  expiresAt: number
  from: number | undefined
  to: number | undefined
  createdSeq: number
  provisional: UsageSwitch | undefined
}

const VERSION = 1
const MAX_IDENTITIES = 512
const MAX_SWITCHES = 100
const MAX_DEDUP = 4096
const DEDUP_WINDOW_MS = 30 * 60 * 1000
const MAX_ATTEMPTS = 32
const ATTEMPT_TTL_MS = 60 * 1000
const MAX_STATE_BYTES = 1024 * 1024
const MAX_HISTORY_BYTES = 128 * 1024
const MAX_ERROR_HANDLES = 256
const WRITE_DELAY_MS = 250
const MAX_RAW_ID_LENGTH = 4096
const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600
const PERMISSION_MASK = 0o7777
const JSON_FILE = 'usage.json'
const HTML_FILE = 'usage.html'
const HISTORY_FILE = 'error-history.json'
const PREFERENCES_FILE = 'preferences.json'
const RU_HTML_FILE = 'usage.ru.html'
const MAX_PREFERENCES_BYTES = 128
const LOCAL_KEY = 'openai-oauth-rotation.usage.v1'
const SWITCH_KINDS: ReadonlySet<string> = new Set([
  'manual',
  'auto',
  'unknown',
])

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

const TOP_KEYS = [
  'version',
  'startedAt',
  'updatedAt',
  'active',
  'profiles',
  'switches',
  'unattributed',
  'salt',
  'identities',
  'nextNumber',
] as const
const PROFILE_KEYS = [
  'number',
  'requests',
  'errors',
  'withTokens',
  'tokens',
  'lastUsedAt',
] as const
const TOKEN_KEYS = [
  'input',
  'output',
  'reasoning',
  'cacheRead',
  'cacheWrite',
] as const
const SWITCH_KEYS = ['at', 'from', 'to', 'kind'] as const

class UnsafeStateError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isErrno(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code
}

function isSafeNonNegInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0
  )
}

function isPositiveSafeInt(value: unknown): value is number {
  return isSafeNonNegInt(value) && value > 0
}

function isTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0
  )
}

function isRawId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_RAW_ID_LENGTH &&
    !value.includes('\0')
  )
}

function isSalt(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    return false
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x21 || code > 0x7e) return false
  }
  return true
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

function readNow(clock: () => number): number | undefined {
  try {
    const value = clock()
    return isTimestamp(value) ? value : undefined
  } catch {
    return undefined
  }
}

function addCount(left: number, right: number): number {
  if (left >= Number.MAX_SAFE_INTEGER - right) {
    return Number.MAX_SAFE_INTEGER
  }
  return left + right
}

function emptyTokens(): UsageTokens {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

function emptyProfile(number: number): ProfileUsage {
  return {
    number,
    requests: 0,
    errors: 0,
    withTokens: 0,
    tokens: emptyTokens(),
    lastUsedAt: null,
  }
}

function normalizeTokens(value: unknown): UsageTokens | undefined {
  if (!isRecord(value)) return undefined
  const result = emptyTokens()
  let any = false
  for (const key of ['input', 'output', 'reasoning'] as const) {
    const field = value[key]
    if (isSafeNonNegInt(field)) {
      result[key] = field
      any = true
    }
  }
  const cache = value.cache
  if (isRecord(cache)) {
    if (isSafeNonNegInt(cache.read)) {
      result.cacheRead = cache.read
      any = true
    }
    if (isSafeNonNegInt(cache.write)) {
      result.cacheWrite = cache.write
      any = true
    }
  }
  return any ? result : undefined
}

function validateTokens(value: unknown): UsageTokens | undefined {
  if (!isRecord(value) || !hasExactKeys(value, TOKEN_KEYS)) return undefined
  for (const key of TOKEN_KEYS) {
    if (!isSafeNonNegInt(value[key])) return undefined
  }
  return {
    input: value.input as number,
    output: value.output as number,
    reasoning: value.reasoning as number,
    cacheRead: value.cacheRead as number,
    cacheWrite: value.cacheWrite as number,
  }
}

function validateState(value: unknown): State | undefined {
  if (!isRecord(value) || !hasExactKeys(value, TOP_KEYS)) return undefined
  if (value.version !== VERSION) return undefined
  const startedAt = value.startedAt
  const updatedAt = value.updatedAt
  if (!isTimestamp(startedAt) || !isTimestamp(updatedAt)) return undefined
  if (!isSalt(value.salt)) return undefined
  const nextNumber = value.nextNumber
  if (
    !isPositiveSafeInt(nextNumber) ||
    nextNumber > MAX_IDENTITIES + 1
  ) {
    return undefined
  }

  const rawIdentities = value.identities
  if (!isRecord(rawIdentities)) return undefined
  const identityKeys = Object.keys(rawIdentities)
  if (identityKeys.length !== nextNumber - 1) return undefined
  const identityNumbers = new Set<number>()
  const identities: Record<string, number> = {}
  for (const key of identityKeys) {
    if (!/^[0-9a-f]{64}$/.test(key)) return undefined
    const number = rawIdentities[key]
    if (
      !isPositiveSafeInt(number) ||
      number >= nextNumber ||
      identityNumbers.has(number)
    ) {
      return undefined
    }
    identityNumbers.add(number)
    identities[key] = number
  }

  const rawProfiles = value.profiles
  if (!Array.isArray(rawProfiles) || rawProfiles.length !== identityKeys.length) {
    return undefined
  }
  const profileNumbers = new Set<number>()
  const profiles: ProfileUsage[] = []
  for (const rawProfile of rawProfiles) {
    if (!isRecord(rawProfile) || !hasExactKeys(rawProfile, PROFILE_KEYS)) {
      return undefined
    }
    const number = rawProfile.number
    const requests = rawProfile.requests
    const errors = rawProfile.errors
    const withTokens = rawProfile.withTokens
    const lastUsedAt = rawProfile.lastUsedAt
    if (
      !isPositiveSafeInt(number) ||
      number >= nextNumber ||
      profileNumbers.has(number) ||
      !isSafeNonNegInt(requests) ||
      !isSafeNonNegInt(errors) ||
      !isSafeNonNegInt(withTokens) ||
      errors > requests ||
      withTokens > requests ||
      (lastUsedAt !== null && !isTimestamp(lastUsedAt))
    ) {
      return undefined
    }
    const tokens = validateTokens(rawProfile.tokens)
    if (tokens === undefined) return undefined
    profileNumbers.add(number)
    profiles.push({
      number,
      requests,
      errors,
      withTokens,
      tokens,
      lastUsedAt,
    })
  }
  for (const number of identityNumbers) {
    if (!profileNumbers.has(number)) return undefined
  }
  profiles.sort((left, right) => left.number - right.number)

  const active = value.active
  if (
    active !== null &&
    (!isPositiveSafeInt(active) || !profileNumbers.has(active))
  ) {
    return undefined
  }

  const rawSwitches = value.switches
  if (!Array.isArray(rawSwitches) || rawSwitches.length > MAX_SWITCHES) {
    return undefined
  }
  const switches: UsageSwitch[] = []
  for (const rawSwitch of rawSwitches) {
    if (!isRecord(rawSwitch) || !hasExactKeys(rawSwitch, SWITCH_KEYS)) {
      return undefined
    }
    const at = rawSwitch.at
    const from = rawSwitch.from
    const to = rawSwitch.to
    const kind = rawSwitch.kind
    if (
      !isTimestamp(at) ||
      typeof kind !== 'string' ||
      !SWITCH_KINDS.has(kind) ||
      (from !== null &&
        (!isPositiveSafeInt(from) || !profileNumbers.has(from))) ||
      (to !== null && (!isPositiveSafeInt(to) || !profileNumbers.has(to))) ||
      from === to
    ) {
      return undefined
    }
    switches.push({ at, from, to, kind: kind as UsageSwitch['kind'] })
  }

  const unattributed = value.unattributed
  if (!isSafeNonNegInt(unattributed)) return undefined

  return {
    version: VERSION,
    startedAt,
    updatedAt,
    active,
    profiles,
    switches,
    unattributed,
    salt: value.salt,
    identities,
    nextNumber,
  }
}

function project(state: State): DashboardData {
  return {
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    active: state.active,
    profiles: state.profiles.map((profile) => ({
      number: profile.number,
      requests: profile.requests,
      errors: profile.errors,
      withTokens: profile.withTokens,
      tokens: { ...profile.tokens },
      lastUsedAt: profile.lastUsedAt,
    })),
    switches: state.switches.map((entry) => ({
      at: entry.at,
      from: entry.from,
      to: entry.to,
      kind: entry.kind,
    })),
    unattributed: state.unattributed,
  }
}

function persistable(state: State): State {
  return {
    version: VERSION,
    ...project(state),
    salt: state.salt,
    identities: { ...state.identities },
    nextNumber: state.nextNumber,
  }
}

function newState(at: number): State {
  return {
    version: VERSION,
    startedAt: at,
    updatedAt: at,
    active: null,
    profiles: [],
    switches: [],
    unattributed: 0,
    salt: randomBytes(32).toString('hex'),
    identities: {},
    nextNumber: 1,
  }
}

function digestCredential(salt: string, raw: string): string {
  return createHash('sha256')
    .update(salt, 'utf8')
    .update('\0')
    .update(raw, 'utf8')
    .digest('hex')
}

function identityFor(state: State, raw: string): number | undefined {
  const digest = digestCredential(state.salt, raw)
  if (Object.prototype.hasOwnProperty.call(state.identities, digest)) {
    return state.identities[digest]
  }
  if (
    Object.keys(state.identities).length >= MAX_IDENTITIES ||
    state.nextNumber > MAX_IDENTITIES
  ) {
    return undefined
  }
  const number = state.nextNumber
  state.identities[digest] = number
  state.nextNumber = number + 1
  state.profiles.push(emptyProfile(number))
  return number
}

function profileFor(state: State, number: number): ProfileUsage | undefined {
  return state.profiles.find((profile) => profile.number === number)
}

function touch(state: State, at: number): void {
  if (at > state.updatedAt) state.updatedAt = at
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
      throw new UnsafeStateError('Unsafe usage directory')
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
    throw new UnsafeStateError('Unsafe usage directory')
  }
}

function assertSafeFile(stats: Stats): void {
  if (win32PrivateStorage()) {
    // A second hard link would let the write escape into an unrelated file.
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new UnsafeStateError('Unsafe usage file')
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
    throw new UnsafeStateError('Unsafe usage file')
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
        throw new UnsafeStateError('Unsafe usage directory')
      }
      try {
        await mkdir(dirname(directory), {
          recursive: true,
          mode: DIRECTORY_MODE,
        })
      } catch {
        throw new UnsafeStateError('Unsafe usage directory')
      }
      try {
        await mkdir(directory, { mode: DIRECTORY_MODE })
        created = true
      } catch (retryError) {
        if (!isErrno(retryError, 'EEXIST')) {
          throw new UnsafeStateError('Unsafe usage directory')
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
    // Win32 has no `O_NOFOLLOW`, so the descriptor may have resolved through a
    // junction instead of the real data directory.
    await assertWindowsPath(directory, 'directory', stats)
  } catch (error) {
    if (error instanceof UnsafeStateError) throw error
    throw new UnsafeStateError('Unsafe usage directory')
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
    if (error instanceof UnsafeStateError) throw error
    throw new UnsafeStateError('Unsafe usage directory')
  } finally {
    await closeQuietly(handle)
  }
}

async function validateExistingFile(
  file: string,
  maxBytes?: number,
): Promise<boolean> {
  let handle: FileHandle | undefined
  try {
    try {
      handle = await open(file, READ_FLAGS)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return false
      throw new UnsafeStateError('Unsafe usage file')
    }
    const stats = await handle.stat()
    assertSafeFile(stats)
    await assertWindowsPath(file, 'file', stats)
    if (maxBytes !== undefined && stats.size > maxBytes) {
      throw new UnsafeStateError('Usage state too large')
    }
    return true
  } catch (error) {
    if (error instanceof UnsafeStateError) throw error
    throw new UnsafeStateError('Unsafe usage file')
  } finally {
    await closeQuietly(handle)
  }
}

async function loadStateFile(file: string): Promise<State | undefined> {
  let handle: FileHandle | undefined
  try {
    try {
      handle = await open(file, READ_FLAGS)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined
      throw new UnsafeStateError('Unsafe usage state')
    }
    const stats = await handle.stat()
    assertSafeFile(stats)
    await assertWindowsPath(file, 'file', stats)
    if (stats.size > MAX_STATE_BYTES) {
      throw new UnsafeStateError('Usage state too large')
    }
    const data = await handle.readFile()
    if (data.length > MAX_STATE_BYTES) {
      throw new UnsafeStateError('Usage state too large')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(data.toString('utf8'))
    } catch {
      throw new UnsafeStateError('Invalid usage state')
    }
    const state = validateState(parsed)
    if (state === undefined) throw new UnsafeStateError('Invalid usage state')
    return state
  } catch (error) {
    if (error instanceof UnsafeStateError) throw error
    throw new UnsafeStateError('Invalid usage state')
  } finally {
    await closeQuietly(handle)
  }
}

async function loadHistoryFile(
  file: string,
): Promise<DashboardHistory | undefined> {
  let handle: FileHandle | undefined
  try {
    try {
      handle = await open(file, READ_FLAGS)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined
      throw new UnsafeStateError('Unsafe history state')
    }
    const stats = await handle.stat()
    assertSafeFile(stats)
    await assertWindowsPath(file, 'file', stats)
    if (stats.size > MAX_HISTORY_BYTES) {
      throw new UnsafeStateError('History state too large')
    }
    const data = await handle.readFile()
    if (data.length > MAX_HISTORY_BYTES) {
      throw new UnsafeStateError('History state too large')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(data.toString('utf8'))
    } catch {
      throw new UnsafeStateError('Invalid history state')
    }
    const history = parseDashboardHistory(parsed)
    if (history === undefined) throw new UnsafeStateError('Invalid history state')
    return history
  } catch (error) {
    if (error instanceof UnsafeStateError) throw error
    throw new UnsafeStateError('Invalid history state')
  } finally {
    await closeQuietly(handle)
  }
}

async function writeAtomic(
  directory: string,
  targetName: string,
  payload: Buffer,
  maxExistingBytes?: number,
): Promise<void> {
  const target = join(directory, targetName)
  await assertDirectorySafe(directory)
  await validateExistingFile(target, maxExistingBytes)

  const temp = join(
    directory,
    `.${targetName}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  )
  let handle: FileHandle | undefined
  let tempExists = false
  try {
    handle = await open(temp, TEMP_FLAGS, FILE_MODE)
    tempExists = true
    await handle.chmod(FILE_MODE)
    // The temporary file is created exclusively, so it cannot be a link; the
    // identity check still ties the descriptor to the name before writing.
    const tempStats = await handle.stat()
    assertSafeFile(tempStats)
    await assertWindowsPath(temp, 'file', tempStats)
    await handle.writeFile(payload)
    await handle.sync()
    await handle.close()
    handle = undefined

    await assertDirectorySafe(directory)
    await validateExistingFile(target, maxExistingBytes)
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
}

async function loadPreferencesFile(
  file: string,
): Promise<Preferences | undefined> {
  let handle: FileHandle | undefined
  try {
    try {
      handle = await open(file, READ_FLAGS)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) {
        return DEFAULT_PREFERENCES
      }
      throw new UnsafeStateError('Unsafe preferences file')
    }
    const stats = await handle.stat()
    assertSafeFile(stats)
    await assertWindowsPath(file, 'file', stats)
    if (stats.size > MAX_PREFERENCES_BYTES) {
      throw new UnsafeStateError('Preferences state too large')
    }
    const data = await handle.readFile()
    if (data.length > MAX_PREFERENCES_BYTES) {
      throw new UnsafeStateError('Preferences state too large')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(data.toString('utf8'))
    } catch {
      throw new UnsafeStateError('Invalid preferences state')
    }
    const preferences = parsePreferences(parsed)
    if (preferences === undefined) {
      throw new UnsafeStateError('Invalid preferences state')
    }
    return preferences
  } catch {
    return undefined
  } finally {
    await closeQuietly(handle)
  }
}

const preferenceQueues = new Map<string, Promise<void>>()

async function serializePreferences<T>(
  directory: string,
  operation: () => Promise<T>,
): Promise<T> {
  let key: string
  try {
    key = resolve(directory)
  } catch {
    key = directory
  }
  const previous = preferenceQueues.get(key) ?? Promise.resolve()
  let release: () => void = () => {}
  const gate = new Promise<void>((settle) => {
    release = settle
  })
  const tail = previous.then(
    () => gate,
    () => gate,
  )
  preferenceQueues.set(key, tail)
  try {
    await previous.catch(() => undefined)
    return await operation()
  } finally {
    release()
    if (preferenceQueues.get(key) === tail) preferenceQueues.delete(key)
  }
}

function disabledObserver(): UsageObserver {
  return {
    inventory: () => {},
    terminal: () => {},
    switched: () => {},
    beginAuto: () => 0,
    finishAuto: () => {},
    flush: () => Promise.resolve(),
    profileNumbers: () => undefined,
    snapshot: () => undefined,
    recordError: () => undefined,
    updateError: () => {},
    exhausted: () => {},
    history: () => [],
    setLiveAvailable: () => {},
    getPreferences: () => Promise.resolve(undefined),
    updatePreferences: () => Promise.resolve(undefined),
  }
}

function isObserver(value: unknown): value is UsageObserver {
  return (
    isRecord(value) &&
    typeof value.inventory === 'function' &&
    typeof value.terminal === 'function' &&
    typeof value.switched === 'function' &&
    typeof value.beginAuto === 'function' &&
    typeof value.finishAuto === 'function' &&
    typeof value.flush === 'function' &&
    typeof value.getPreferences === 'function' &&
    typeof value.updatePreferences === 'function'
  )
}

export function createUsage(
  directory: string,
  now: () => number = Date.now,
): UsageObserver {
  let dir = ''
  let clock: () => number = Date.now
  try {
    if (!privateStorageSupported(process.platform)) {
      return disabledObserver()
    }
    if (
      typeof directory !== 'string' ||
      directory.length === 0 ||
      directory.includes('\0')
    ) {
      return disabledObserver()
    }
    dir = resolve(directory)
    if (typeof now === 'function') clock = now
  } catch {
    return disabledObserver()
  }

  let state: State | undefined
  let loaded = false
  let disabled = false
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let chain: Promise<void> = Promise.resolve()
  let baselineDone = false
  let attempts: Attempt[] = []
  let attemptCounter = 0
  let switchSeq = 0
  let lastManualSeq = 0
  const dedup = new Map<string, number>()
  let historyEntries: readonly HistoryEntry[] = []
  let historyLoaded = false
  let historyEnabled = false
  let historyDirty = false
  let htmlDirty = false
  // Ephemeral: the live control surface is never written to usage.json or the
  // history sidecar, and always starts unavailable.
  let liveAvailable = false
  let errorHandleCounter = 0
  const errorHandles = new Map<number, ErrorEntry>()
  const reservedHandles = new Set<number>()

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  function enqueue(op: () => Promise<void> | void): Promise<void> {
    const run = chain.then(async () => {
      try {
        await op()
      } catch {
        // Observer failures never escape.
      }
    })
    chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function markDirty(): void {
    dirty = true
    scheduleWrite()
  }

  function markHistoryDirty(): void {
    historyDirty = true
    scheduleWrite()
  }

  function markHtmlDirty(): void {
    htmlDirty = true
    scheduleWrite()
  }

  function scheduleWrite(): void {
    if (disabled || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void enqueue(async () => {
        await drain()
      })
    }, WRITE_DELAY_MS)
    const maybe = timer as unknown as { unref?: () => void }
    if (typeof maybe.unref === 'function') maybe.unref()
  }

  async function drain(): Promise<void> {
    if (disabled || state === undefined) return
    if (!dirty && !historyDirty && !htmlDirty) return
    try {
      if (dirty) {
        const json = `${JSON.stringify(persistable(state))}\n`
        const jsonBytes = Buffer.from(json, 'utf8')
        if (jsonBytes.length > MAX_STATE_BYTES) {
          throw new UnsafeStateError('Usage state too large')
        }
        await writeAtomic(
          dir,
          JSON_FILE,
          jsonBytes,
          MAX_STATE_BYTES,
        )
      }
      if (historyDirty) {
        // The sidecar is optional: a rejected or corrupt history file disables
        // only itself, never the usage counters.
        if (historyEnabled) {
          try {
            const payload = `${JSON.stringify({
              version: HISTORY_VERSION,
              entries: historyEntries,
            })}\n`
            const payloadBytes = Buffer.from(payload, 'utf8')
            if (payloadBytes.length > MAX_HISTORY_BYTES) {
              throw new UnsafeStateError('History state too large')
            }
            await writeAtomic(
              dir,
              HISTORY_FILE,
              payloadBytes,
              MAX_HISTORY_BYTES,
            )
          } catch {
            historyEnabled = false
          }
        }
        historyDirty = false
      }
      const dashboard = project(state)
      const historySnapshot = historyEntries.slice()
      const liveSnapshot = liveAvailable
      let ruPublished = false
      try {
        const ruHtml = await renderDashboard(dashboard, {
          history: historySnapshot,
          liveAvailable: liveSnapshot,
          language: 'ru',
          alternateAvailable: true,
        })
        if (typeof ruHtml !== 'string') {
          throw new TypeError('Dashboard renderer returned invalid output')
        }
        await writeAtomic(dir, RU_HTML_FILE, Buffer.from(ruHtml, 'utf8'))
        ruPublished = true
      } catch {
        // The Russian copy is optional; its failure never blocks the English
        // page or accounting.
        ruPublished = false
      }
      const html = await renderDashboard(dashboard, {
        history: historySnapshot,
        liveAvailable: liveSnapshot,
        language: 'en',
        alternateAvailable: ruPublished,
      })
      if (typeof html !== 'string') {
        throw new TypeError('Dashboard renderer returned invalid output')
      }
      await writeAtomic(dir, HTML_FILE, Buffer.from(html, 'utf8'))
      dirty = false
      htmlDirty = false
    } catch (error) {
      if (error instanceof UnsafeStateError) {
        disabled = true
        dirty = false
        historyDirty = false
        clearTimer()
      }
    }
  }

  async function ensureLoaded(fallbackAt?: number): Promise<void> {
    if (loaded) return
    loaded = true
    try {
      const at = fallbackAt ?? readNow(clock)
      if (at === undefined) {
        disabled = true
        return
      }
      await ensureDirectory(dir)
      await validateExistingFile(join(dir, HTML_FILE))
      const existing = await loadStateFile(join(dir, JSON_FILE))
      state = existing ?? newState(at)
      baselineDone = existing !== undefined
      await loadHistory()
      markDirty()
    } catch {
      disabled = true
      state = undefined
      dirty = false
      historyDirty = false
      htmlDirty = false
      clearTimer()
    }
  }

  async function loadHistory(): Promise<void> {
    if (historyLoaded) return
    historyLoaded = true
    try {
      const existing = await loadHistoryFile(join(dir, HISTORY_FILE))
      historyEntries = existing === undefined ? [] : existing.entries
      historyEnabled = true
    } catch {
      // A corrupt or unsafe sidecar disables only the sidecar.
      historyEntries = []
      historyEnabled = false
      historyDirty = false
    }
  }

  function canonicalEntry(value: unknown): HistoryEntry | undefined {
    try {
      const parsed = parseDashboardHistory({
        version: HISTORY_VERSION,
        entries: [value],
      })
      if (parsed === undefined) return undefined
      return parsed.entries[0]
    } catch {
      return undefined
    }
  }

  function appendEntry(entry: HistoryEntry): HistoryEntry | undefined {
    const next = appendDashboardHistory(
      { version: HISTORY_VERSION, entries: historyEntries },
      entry,
    )
    const stored = next.entries[next.entries.length - 1]
    if (stored !== entry) return undefined
    historyEntries = next.entries
    return stored
  }

  function allocateHandle(): number | undefined {
    if (reservedHandles.size >= MAX_ERROR_HANDLES) return undefined
    // Monotonic, never reused: a handle evicted from the tracking map or owned
    // by an older turn can never alias a later entry, even across process
    // churn. Exhaustion retires the facility instead of wrapping.
    if (errorHandleCounter >= Number.MAX_SAFE_INTEGER) return undefined
    errorHandleCounter += 1
    const handle = errorHandleCounter
    reservedHandles.add(handle)
    return handle
  }

  function rememberHandle(handle: number, entry: ErrorEntry): void {
    errorHandles.set(handle, entry)
    while (errorHandles.size > MAX_ERROR_HANDLES) {
      const first = errorHandles.keys().next()
      if (first.done === true) break
      errorHandles.delete(first.value)
    }
  }

  function pruneAttempts(at: number): void {
    attempts = attempts.filter((attempt) => at < attempt.expiresAt)
  }

  function matchingAttempt(
    from: number | null,
    to: number | null,
    at: number,
  ): Attempt | undefined {
    if (from === null || to === null) return undefined
    for (let i = attempts.length - 1; i >= 0; i -= 1) {
      const attempt = attempts[i]
      if (
        attempt !== undefined &&
        attempt.provisional === undefined &&
        attempt.from === from &&
        attempt.to === to &&
        at < attempt.expiresAt
      ) {
        return attempt
      }
    }
    return undefined
  }

  function recordSwitch(
    current: State,
    entry: UsageSwitch,
  ): UsageSwitch | undefined {
    const last = current.switches[current.switches.length - 1]
    if (
      last !== undefined &&
      last.from === entry.from &&
      last.to === entry.to &&
      last.kind === entry.kind
    ) {
      return undefined
    }
    const stored: UsageSwitch = {
      at: entry.at,
      from: entry.from,
      to: entry.to,
      kind: entry.kind,
    }
    current.switches.push(stored)
    if (current.switches.length > MAX_SWITCHES) {
      current.switches.splice(0, current.switches.length - MAX_SWITCHES)
    }
    switchSeq += 1
    if (stored.kind === 'manual') lastManualSeq = switchSeq
    return stored
  }

  function pruneDedup(at: number): void {
    for (const [key, seenAt] of dedup) {
      if (at - seenAt >= DEDUP_WINDOW_MS) dedup.delete(key)
    }
  }

  function applyInventory(
    ids: readonly string[],
    activeRaw: string | null,
    at: number,
  ): void {
    if (state === undefined) return
    pruneAttempts(at)
    let changed = false
    for (const id of ids) {
      const before = state.nextNumber
      identityFor(state, id)
      if (state.nextNumber !== before) changed = true
    }
    let activeNumber: number | null = null
    let activeTracked = true
    if (activeRaw !== null) {
      const before = state.nextNumber
      const number = identityFor(state, activeRaw)
      if (number === undefined) activeTracked = false
      else activeNumber = number
      if (state.nextNumber !== before) changed = true
    }

    const previous = state.active
    if (!baselineDone) {
      baselineDone = true
      if (activeTracked && activeNumber !== previous) {
        state.active = activeNumber
        changed = true
      }
    } else if (activeTracked && activeNumber !== previous) {
      // Calls are applied in observation order, so same-millisecond
      // transitions are preserved without comparing clocks.
      const matching = matchingAttempt(previous, activeNumber, at)
      const entry = recordSwitch(state, {
        at,
        from: previous,
        to: activeNumber,
        kind: 'unknown',
      })
      if (entry !== undefined && matching !== undefined) {
        matching.provisional = entry
      }
      state.active = activeNumber
      changed = true
    }

    if (changed) {
      touch(state, at)
      markDirty()
    }
  }

  function applyTerminal(
    dedupKey: string,
    credentialID: string | undefined,
    failed: boolean,
    tokens: UsageTokens | undefined,
    at: number,
  ): void {
    if (state === undefined) return
    pruneDedup(at)
    if (dedup.has(dedupKey)) return
    while (dedup.size >= MAX_DEDUP) {
      const first = dedup.keys().next()
      if (first.done === true) break
      dedup.delete(first.value)
    }
    dedup.set(dedupKey, at)

    let matched = false
    if (credentialID !== undefined) {
      const number = identityFor(state, credentialID)
      const profile = number === undefined ? undefined : profileFor(state, number)
      if (profile !== undefined) {
        matched = true
        profile.requests = addCount(profile.requests, 1)
        if (failed) profile.errors = addCount(profile.errors, 1)
        profile.lastUsedAt = at
        if (tokens !== undefined) {
          profile.withTokens = addCount(profile.withTokens, 1)
          profile.tokens.input = addCount(profile.tokens.input, tokens.input)
          profile.tokens.output = addCount(profile.tokens.output, tokens.output)
          profile.tokens.reasoning = addCount(
            profile.tokens.reasoning,
            tokens.reasoning,
          )
          profile.tokens.cacheRead = addCount(
            profile.tokens.cacheRead,
            tokens.cacheRead,
          )
          profile.tokens.cacheWrite = addCount(
            profile.tokens.cacheWrite,
            tokens.cacheWrite,
          )
        }
      }
    }
    if (!matched) {
      state.unattributed = addCount(state.unattributed, 1)
    }
    touch(state, at)
    markDirty()
  }

  function applySwitched(raw: string | null, at: number): void {
    if (state === undefined) return
    pruneAttempts(at)
    let target: number | null
    if (raw === null) {
      target = null
    } else {
      const number = identityFor(state, raw)
      if (number === undefined) return
      target = number
    }
    const previous = state.active
    if (target === previous) return

    const matching = matchingAttempt(previous, target, at)
    const entry = recordSwitch(state, {
      at,
      from: previous,
      to: target,
      kind: matching === undefined ? 'manual' : 'unknown',
    })
    if (entry !== undefined && matching !== undefined) {
      matching.provisional = entry
    }
    state.active = target
    touch(state, at)
    markDirty()
  }

  function applyBeginAuto(
    id: number,
    fromRaw: string,
    toRaw: string,
    at: number,
  ): void {
    pruneAttempts(at)
    if (attempts.length >= MAX_ATTEMPTS) {
      attempts.splice(0, attempts.length - MAX_ATTEMPTS + 1)
    }
    let fromNumber: number | undefined
    let toNumber: number | undefined
    if (state !== undefined) {
      const before = state.nextNumber
      fromNumber = identityFor(state, fromRaw)
      toNumber = identityFor(state, toRaw)
      if (state.nextNumber !== before) {
        touch(state, at)
        markDirty()
      }
    }
    attempts.push({
      id,
      expiresAt: at + ATTEMPT_TTL_MS,
      from: fromNumber,
      to: toNumber,
      createdSeq: switchSeq,
      provisional: undefined,
    })
  }

  function applyFinishAuto(
    attemptID: number,
    verified: boolean,
    at: number,
  ): void {
    pruneAttempts(at)
    const index = attempts.findIndex((attempt) => attempt.id === attemptID)
    if (index < 0) return
    const pending = attempts.splice(index, 1)[0]
    if (pending === undefined || !verified || state === undefined) return

    const provisional = pending.provisional
    if (provisional !== undefined) {
      if (
        state.switches.includes(provisional) &&
        provisional.kind === 'unknown'
      ) {
        provisional.kind = 'auto'
        touch(state, at)
        markDirty()
      }
      return
    }

    if (lastManualSeq > pending.createdSeq) return
    if (switchSeq !== pending.createdSeq) return

    if (
      pending.from === undefined ||
      pending.to === undefined ||
      pending.from === pending.to
    ) {
      return
    }

    const entry = recordSwitch(state, {
      at,
      from: pending.from,
      to: pending.to,
      kind: 'auto',
    })
    let changed = entry !== undefined
    if (state.active !== pending.to) {
      state.active = pending.to
      changed = true
    }
    if (changed) {
      touch(state, at)
      markDirty()
    }
  }

  function nextAttemptID(): number {
    do {
      attemptCounter =
        attemptCounter >= Number.MAX_SAFE_INTEGER ? 1 : attemptCounter + 1
    } while (attempts.some((attempt) => attempt.id === attemptCounter))
    return attemptCounter
  }

  return {
    inventory(ids: readonly string[], active: string | null): void {
      try {
        const at = readNow(clock)
        if (at === undefined) return
        const list: string[] = []
        const seen = new Set<string>()
        try {
          if (Array.isArray(ids)) {
            for (const id of ids) {
              if (list.length >= MAX_IDENTITIES) break
              if (!isRawId(id) || seen.has(id)) continue
              seen.add(id)
              list.push(id)
            }
          }
        } catch {
          // Keep the valid prefix of the inventory.
        }
        const activeRaw =
          active === null ? null : isRawId(active) ? active : null
        void enqueue(async () => {
          await ensureLoaded(at)
          if (disabled || state === undefined) return
          applyInventory(list, activeRaw, at)
        })
      } catch {
        // Contained.
      }
    },

    terminal(
      sessionID: string,
      assistantMessageID: string,
      credentialID: string | undefined,
      failed: boolean,
      tokens: unknown,
    ): void {
      try {
        const at = readNow(clock)
        if (at === undefined) return
        if (!isRawId(sessionID) || !isRawId(assistantMessageID)) return
        const dedupKey = createHash('sha256')
          .update(`${sessionID.length}:`)
          .update(sessionID, 'utf8')
          .update(`${assistantMessageID.length}:`)
          .update(assistantMessageID, 'utf8')
          .digest('hex')
        const credential = isRawId(credentialID) ? credentialID : undefined
        const isFailed = failed === true
        let normalized: UsageTokens | undefined
        try {
          normalized = normalizeTokens(tokens)
        } catch {
          normalized = undefined
        }
        void enqueue(async () => {
          await ensureLoaded(at)
          if (disabled || state === undefined) return
          applyTerminal(dedupKey, credential, isFailed, normalized, at)
        })
      } catch {
        // Contained.
      }
    },

    switched(credentialID: string | null): void {
      try {
        const at = readNow(clock)
        if (at === undefined) return
        let raw: string | null
        if (credentialID === null) raw = null
        else if (isRawId(credentialID)) raw = credentialID
        else return
        void enqueue(async () => {
          await ensureLoaded(at)
          if (disabled || state === undefined) return
          applySwitched(raw, at)
        })
      } catch {
        // Contained.
      }
    },

    beginAuto(from: string, to: string): number {
      try {
        if (disabled) return 0
        if (!isRawId(from) || !isRawId(to) || from === to) return 0
        const at = readNow(clock)
        if (at === undefined) return 0
        const id = nextAttemptID()
        void enqueue(async () => {
          await ensureLoaded(at)
          if (disabled) return
          applyBeginAuto(id, from, to, at)
        })
        return id
      } catch {
        return 0
      }
    },

    finishAuto(attempt: number, verified: boolean): void {
      try {
        if (!isPositiveSafeInt(attempt) || typeof verified !== 'boolean') return
        const at = readNow(clock)
        if (at === undefined) return
        void enqueue(async () => {
          await ensureLoaded(at)
          if (disabled || state === undefined) return
          applyFinishAuto(attempt, verified, at)
        })
      } catch {
        // Contained.
      }
    },

    flush(): Promise<void> {
      return enqueue(async () => {
        try {
          await ensureLoaded()
          clearTimer()
          if (dirty || historyDirty || htmlDirty) await drain()
        } catch {
          // Contained.
        }
      })
    },

    profileNumbers(
      ids: readonly string[],
    ): readonly (number | undefined)[] | undefined {
      try {
        const snapshot = state
        if (disabled || snapshot === undefined) return undefined
        if (!Array.isArray(ids)) return undefined
        const salt = snapshot.salt
        const identities = snapshot.identities
        const numbers: (number | undefined)[] = []
        for (const id of ids) {
          if (!isRawId(id)) {
            numbers.push(undefined)
            continue
          }
          const digest = digestCredential(salt, id)
          numbers.push(
            Object.prototype.hasOwnProperty.call(identities, digest)
              ? identities[digest]
              : undefined,
          )
        }
        return numbers
      } catch {
        return undefined
      }
    },

    snapshot(): DashboardData | undefined {
      try {
        const current = state
        if (disabled || current === undefined) return undefined
        return project(current)
      } catch {
        return undefined
      }
    },

    recordError(entry: ErrorEntry): number | undefined {
      try {
        if (disabled) return undefined
        const canonical = canonicalEntry(entry)
        if (canonical === undefined || canonical.kind !== 'error') {
          return undefined
        }
        const handle = allocateHandle()
        if (handle === undefined) return undefined
        const at = readNow(clock)
        if (at === undefined) {
          reservedHandles.delete(handle)
          return undefined
        }
        void enqueue(async () => {
          try {
            await ensureLoaded(at)
            if (disabled || !historyEnabled) return
            const stored = appendEntry(canonical)
            if (stored === undefined || stored.kind !== 'error') return
            rememberHandle(handle, stored)
            markHistoryDirty()
          } finally {
            reservedHandles.delete(handle)
          }
        })
        return handle
      } catch {
        return undefined
      }
    },

    updateError(handle: number, entry: ErrorEntry): void {
      try {
        if (!isPositiveSafeInt(handle)) return
        const canonical = canonicalEntry(entry)
        if (canonical === undefined || canonical.kind !== 'error') return
        void enqueue(async () => {
          if (disabled || !historyEnabled) return
          const tracked = errorHandles.get(handle)
          if (tracked === undefined) return
          const index = historyEntries.indexOf(tracked)
          if (index < 0) {
            // The entry was capped away: the update is stale.
            errorHandles.delete(handle)
            return
          }
          const updated = historyEntries.slice()
          updated[index] = canonical
          historyEntries = updated
          errorHandles.set(handle, canonical)
          markHistoryDirty()
        })
      } catch {
        // Contained.
      }
    },

    exhausted(entry: ExhaustionEntry): void {
      try {
        if (disabled) return
        const canonical = canonicalEntry(entry)
        if (canonical === undefined || canonical.kind !== 'exhausted') return
        const at = readNow(clock)
        if (at === undefined) return
        void enqueue(async () => {
          await ensureLoaded(at)
          if (disabled || !historyEnabled) return
          if (appendEntry(canonical) === undefined) return
          markHistoryDirty()
        })
      } catch {
        // Contained.
      }
    },

    history(): readonly HistoryEntry[] {
      try {
        return historyEntries.slice()
      } catch {
        return []
      }
    },

    getPreferences(): Promise<Preferences | undefined> {
      try {
        if (disabled) return Promise.resolve(undefined)
        return serializePreferences(dir, async () => {
          try {
            if (disabled) return undefined
            await ensureDirectory(dir)
            return await loadPreferencesFile(join(dir, PREFERENCES_FILE))
          } catch {
            return undefined
          }
        })
      } catch {
        return Promise.resolve(undefined)
      }
    },

    updatePreferences(
      patch: PreferencePatch,
    ): Promise<Preferences | undefined> {
      try {
        if (disabled) return Promise.resolve(undefined)
        let validated: PreferencePatch | undefined
        try {
          validated = parsePreferencePatch(patch)
        } catch {
          validated = undefined
        }
        if (validated === undefined) return Promise.resolve(undefined)
        return serializePreferences(dir, async () => {
          try {
            if (disabled) return undefined
            await ensureDirectory(dir)
            const file = join(dir, PREFERENCES_FILE)
            const current = await loadPreferencesFile(file)
            if (current === undefined) return undefined
            const next = applyPreferencePatch(current, validated)
            const payload = Buffer.from(
              `${JSON.stringify(next)}\n`,
              'utf8',
            )
            if (payload.length > MAX_PREFERENCES_BYTES) return undefined
            await writeAtomic(
              dir,
              PREFERENCES_FILE,
              payload,
              MAX_PREFERENCES_BYTES,
            )
            return next
          } catch {
            return undefined
          }
        })
      } catch {
        return Promise.resolve(undefined)
      }
    },

    setLiveAvailable(available: boolean): void {
      try {
        if (typeof available !== 'boolean') return
        if (disabled) return
        // Compared inside the queue so a burst of calls settles on the last
        // one instead of racing the un-updated value.
        void enqueue(async () => {
          await ensureLoaded()
          if (disabled || state === undefined) return
          if (available === liveAvailable) return
          liveAvailable = available
          markHtmlDirty()
        })
      } catch {
        // Contained.
      }
    },
  }
}

export function localUsage(): UsageObserver {
  try {
    if (!privateStorageSupported(process.platform)) {
      return disabledObserver()
    }
    const key = Symbol.for(LOCAL_KEY)
    const existing = Reflect.get(globalThis, key)
    if (isObserver(existing)) return existing

    let directory = ''
    try {
      directory = dataDirectory(process.platform)
    } catch {
      directory = ''
    }
    const observer = createUsage(directory)
    try {
      Reflect.set(globalThis, key, observer)
    } catch {
      // The observer still works if the global slot cannot be set.
    }
    return observer
  } catch {
    return disabledObserver()
  }
}
