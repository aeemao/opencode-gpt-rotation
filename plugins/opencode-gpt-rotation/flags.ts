/**
 * Optional feature flags for every local patch on top of the upstream plugin.
 *
 * The merge keeps the Desktop protections: the master switch is off unless it
 * is set explicitly, so an absent or empty `OPENAI_OAUTH_PATCHES` leaves the
 * upstream behaviour untouched. Flags are read from the environment on each
 * call, so a plugin reload is enough to flip one. Only the exact values `0` and
 * `false` (trimmed, case insensitive) disable a flag; an absent or empty value
 * keeps its default.
 *
 * Only two patches are carried over, and both are opt-in: the bounded recovery
 * timeout and the synthetic user message handling. Every other switch stays
 * inert even when its variable is set explicitly — the `codex-pool` profile,
 * fallback rotation, pool scope recovery, the automatic return to token
 * sharing, the revoked-auth guard, generic rate limits, exponential backoff and
 * the long exclusion window.
 *
 * Every flag also has an optional JSON counterpart in
 * `rotation-flags.json` inside the platform data directory, so a plugin reload
 * can retune the plugin without restarting the host. Precedence is: a present
 * environment variable first, then the file value, then the built-in default.
 *
 * The file is read once per synchronous pass through a bounded, no-follow
 * probe: only a plain single-link regular file below 64 KiB inside a plain
 * directory is accepted, and a symbolic link, a junction or an extra hard link
 * keeps the defaults instead of being followed.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type Stats,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { dataDirectory } from './paths.ts'

/** Master switch for all local patches; off unless set explicitly. */
const MASTER_ENV = 'OPENAI_OAUTH_PATCHES'

/** Trimmed, lowercased env value, or `undefined` when absent or unreadable. */
function envValue(name: string): string | undefined {
  try {
    const runtime = Reflect.get(globalThis, 'process') as
      | { env?: Record<string, string | undefined> }
      | undefined
    const raw = runtime?.env?.[name]
    return typeof raw === 'string' ? raw.trim().toLowerCase() : undefined
  } catch {
    return undefined
  }
}

/**
 * Raw env value exactly as the process received it, or `undefined` when absent
 * or unreadable. No trimming and no case folding.
 */
function rawEnvValue(name: string): string | undefined {
  try {
    const runtime = Reflect.get(globalThis, 'process') as
      | { env?: Record<string, string | undefined> }
      | undefined
    const raw = runtime?.env?.[name]
    return typeof raw === 'string' ? raw : undefined
  } catch {
    return undefined
  }
}

/**
 * One flag: an absent or empty value keeps `defaultOn`, `0` or `false`
 * disables it, and anything else enables it.
 */
export function flag(name: string, defaultOn = true): boolean {
  return resolveFlag(name, undefined, defaultOn)
}

/* ------------------------------------------------------------------ */
/* optional JSON config file                                          */
/* ------------------------------------------------------------------ */

/** File name inside the platform data directory. */
const CONFIG_FILE = 'rotation-flags.json'

/** Exactly the camelCase keys the file may carry; anything else is ignored. */
const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'patches',
  'codexPool',
  'codexPoolIds',
  'excludeIds',
  'fallbackRotation',
  'poolScopeRecovery',
  'preferTokenSharing',
  'syntheticUser',
  'antiAbuse',
  'authGuard',
  'backoff',
  'win32Storage',
  'dashboard',
  'rotationExclusionMS',
  'recoveryTimeoutMS',
])

/** A value the file is allowed to deliver after normalisation. */
type ConfigValue = boolean | number | string

/** Upper bound of the config file; a larger file is not a flag file. */
const CONFIG_MAX_BYTES = 64 * 1024

/** Last parsed file, kept while its modification time and size are unchanged. */
let configCache:
  | {
      path: string
      mtimeMs: number
      size: number
      values: Readonly<Record<string, ConfigValue>>
    }
  | undefined

/**
 * File view of the current synchronous pass. One turn reads several flags and
 * every read costs a path check plus an open, so the first read of a pass is
 * shared by the rest of it. The pass ends at the next microtask: the next turn
 * probes the file again, so a changed modification time is still picked up and
 * no result — least of all a negative one — outlives the pass.
 */
let passCache:
  | { path: string; values: Readonly<Record<string, ConfigValue>> }
  | undefined

/** True while the end of the current pass is already scheduled. */
let passEnding = false

