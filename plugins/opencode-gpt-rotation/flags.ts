/**
 * Optional feature flags for every local patch on top of the upstream plugin.
 *
 * Flags are read from the environment on each call, so a plugin reload is
 * enough to flip one. Only the exact values `0` and `false` (trimmed, case
 * insensitive) disable a flag; an absent or empty value keeps its default. The
 * master switch `OPENAI_OAUTH_PATCHES=0` restores the upstream behavior of
 * every patch at once, without touching the friend's own features.
 */

/** Master switch for all local patches. */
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
  return flag(MASTER_ENV, true)
}

/** One patch flag, additionally gated by the master switch. */
export function patchFlag(name: string, defaultOn = true): boolean {
  return patchesEnabled() && flag(name, defaultOn)
}

/** Logical `codex-pool` profile: pooled login rows plus the pool activation. */
export function codexPoolEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_CODEX_POOL')
}

/** Rotation from the active credential when no request matched the failure. */
export function fallbackRotationEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_FALLBACK_ROTATION')
}

/** Longer Codex pool settle plus the `api.responses.write` recovery. */
export function poolScopeRecoveryEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_POOL_SCOPE_RECOVERY')
}

/** Automatic return from the Codex pool to a token-sharing profile. */
export function preferTokenSharingEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_PREFER_TOKEN_SHARING')
}

/** Injected `<background-result ...>` messages count as user messages. */
export function syntheticUserEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_SYNTHETIC_USER')
}

/** Umbrella switch for the account-protection patches below. */
export function antiAbuseEnabled(): boolean {
  return patchFlag('OPENAI_OAUTH_ANTIABUSE')
}

/** Refuse to forward a request whose credential guard failed. */
export function authGuardEnabled(): boolean {
  return antiAbuseEnabled() && flag('OPENAI_OAUTH_AUTH_GUARD', true)
}

/** Delay retries instead of hammering a rate-limited account. */
export function backoffEnabled(): boolean {
  return antiAbuseEnabled() && flag('OPENAI_OAUTH_BACKOFF', true)
}