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
 */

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
  const value = envValue(name)
  if (value === undefined || value.length === 0) return defaultOn
  return value !== '0' && value !== 'false'
}

/** True while the local patches are allowed at all. */
export function patchesEnabled(): boolean {
  return flag(MASTER_ENV, false)
}

/** One patch flag, additionally gated by the master switch. */
export function patchFlag(name: string, defaultOn = true): boolean {
  return patchesEnabled() && flag(name, defaultOn)
}

/**
 * Opt-in logical `codex-pool` profile (`OPENAI_OAUTH_CODEX_POOL`). Off by
 * default and gated by the master switch, so an unset master leaves the
 * inventory and the active profile as upstream returned them.
 */
export function codexPoolEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_CODEX_POOL')
}

/**
 * Explicit members of the logical `codex-pool` profile
 * (`OPENAI_OAUTH_CODEX_POOL_IDS`): comma- or space-separated connection ids or
 * labels, trimmed and lowercased, empty entries dropped. Membership is
 * explicit because the host exposes no non-secret method id on a connection.
 * Empty while the pool profile itself is off.
 */
export function codexPoolMembers(): ReadonlySet<string> {
  if (!codexPoolEnabled()) return new Set<string>()
  const raw = rawEnvValue('OPENAI_OAUTH_CODEX_POOL_IDS')
  if (raw === undefined) return new Set<string>()
  const members = new Set<string>()
  for (const entry of raw.split(/[\s,]+/)) {
    const value = entry.trim().toLowerCase()
    if (value.length > 0) members.add(value)
  }
  return members
}

/**
 * Opt-in fallback rotation (`OPENAI_OAUTH_FALLBACK_ROTATION`). Off by default
 * and gated by the master switch, so no credential rotates away from the
 * active one unless both are set.
 */
export function fallbackRotationEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_FALLBACK_ROTATION')
}

/**
 * Opt-in pool scope recovery (`OPENAI_OAUTH_POOL_SCOPE_RECOVERY`). Off by
 * default and gated by the master switch: without it there is neither a longer
 * pool settle nor an `api.responses.write` recovery.
 */
export function poolScopeRecoveryEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_POOL_SCOPE_RECOVERY')
}

/**
 * Opt-in automatic return to token sharing (`OPENAI_OAUTH_PREFER_TOKEN_SHARING`).
 * Off by default and gated by the master switch, so the plugin never leaves the
 * pool for a token-sharing profile on its own.
 */
export function preferTokenSharingEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_PREFER_TOKEN_SHARING')
}

/**
 * Opt-in synthetic user handling: an injected `<background-result ...>`
 * message counts as a user message only when the master switch and
 * `OPENAI_OAUTH_SYNTHETIC_USER` are both set explicitly. All ownership and
 * freshness checks of the continuation policy stay in force either way.
 */
export function syntheticUserEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_SYNTHETIC_USER', false)
}

/** Opt-in loopback dashboard flag; off unless explicitly enabled. */
const DASHBOARD_ENV = 'OPENAI_OAUTH_DASHBOARD'

/**
 * Opt-in authenticated loopback dashboard. Off by default: it is enabled only
 * when the raw master patch switch `OPENAI_OAUTH_PATCHES` is exactly `1` and
 * the dashboard value (the explicit argument used by tests, otherwise the raw
 * `OPENAI_OAUTH_DASHBOARD`) is exactly `1`. No trimming, no case folding:
 * anything else — absent, empty, `0`, `false`, `true`, whitespace or a
 * different word — keeps the dashboard, its listener and its launcher file
 * absent.
 */
export function dashboardEnabled(value?: string): boolean {
  if (rawEnvValue(MASTER_ENV) !== '1') return false
  const raw = value === undefined ? rawEnvValue(DASHBOARD_ENV) : value
  return raw === '1'
}

/**
 * Opt-in account-protection umbrella (`OPENAI_OAUTH_ANTIABUSE`). Off by default
 * and gated by the master switch: none of the bundled patches is active unless
 * both are set.
 */
export function antiAbuseEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_ANTIABUSE')
}

/**
 * Opt-in credential guard (`OPENAI_OAUTH_AUTH_GUARD`). Off by default and gated
 * by the master switch; without it a request whose credential guard failed is
 * still forwarded.
 */
export function authGuardEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_AUTH_GUARD')
}

/**
 * Opt-in exponential backoff (`OPENAI_OAUTH_BACKOFF`). Off by default and gated
 * by the master switch, so the exclusion window stays the plain upstream one.
 */
export function backoffEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_BACKOFF')
}

/**
 * Base exclusion window in milliseconds before any backoff multiplier.
 * `1_800_000` (30 minutes, upstream) while the master switch is off;
 * `18_000_000` (5 hours) while the patches are enabled.
 * `OPENAI_OAUTH_ROTATION_EXCLUSION_MS` overrides the patched value: a finite
 * non-negative number wins, `0` disables exclusions, and an empty, negative or
 * non-numeric value keeps the 5-hour default.
 */
export function rotationExclusionBaseMS(): number {
  if (!patchesEnabled()) return 1_800_000
  const raw = rawEnvValue('OPENAI_OAUTH_ROTATION_EXCLUSION_MS')
  if (raw === undefined) return 18_000_000
  const parsed = Number(raw.trim())
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 18_000_000
}

/**
 * Strictly opt-in private state directory on Windows
 * (`OPENAI_OAUTH_WIN32_STORAGE`). Off by default, and gated by the master
 * switch, because upstream treats win32 as unsafe for persistent private
 * state: the platform stays on the upstream fallback unless the flag is set to
 * exactly `1` explicitly.
 */
export function win32PrivateStorageEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_WIN32_STORAGE', false)
}