/** Share the file probe of one synchronous pass across its flag reads. */
function holdPass(): void {
  if (passEnding) return
  passEnding = true
  queueMicrotask(() => {
    passEnding = false
    passCache = undefined
  })
}

/**
 * Combine base open flags with optional protection bits.
 *
 * `O_NOFOLLOW` and `O_NONBLOCK` do not exist on win32, so a straightforward
 * bitwise OR turns the mask into `NaN` and every `open` fails. Bits are applied
 * only when the platform actually provides them; otherwise the plain base flags
 * are used.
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

/**
 * `O_NOFOLLOW` closes the window between the path check and the descriptor, and
 * `O_NONBLOCK` makes the open of a substituted non-regular file fail instead of
 * waiting for a writer.
 */
const CONFIG_READ_FLAGS = withOptionalFlags(fsConstants.O_RDONLY, [
  fsConstants.O_NOFOLLOW,
  fsConstants.O_NONBLOCK,
])

/**
 * `lstat` one path without following it. `undefined` means "no usable path":
 * absent, or a symbolic link, a directory junction, a wrong kind of entry or a
 * file with an extra hard link. All of them are refused before any descriptor
 * is opened, so a substituted path is never followed.
 */
function lstatPlain(
  path: string,
  kind: 'directory' | 'file',
): Stats | undefined {
  let stats: Stats
  try {
    stats = lstatSync(path)
  } catch {
    return undefined
  }
  if (stats.isSymbolicLink()) return undefined
  if (kind === 'directory') return stats.isDirectory() ? stats : undefined
  if (!stats.isFile() || stats.nlink !== 1) return undefined
  return stats
}

/**
 * Bounded read of the config file: the private directory and the file are
 * `lstat`ed first, the descriptor is opened without following a link, its
 * `dev`/`ino` must match the `lstat` view, only a regular single-link file
 * below `CONFIG_MAX_BYTES` is read, and the descriptor is always closed.
 * `undefined` means "no usable file" and keeps the built-in defaults.
 */
function readConfigSource(
  path: string,
): { mtimeMs: number; size: number; text: string } | undefined {
  try {
    if (lstatPlain(dirname(path), 'directory') === undefined) return undefined
    const listed = lstatPlain(path, 'file')
    if (listed === undefined) return undefined
    if (listed.size > CONFIG_MAX_BYTES) return undefined
    let descriptor: number | undefined
    try {
      descriptor = openSync(path, CONFIG_READ_FLAGS)
      const stats = fstatSync(descriptor)
      if (!stats.isFile() || stats.nlink !== 1) return undefined
      if (stats.size > CONFIG_MAX_BYTES) return undefined
      if (stats.dev !== listed.dev || stats.ino !== listed.ino) return undefined
      const buffer = Buffer.alloc(stats.size)
      let offset = 0
      while (offset < buffer.length) {
        const read = readSync(
          descriptor,
          buffer,
          offset,
          buffer.length - offset,
          offset,
        )
        if (read === 0) break
        offset += read
      }
      // A file that shrank or grew under the descriptor is not a flag file.
      if (offset !== buffer.length) return undefined
      return {
        mtimeMs: stats.mtimeMs,
        size: buffer.length,
        text: buffer.toString('utf8'),
      }
    } finally {
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor)
        } catch {
          // Best-effort close of a descriptor this module opened.
        }
      }
    }
  } catch {
    return undefined
  }
}

/** Config path for this process, or `undefined` when no safe root exists. */
function configPath(): string | undefined {
  try {
    const directory = dataDirectory(process.platform)
    if (typeof directory !== 'string' || directory.length === 0) return undefined
    return join(directory, CONFIG_FILE)
  } catch {
    return undefined
  }
}

/** Keep only known keys with a usable JSON type; drop everything else. */
function normaliseConfig(
  parsed: unknown,
): Readonly<Record<string, ConfigValue>> {
  const values: Record<string, ConfigValue> = {}
  try {
    if (typeof parsed !== 'object' || parsed === null) return values
    if (Array.isArray(parsed)) return values
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!CONFIG_KEYS.has(key)) continue
      if (typeof value === 'boolean' || typeof value === 'string') {
        values[key] = value
        continue
      }
      if (typeof value === 'number' && Number.isFinite(value)) {
        values[key] = value
      }
    }
  } catch {
    return {}
  }
  return values
}

