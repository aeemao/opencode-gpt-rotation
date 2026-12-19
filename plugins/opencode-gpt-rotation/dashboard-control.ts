/**
 * Opt-in, authenticated, loopback-only control surface for the live dashboard.
 *
 * Nothing here exists unless `dashboardEnabled()` is true: no socket, no
 * launcher file, no timer. When enabled, the server binds only
 * `127.0.0.1:0`, requires private owner-only storage, and writes an owner-only
 * atomic `dashboard-launch.html` containing a one-use 256-bit launch capability
 * in the URL fragment. The launch is valid for 60 seconds, is revoked on
 * exchange, and the file is refreshed with a fresh launch on a 60 second timer.
 *
 * A successful bootstrap exchanges the launch for a 256-bit session bearer
 * (at most four sessions, 15 minutes idle). `POST /view` and `POST /switch`
 * require that session. Every request must carry the exact loopback `Host`,
 * every `POST` the exact `Origin`, and foreign fetch metadata is rejected,
 * except cross-site top-level `GET /` navigations to the inert shell. Read
 * polling never extends a session's idle window. Responses never carry CORS
 * headers, never cache and never log tokens.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises'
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

export type DashboardHost = {
  view(): Promise<LiveView | undefined>
  switch(request: SwitchRequest): Promise<SwitchReply>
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
  expiresAt: number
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
  launchWrite: Promise<void>
  sessions: Session[]
  refreshTimer: ReturnType<typeof setInterval> | undefined
  idleTimer: ReturnType<typeof setTimeout> | undefined
  idleShutdown: (() => void) | undefined
  abortHandler: (() => void) | undefined
}

const LOOPBACK = '127.0.0.1'
const LAUNCHER_FILE = 'dashboard-launch.html'
const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600
const PERMISSION_MASK = 0o7777
const MAX_LAUNCHER_BYTES = 32 * 1024
const TOKEN_BYTES = 32
const NONCE_BYTES = 16
const TOKEN_PATTERN = /^Bearer ([A-Za-z0-9_-]{43})$/
const LAUNCH_TTL_MS = 60_000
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

class UnsafeDashboardError extends Error {}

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
    if (!stats.isFile() || !(stats.nlink >= 1)) {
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
    assertSafeDirectory(await handle.stat())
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
    assertSafeDirectory(await handle.stat())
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

async function writeLauncherAtomic(
  directory: string,
  payload: Buffer,
): Promise<void> {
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
}

async function removeLauncher(directory: string): Promise<void> {
  await assertDirectorySafe(directory)
  const target = join(directory, LAUNCHER_FILE)
  const exists = await validateExistingLauncher(target)
  if (!exists) return
  try {
    await unlink(target)
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error
  }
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

function rotateLaunch(state: ControlState): Promise<void> {
  state.launchWrite = state.launchWrite
    .then(async () => {
      if (state.closed) return
      const token = randomBytes(TOKEN_BYTES).toString('base64url')
      const next: Launch = {
        digest: digest(token),
        expiresAt: Date.now() + LAUNCH_TTL_MS,
      }
      state.launch = next
      try {
        await writeLauncherAtomic(
          state.directory,
          Buffer.from(launchHtml(state.port, token), 'utf8'),
        )
      } catch {
        if (state.launch === next) state.launch = undefined
        try {
          await removeLauncher(state.directory)
        } catch {
          // Best-effort revocation of a stale launcher file.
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
  if (typeof host !== 'string' || host !== expectedHost) return false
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

function switchStatus(outcome: string): number {
  if (outcome === 'activated') return 200
  if (outcome === 'unavailable') return 503
  return 409
}

function pruneSessions(state: ControlState, now: number): void {
  state.sessions = state.sessions.filter(
    (session) => now - session.lastSeen <= SESSION_IDLE_MS,
  )
}

function clearIdleShutdown(state: ControlState): void {
  if (state.idleTimer === undefined) return
  clearTimeout(state.idleTimer)
  state.idleTimer = undefined
}

function scheduleIdleShutdown(state: ControlState): void {
  clearIdleShutdown(state)
  if (state.closed || state.idleShutdown === undefined) return
  const timer = setTimeout(() => {
    state.idleTimer = undefined
    const shutdown = state.idleShutdown
    if (shutdown !== undefined) shutdown()
  }, SESSION_IDLE_MS)
  timer.unref()
  state.idleTimer = timer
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
  const now = Date.now()
  const current = state.launch
  if (token === undefined || current === undefined) {
    sendError(res, 403, 'forbidden')
    return
  }
  if (now >= current.expiresAt) {
    state.launch = undefined
    void rotateLaunch(state)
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
  if (state.launch !== current || committedAt >= current.expiresAt) {
    sendError(res, 403, 'forbidden')
    return
  }
  const sessionToken = randomBytes(TOKEN_BYTES).toString('base64url')
  const sessionDigest = digest(sessionToken)
  pruneSessions(state, committedAt)
  state.launch = undefined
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
  scheduleIdleShutdown(state)
  sendJson(res, 200, { token: sessionToken })
  void rotateLaunch(state)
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
    url === '/' || url === '/bootstrap' || url === '/view' || url === '/switch'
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
  if (renew) scheduleIdleShutdown(state)
  if (path === '/view') {
    await serveView(state, req, res)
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
    clearIdleShutdown(state)
    state.idleShutdown = undefined
    if (state.refreshTimer !== undefined) {
      clearInterval(state.refreshTimer)
      state.refreshTimer = undefined
    }
    if (state.abortHandler !== undefined) {
      signal.removeEventListener('abort', state.abortHandler)
      state.abortHandler = undefined
    }
    state.launch = undefined
    state.sessions = []
    await state.launchWrite.catch(() => {})
    state.launch = undefined
    state.sessions = []
    try {
      await removeLauncher(state.directory)
    } catch {
      // Best-effort removal of the owner-only launcher.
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
    launchWrite: Promise.resolve(),
    sessions: [],
    refreshTimer: undefined,
    idleTimer: undefined,
    idleShutdown: undefined,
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
  state.idleShutdown = (): void => {
    void shutdown()
  }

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
    await rotateLaunch(state)
    if (state.launch === undefined) {
      throw new Error('Dashboard launcher unavailable')
    }
    if (state.closed) throw new Error('Dashboard aborted')
    const timer = setInterval(() => {
      void rotateLaunch(state)
    }, LAUNCH_TTL_MS)
    timer.unref()
    state.refreshTimer = timer
    scheduleIdleShutdown(state)
  } catch (error) {
    await shutdown()
    if (error instanceof Error) throw error
    throw new Error('Dashboard start failed')
  }

  return { close: shutdown }
}
