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
 * Inert in this merge: the logical `codex-pool` profile
 * (`OPENAI_OAUTH_CODEX_POOL`) is not carried over, so the inventory and the
 * active profile stay as upstream returned them.
 */
export function codexPoolEnabled(): boolean {
  return false
}

/**
 * Inert in this merge: `OPENAI_OAUTH_FALLBACK_ROTATION` never rotates away
 * from the active credential when no request matched the failure.
 */
export function fallbackRotationEnabled(): boolean {
  return false
}

/**
 * Inert in this merge: `OPENAI_OAUTH_POOL_SCOPE_RECOVERY` adds neither a
 * longer pool settle nor the `api.responses.write` recovery.
 */
export function poolScopeRecoveryEnabled(): boolean {
  return false
}

/**
 * Inert in this merge: `OPENAI_OAUTH_PREFER_TOKEN_SHARING` never returns from
 * the pool to a token-sharing profile on its own.
 */
export function preferTokenSharingEnabled(): boolean {
  return false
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
 * Inert in this merge: `OPENAI_OAUTH_ANTIABUSE` is the umbrella for the
 * account-protection patches, none of which is carried over.
 */
export function antiAbuseEnabled(): boolean {
  return false
}

/**
 * Inert in this merge: `OPENAI_OAUTH_AUTH_GUARD` never refuses to forward a
 * request whose credential guard failed.
 */
export function authGuardEnabled(): boolean {
  return false
}

/**
 * Inert in this merge: `OPENAI_OAUTH_BACKOFF` never delays retries, so the
 * exclusion window stays the plain upstream one.
 */
export function backoffEnabled(): boolean {
  return false
}