/**
 * Strip a leading UTF-8 BOM, which Windows PowerShell 5.1 `Set-Content` and
 * `Out-File` write by default; `JSON.parse` would otherwise reject the file.
 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Parsed config file, re-read when the file changed. A missing, unreadable,
 * unsafe, oversized or corrupt file is indistinguishable from an absent one.
 */
function configValues(): Readonly<Record<string, ConfigValue>> {
  try {
    const path = configPath()
    if (path === undefined) {
      configCache = undefined
      passCache = undefined
      return {}
    }
    holdPass()
    if (passCache !== undefined && passCache.path === path) {
      return passCache.values
    }
    const source = readConfigSource(path)
    let values: Readonly<Record<string, ConfigValue>> = {}
    if (source === undefined) {
      configCache = undefined
    } else if (
      configCache !== undefined &&
      configCache.path === path &&
      configCache.mtimeMs === source.mtimeMs &&
      configCache.size === source.size
    ) {
      values = configCache.values
    } else {
      try {
        values = normaliseConfig(JSON.parse(stripBom(source.text)))
        configCache = {
          path,
          mtimeMs: source.mtimeMs,
          size: source.size,
          values,
        }
      } catch {
        configCache = undefined
        values = {}
      }
    }
    passCache = { path, values }
    return values
  } catch {
    configCache = undefined
    passCache = undefined
    return {}
  }
}

/** Raw config value for one key, or `undefined` when absent or mistyped. */
function configValue(key: string): ConfigValue | undefined {
  try {
    const values = configValues()
    return Object.hasOwn(values, key) ? values[key] : undefined
  } catch {
    return undefined
  }
}

/**
 * Boolean config value: a JSON boolean or exactly `1` / `0` / `true` / `false`
 * (trimmed, case insensitive). Every other value is ignored silently.
 */
function configBoolean(key: string): boolean | undefined {
  const value = configValue(key)
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true') return true
  if (normalized === '0' || normalized === 'false') return false
  return undefined
}

/** Numeric config value; only a finite JSON number is accepted. */
function configNumber(key: string): number | undefined {
  const value = configValue(key)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * One flag through the precedence chain: a present environment variable keeps
 * the legacy parsing, otherwise the file value, otherwise `defaultOn`. A
 * present but empty variable yields `defaultOn` and hides the file, so the
 * documented "present wins" rule stays true.
 */
function resolveFlag(
  name: string,
  key: string | undefined,
  defaultOn = true,
): boolean {
  const value = envValue(name)
  if (value !== undefined) {
    if (value.length === 0) return defaultOn
    return value !== '0' && value !== 'false'
  }
  const fromFile = key === undefined ? undefined : configBoolean(key)
  return fromFile === undefined ? defaultOn : fromFile
}

/** One string list through the precedence chain. */
function resolveRaw(name: string, key: string): string | undefined {
  const raw = rawEnvValue(name)
  if (raw !== undefined) return raw
  const fromFile = configValue(key)
  return typeof fromFile === 'string' ? fromFile : undefined
}

/** One patch flag, additionally gated by the master switch. */
function patchResolve(
  name: string,
  key: string,
  defaultOn = true,
): boolean {
  return patchesEnabled() && resolveFlag(name, key, defaultOn)
}

/** True while the local patches are allowed at all. */
export function patchesEnabled(): boolean {
  return resolveFlag(MASTER_ENV, 'patches', false)
}

/** One patch flag, additionally gated by the master switch. */
export function patchFlag(name: string, defaultOn = true): boolean {
  return patchesEnabled() && resolveFlag(name, undefined, defaultOn)
}

/**
 * Opt-in logical `codex-pool` profile (`OPENAI_OAUTH_CODEX_POOL`, file key
 * `codexPool`). Off by default and gated by the master switch, so an unset
 * master leaves the inventory and the active profile as upstream returned them.
 */
export function codexPoolEnabled(): boolean {
  return patchResolve('OPENAI_OAUTH_CODEX_POOL', 'codexPool')
}

/**
 * Explicit members of the logical `codex-pool` profile
 * (`OPENAI_OAUTH_CODEX_POOL_IDS`, file key `codexPoolIds`): comma- or
 * space-separated connection ids or labels, trimmed and lowercased, empty
 * entries dropped. Membership is explicit because the host exposes no
 * non-secret method id on a connection. Empty while the pool profile itself is
 * off.
 */
export function codexPoolMembers(): ReadonlySet<string> {
  if (!codexPoolEnabled()) return new Set<string>()
  const raw = resolveRaw('OPENAI_OAUTH_CODEX_POOL_IDS', 'codexPoolIds')
  if (raw === undefined) return new Set<string>()
  const members = new Set<string>()
  for (const entry of raw.split(/[\s,]+/)) {
    const value = entry.trim().toLowerCase()
    if (value.length > 0) members.add(value)
  }
  return members
}

/**
 * Credentials rotation must never pick (`OPENAI_OAUTH_EXCLUDE_IDS`, file key
 * `excludeIds`): comma- or space-separated connection ids or labels, trimmed
 * and lowercased, empty entries dropped. Excluded credentials stay visible in
 * the inventory and can still be activated manually; they are only dropped from
 * the rotation view, so a whole pool can be kept unused until its quota resets.
 * Empty while the master switch is off.
 */
export function rotationExcludeMembers(): ReadonlySet<string> {
  if (!patchesEnabled()) return new Set<string>()
  const raw = resolveRaw('OPENAI_OAUTH_EXCLUDE_IDS', 'excludeIds')
  if (raw === undefined) return new Set<string>()
  const members = new Set<string>()
  for (const entry of raw.split(/[\s,]+/)) {
    const value = entry.trim().toLowerCase()
    if (value.length > 0) members.add(value)
  }
  return members
}

/**
 * Opt-in fallback rotation (`OPENAI_OAUTH_FALLBACK_ROTATION`, file key
 * `fallbackRotation`). Off by default and gated by the master switch, so no
 * credential rotates away from the active one unless both are set.
 */
export function fallbackRotationEnabled(): boolean {
  return patchResolve('OPENAI_OAUTH_FALLBACK_ROTATION', 'fallbackRotation')
}

/**
 * Opt-in pool scope recovery (`OPENAI_OAUTH_POOL_SCOPE_RECOVERY`, file key
 * `poolScopeRecovery`). Off by default and gated by the master switch: without
 * it there is neither a longer pool settle nor an `api.responses.write`
 * recovery.
 */
export function poolScopeRecoveryEnabled(): boolean {
  return patchResolve('OPENAI_OAUTH_POOL_SCOPE_RECOVERY', 'poolScopeRecovery')
}

/**
 * Opt-in automatic return to token sharing (`OPENAI_OAUTH_PREFER_TOKEN_SHARING`,
 * file key `preferTokenSharing`). Off by default and gated by the master
 * switch, so the plugin never leaves the pool for a token-sharing profile on
 * its own.
 */
export function preferTokenSharingEnabled(): boolean {
  return patchResolve('OPENAI_OAUTH_PREFER_TOKEN_SHARING', 'preferTokenSharing')
}

/**
 * Opt-in synthetic user handling: an injected `<background-result ...>`
 * message counts as a user message only when the master switch and
 * `OPENAI_OAUTH_SYNTHETIC_USER` (file key `syntheticUser`) are both set
 * explicitly. All ownership and freshness checks of the continuation policy
 * stay in force either way.
 */
export function syntheticUserEnabled(): boolean {
  return patchResolve('OPENAI_OAUTH_SYNTHETIC_USER', 'syntheticUser', false)
}

/** Opt-in loopback dashboard flag; off unless explicitly enabled. */
const DASHBOARD_ENV = 'OPENAI_OAUTH_DASHBOARD'

/**
 * Opt-in authenticated loopback dashboard. Off by default: it is enabled only
 * when the master patch switch raw `OPENAI_OAUTH_PATCHES` is exactly `1` (or,
 * with the variable absent, the file key `patches` is true) and the dashboard
 * value (the explicit argument used by tests, otherwise the raw
 * `OPENAI_OAUTH_DASHBOARD`, otherwise the file key `dashboard`) is exactly `1`.
 * No trimming, no case folding on the environment side: anything else —
 * absent, empty, `0`, `false`, `true`, whitespace or a different word — keeps
 * the dashboard, its listener and its launcher file absent.
 */
export function dashboardEnabled(value?: string): boolean {
  const master = rawEnvValue(MASTER_ENV)
  const masterOn =
    master === undefined ? configBoolean('patches') === true : master === '1'
  if (!masterOn) return false
  if (value !== undefined) return value === '1'
  const raw = rawEnvValue(DASHBOARD_ENV)
  if (raw !== undefined) return raw === '1'
  return configBoolean('dashboard') === true
}

/**
 * Opt-in account-protection umbrella (`OPENAI_OAUTH_ANTIABUSE`, file key
 * `antiAbuse`). Off by default and gated by the master switch: none of the
 * bundled patches is active unless both are set.
 */
export function antiAbuseEnabled(): boolean {
  return patchResolve('OPENAI_OAUTH_ANTIABUSE', 'antiAbuse')
}

/**
 * Opt-in credential guard (`OPENAI_OAUTH_AUTH_GUARD`, file key `authGuard`).
 * Off by default and gated by the master switch; without it a request whose
 * credential guard failed is still forwarded.
 */
export function authGuardEnabled(): boolean {
  return patchResolve('OPENAI_OAUTH_AUTH_GUARD', 'authGuard')
}

/**
 * Opt-in exponential backoff (`OPENAI_OAUTH_BACKOFF`, file key `backoff`). Off
 * by default and gated by the master switch, so the exclusion window stays the
 * plain upstream one.
 */
export function backoffEnabled(): boolean {
  return patchResolve('OPENAI_OAUTH_BACKOFF', 'backoff')
}

/**
 * Base exclusion window in milliseconds before any backoff multiplier.
 * `1_800_000` (30 minutes, upstream) while the master switch is off;
 * `18_000_000` (5 hours) while the patches are enabled.
 * `OPENAI_OAUTH_ROTATION_EXCLUSION_MS` overrides the patched value, and the
 * file key `rotationExclusionMS` does the same when the variable is absent: a
 * finite non-negative number wins, `0` disables exclusions, and an empty,
 * negative or non-numeric value keeps the 5-hour default.
 */
export function rotationExclusionBaseMS(): number {
  if (!patchesEnabled()) return 1_800_000
  const raw = rawEnvValue('OPENAI_OAUTH_ROTATION_EXCLUSION_MS')
  if (raw === undefined) {
    const fromFile = configNumber('rotationExclusionMS')
    return fromFile !== undefined && fromFile >= 0
      ? Math.floor(fromFile)
      : 18_000_000
  }
  const parsed = Number(raw.trim())
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 18_000_000
}

/** Opt-in continuation window override. */
const RECOVERY_TIMEOUT_ENV = 'OPENAI_OAUTH_RECOVERY_TIMEOUT_MS'

/** Desktop continuation deadline, used unless the opt-in override asks for more. */
const DEFAULT_RECOVERY_TIMEOUT_MS = 5_000

/** Upper bound of the opt-in override; anything above it is clamped. */
const MAX_RECOVERY_TIMEOUT_MS = 30_000

/**
 * How long a continuation candidate stays valid after the observed failure:
 * `5000` ms (Desktop) while the master switch is off. With the patches on,
 * `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` wins when the variable is present,
 * otherwise the file key `recoveryTimeoutMS`, otherwise the same `5000` ms. A
 * value must be a positive integer and is clamped to `30000` ms; empty,
 * non-numeric, non-integer or non-positive values keep the default.
 */
export function recoveryTimeoutMS(): number {
  if (!patchesEnabled()) return DEFAULT_RECOVERY_TIMEOUT_MS
  const raw = rawEnvValue(RECOVERY_TIMEOUT_ENV)
  if (raw === undefined) {
    const fromFile = configNumber('recoveryTimeoutMS')
    return fromFile !== undefined &&
      Number.isInteger(fromFile) &&
      fromFile > 0
      ? Math.min(fromFile, MAX_RECOVERY_TIMEOUT_MS)
      : DEFAULT_RECOVERY_TIMEOUT_MS
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) return DEFAULT_RECOVERY_TIMEOUT_MS
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_RECOVERY_TIMEOUT_MS
  }
  return Math.min(parsed, MAX_RECOVERY_TIMEOUT_MS)
}

/**
 * Strictly opt-in private state directory on Windows
 * (`OPENAI_OAUTH_WIN32_STORAGE`, file key `win32Storage`). Off by default, and
 * gated by the master switch, because upstream treats win32 as unsafe for
 * persistent private state: the platform stays on the upstream fallback unless
 * the flag is set to exactly `1` explicitly.
 */
export function win32PrivateStorageEnabled(): boolean {
  return patchResolve('OPENAI_OAUTH_WIN32_STORAGE', 'win32Storage', false)
}