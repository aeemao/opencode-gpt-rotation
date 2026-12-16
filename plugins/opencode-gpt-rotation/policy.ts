/**
 * Pure rotation policy for OpenAI OAuth credentials.
 *
 * No I/O, no logging, no network, no SDK, no account actions: the module only
 * decides whether an observed failure justifies a switch, which credential is a
 * safe successor, and drives exactly one activation through the injected `Port`.
 *
 * Fail-closed rules:
 * - only an exact OpenAI ChatGPT usage-limit failure type qualifies, plus the
 *   generic rate limit observed on the synthetic Codex pool profile;
 * - the failure must be a fresh snapshot of the current epoch, and an optional
 *   step credential id must agree with the observed credential;
 * - one synchronous busy lock per rotation, released in `finally`;
 * - an active cooldown rejects the rotation, except when the failure was
 *   observed on the credential just verified as activated, which may bypass
 *   the cooldown once to continue the chain;
 * - the observed credential must be the active one and must exist in a
 *   duplicate-free inventory of plain OAuth credential records;
 * - one validated, eligible, duplicate-free inventory drives both the observed
 *   position and the successor search; the circular traversal order is derived
 *   once per rotation from the port's stable profile numbers when they form a
 *   sound projection, or from exact credential id order otherwise, so the walk
 *   is deterministic, skips excluded ids and never returns the observed
 *   credential;
 * - exclusion changes are deferred to a single commit after every confirmable
 *   check, including the no-candidate case, so no rejected rotation mutates the
 *   gate; the commit prunes expired windows and records the new one on the final
 *   clock instant immediately before activation, together with the cooldown
 *   reservation and the epoch invalidation. A still-live window is never
 *   extended: the earliest expiry of the two wins, so premature retries cannot
 *   push an exclusion past the real usage-limit reset;
 * - with the anti-abuse patches a credential whose sign-in was revoked stays out
 *   of the candidate pool until the host reports a fresh login, and consecutive
 *   failures of one credential lengthen its exclusion window deterministically;
 * - the resulting active credential is verified, and an ambiguous result keeps
 *   the cooldown in place;
 * - positions are reported one-based: `from` is the observed credential, `to`
 *   the chosen successor, and `verified` the credential observed active after
 *   activation, taken only from that post-activation read;
 * - no retries, and no secret material is retained or returned.
 */
import {
  authGuardEnabled,
  backoffEnabled,
  codexPoolEnabled,
  patchesEnabled,
} from './flags.ts'

export type Profile = Readonly<{
  type: 'credential'
  id: string
  method: 'oauth'
}>

export type Failure = Readonly<{
  providerID: string
  type: string
  observedCredentialID: string
  observedEpoch: number
  observedAt: number
  stepCredentialID?: string
}>

export type Port = {
  active(): Promise<unknown>
  connections(): Promise<readonly unknown[]>
  activate(credentialID: string): Promise<void>
  /**
   * Optional stable display numbers for the given credential ids, positionally
   * aligned with `ids`. Used only to derive the successor traversal order, so a
   * missing, throwing or malformed projection simply falls back to id order.
   */
  profileNumbers?(
    ids: readonly string[],
  ): readonly (number | undefined)[] | undefined
}

export type Gate = {
  busy: boolean
  epoch: number
  cooldownUntil: number
  excludedUntil: Map<string, number>
  /**
   * Credentials whose sign-in is known to be revoked, mapped to the instant
   * they may be retried again. Kept shared so a plugin reload cannot forget one.
   */
  blockedUntil?: Map<string, number>
  /** Consecutive failures per credential, driving the backoff multiplier. */
  failureCounts?: Map<string, number>
  lastActivatedID?: string
  /** End of the current consecutive failover chain's failure history. */
  chainExpiresAt?: number
  /** Shared marker for an auto-switch awaiting its notification. */
  pendingAutoSwitch?: { id: string; expiresAt: number }
}

export type Outcome =
  | 'ignored'
  | 'busy'
  | 'cooldown'
  | 'stale'
  | 'unavailable'
  | 'activated'
  | 'failed'

export type RotationResult = Readonly<{
  outcome: Outcome
  from?: number
  to?: number
  verified?: number
}>

/** A failure snapshot older than this is not trusted. */
export const SNAPSHOT_TTL_MS = 120_000

/** Minimum spacing between two switches. */
export const SWITCH_COOLDOWN_MS = 60_000

/** Exclusion window used when the environment override is absent or invalid. */
const UPSTREAM_EXCLUSION_MS = 1_800_000
const PATCHED_EXCLUSION_MS = 18_000_000
const DEFAULT_EXCLUSION_MS = patchesEnabled()
  ? PATCHED_EXCLUSION_MS
  : UPSTREAM_EXCLUSION_MS

/** Optional override of the exclusion window: positive integer milliseconds. */
const EXCLUSION_ENV = 'OPENAI_OAUTH_ROTATION_EXCLUSION_MS'

function readExclusionMS(): number {
  try {
    const runtime = Reflect.get(globalThis, 'process') as
      | { env?: Record<string, string | undefined> }
      | undefined
    const raw = runtime?.env?.[EXCLUSION_ENV]
    if (typeof raw !== 'string') return DEFAULT_EXCLUSION_MS
    const trimmed = raw.trim()
    if (trimmed.length === 0) return DEFAULT_EXCLUSION_MS
    const value = Number(trimmed)
    if (!Number.isInteger(value) || value <= 0) return DEFAULT_EXCLUSION_MS
    return value
  } catch {
    return DEFAULT_EXCLUSION_MS
  }
}

/**
 * How long a credential stays out of the successor pool; overridable through
 * `OPENAI_OAUTH_ROTATION_EXCLUSION_MS`.
 */
export const EXCLUSION_MS = readExclusionMS()

/**
 * How long one consecutive failover chain remembers its attempted credentials.
 * After this bound a new chain starts with the full eligible inventory again.
 */
export const CHAIN_TTL_MS = SNAPSHOT_TTL_MS

/** Provider whose usage-limit failures are eligible for rotation. */
const OPENAI_PROVIDER = 'openai'

/**
 * Logical profile that stands for every host credential owned by the Codex
 * plugin pool: those rows rotate as one profile, never as separate candidates.
 */
export const CODEX_POOL_ID = 'codex-pool'

/** The failure types that justify a switch on their own. */
const QUOTA_TYPES: ReadonlySet<string> = new Set([
  'provider.chatgpt-limit',
  'provider.chatgpt-workspace-limit',
])

/**
 * Generic rate limit: accepted only when observed on the Codex pool profile,
 * because OpenCode maps the Codex plugin's `all_accounts_rate_limited` 429 to
 * this type instead of a ChatGPT limit.
 */
const POOL_QUOTA_TYPE = 'provider.rate-limit'

/**
 * Synthetic failure type the plugin dispatches itself after the host reported
 * that the active credential's sign-in expired or was revoked. It is accepted
 * only while the auth guard is on, because only then is the credential blocked.
 */
const AUTH_REVOKED_TYPE = 'provider.auth-revoked'

/** Unresolved environment placeholders are never credential ids. */
const ENV_REFERENCE = /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/
const ENV_PREFIX = /^env:/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function looksLikeEnvReference(id: string): boolean {
  return ENV_REFERENCE.test(id) || ENV_PREFIX.test(id)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** A usable credential id: non-empty and not an unresolved env placeholder. */
function isEligibleID(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.trim().length === 0) return false
  if (looksLikeEnvReference(value)) return false
  return true
}

/**
 * Validate a single inventory entry.
 *
 * Returns a frozen profile only for a plain credential record that is an OAuth
 * method with a non-empty id. Anything carrying a `status`, using another
 * method, or pointing at an environment placeholder is rejected.
 */
export function asProfile(value: unknown): Profile | undefined {
  if (!isRecord(value)) return undefined
  if (value.type !== 'credential') return undefined
  if (value.method !== 'oauth') return undefined
  if (value.status !== undefined) return undefined

  const id = value.id
  if (!isEligibleID(id)) return undefined

  return Object.freeze({ type: 'credential', id, method: 'oauth' })
}

/**
 * True only for an exact OpenAI ChatGPT usage-limit failure type, for a generic
 * rate limit observed on the synthetic Codex pool profile, or for the synthetic
 * revoked-sign-in type while the auth guard is on.
 *
 * A generic rate limit on any other profile, a timeout or any other transient
 * error never qualifies.
 */
export function isExplicitQuota(failure: Failure): boolean {
  if (text(failure.providerID) !== OPENAI_PROVIDER) return false
  const type = text(failure.type)
  if (QUOTA_TYPES.has(type)) return true
  // Without the guard nothing blocks a revoked credential, so rotating away
  // from it would only come back to it on the next lap.
  if (type === AUTH_REVOKED_TYPE) return authGuardEnabled()
  // Without the pool patch there is no synthetic pool profile, so a generic
  // rate limit stays unqualified.
  return (
    codexPoolEnabled() &&
    type === POOL_QUOTA_TYPE &&
    text(failure.observedCredentialID) === CODEX_POOL_ID
  )
}

/**
 * Build the candidate inventory, or `undefined` when it is ambiguous.
 *
 * Entries that are not credential-shaped are ignored; a duplicate id makes the
 * whole inventory untrustworthy and is rejected rather than guessed around.
 */
function inventory(
  connections: readonly unknown[],
): readonly Profile[] | undefined {
  const profiles: Profile[] = []
  const seen = new Set<string>()

  for (const connection of connections) {
    const profile = asProfile(connection)
    if (profile === undefined) continue
    if (seen.has(profile.id)) return undefined
    seen.add(profile.id)
    profiles.push(profile)
  }

  return profiles
}

/** Order two credential ids by exact code unit, independent of any locale. */
function compareIDs(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** True when every entry carries an eligible id and no id repeats. */
function isSoundInventory(profiles: readonly Profile[]): boolean {
  const seen = new Set<string>()
  for (const profile of profiles) {
    if (!isEligibleID(profile.id)) return false
    if (seen.has(profile.id)) return false
    seen.add(profile.id)
  }
  return true
}

/**
 * Project the inventory ids onto the port's stable numbers, once and
 * synchronously.
 *
 * The result is snapshotted into a fresh array and accepted only when it is an
 * array of the exact inventory length whose entries are `undefined` or unique
 * positive safe integers. Anything else — no lookup, a throw, a wrong length, a
 * foreign value or a repeated number — discards the whole projection.
 */
function projectedNumbers(
  profiles: readonly Profile[],
  lookup: Port['profileNumbers'],
): readonly (number | undefined)[] | undefined {
  if (lookup === undefined) return undefined
  try {
    const projected: unknown = lookup(profiles.map((profile) => profile.id))
    if (!Array.isArray(projected)) return undefined
    if (projected.length !== profiles.length) return undefined

    const numbers: (number | undefined)[] = []
    const seen = new Set<number>()
    for (let position = 0; position < projected.length; position += 1) {
      const value: unknown = projected[position]
      if (value === undefined) {
        numbers.push(undefined)
        continue
      }
      if (typeof value !== 'number') return undefined
      if (!Number.isSafeInteger(value) || value <= 0) return undefined
      if (seen.has(value)) return undefined
      seen.add(value)
      numbers.push(value)
    }
    return numbers
  } catch {
    return undefined
  }
}

/**
 * Derive the circular successor order as original inventory indices.
 *
 * Numbered credentials come first in ascending number order, so a long-lived
 * credential keeps its place, and the rest follow in exact credential id
 * code-unit order. When the numbering is absent or malformed, or the inventory
 * itself is unsound, every index is ordered by id alone, which stays
 * deterministic. The observed position is never special-cased here: the walk
 * starts strictly after it.
 */
function traversalOrder(
  profiles: readonly Profile[],
  lookup?: Port['profileNumbers'],
): readonly number[] {
  const indices = Array.from({ length: profiles.length }, (_, index) => index)
  const idAt = (index: number): string => text(profiles[index]?.id)
  const byID = (left: number, right: number): number =>
    compareIDs(idAt(left), idAt(right)) || left - right

  if (!isSoundInventory(profiles)) return indices.sort(byID)

  const numbers = projectedNumbers(profiles, lookup)
  if (numbers === undefined) return indices.sort(byID)

  const known: number[] = []
  const unknown: number[] = []
  for (const index of indices) {
    if (numbers[index] === undefined) unknown.push(index)
    else known.push(index)
  }
  known.sort((left, right) => {
    const leftNumber = numbers[left]
    const rightNumber = numbers[right]
    if (leftNumber === undefined) return 1
    if (rightNumber === undefined) return -1
    return leftNumber - rightNumber
  })
  unknown.sort(byID)
  return [...known, ...unknown]
}

/**
 * Walk `order` from `currentIndex` for at most one lap, returning the original
 * inventory index of the first eligible, non-excluded successor. `order` is a
 * permutation of inventory indices, so the walk visits every other credential
 * once and never wraps onto the current one.
 */
function nextIndex(
  profiles: readonly Profile[],
  currentIndex: number,
  excluded: ReadonlySet<string>,
  order: readonly number[],
): number | undefined {
  const position = order.indexOf(currentIndex)
  if (position < 0) return undefined

  for (let step = 1; step < order.length; step += 1) {
    const index = order[(position + step) % order.length]
    if (index === undefined) continue
    const candidate = profiles[index]
    if (candidate === undefined) continue
    if (excluded.has(candidate.id)) continue
    return index
  }
  return undefined
}

/**
 * Next credential after `currentID`, walking the inventory circularly in
 * deterministic credential id order and skipping every id in `excluded`.
 * Returns `undefined` when the current id is absent from the inventory, the
 * inventory is ambiguous, or no candidate remains.
 */
export function selectNext(
  currentID: string,
  connections: readonly unknown[],
  excluded: ReadonlySet<string>,
): Profile | undefined {
  const profiles = inventory(connections)
  if (profiles === undefined || profiles.length === 0) return undefined

  const currentIndex = profiles.findIndex((profile) => profile.id === currentID)
  if (currentIndex < 0) return undefined

  const index = nextIndex(
    profiles,
    currentIndex,
    excluded,
    traversalOrder(profiles),
  )
  return index === undefined ? undefined : profiles[index]
}

/**
 * Invalidate every in-flight observation: a snapshot taken before this call can
 * no longer be acted on.
 */
export function invalidate(gate: Gate): void {
  gate.epoch += 1
}

/**
 * Read the active credential id from eligible credential metadata only; a bare
 * string or any other shape is not trusted and reads as `undefined`.
 */
function activeID(value: unknown): string | undefined {
  return asProfile(value)?.id
}

export async function readActive(port: Port): Promise<string | undefined> {
  try {
    return activeID(await port.active())
  } catch {
    return undefined
  }
}

async function readConnections(
  port: Port,
): Promise<readonly unknown[] | undefined> {
  try {
    const value: unknown = await port.connections()
    return Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** Drop exclusions whose window has already closed. */
function pruneExclusions(gate: Gate, now: number): void {
  for (const [id, until] of gate.excludedUntil) {
    if (!isFiniteNumber(until) || until <= now) {
      gate.excludedUntil.delete(id)
    }
  }
}

/** Snapshot the still-valid exclusions without mutating the gate. */
function liveExclusions(gate: Gate, at: number): Map<string, number> {
  const live = new Map<string, number>()
  for (const [id, until] of gate.excludedUntil) {
    if (!isFiniteNumber(until) || until <= at) continue
    live.set(id, until)
  }
  return live
}

/**
 * Snapshot the still-valid blocked credentials without mutating the gate: a
 * revoked sign-in keeps its id out of the candidate pool for its whole window.
 */
function liveBlocked(gate: Gate, at: number): Map<string, number> {
  const live = new Map<string, number>()
  const blocked = gate.blockedUntil
  if (blocked === undefined) return live
  for (const [id, until] of blocked) {
    if (!isFiniteNumber(until) || until <= at) continue
    live.set(id, until)
  }
  return live
}

/** FNV-1a hash of `value` as an unsigned 32-bit integer. */
function hashText(value: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * Deterministic jitter of at most 15% of `base`, derived from the credential id
 * and the activation instant: the same failure always waits the same time, so no
 * random source is needed and a restart cannot change the outcome.
 */
function backoffJitterMS(id: string, at: number, base: number): number {
  const spread = (hashText(`${id}:${at}`) % 1001) / 1000
  return Math.round(base * 0.15 * spread)
}

/** Upper bound of the backoff window, so a broken credential is retried daily. */
const BACKOFF_CAP_MS = 24 * 60 * 60 * 1000

/**
 * Length of the exclusion window for the credential that just failed.
 *
 * Without the backoff patch this is the plain configured window. With it, every
 * consecutive failure of the same credential doubles the window (1x, 2x, 4x and
 * then flat) up to a 24h cap and adds the deterministic jitter above, so a
 * repeatedly failing account is retried less and less often. The failure streak
 * is recorded as a side effect here, on the single commit path only.
 */
function exclusionWindow(gate: Gate, observedID: string, at: number): number {
  if (!backoffEnabled()) return EXCLUSION_MS
  const count = Math.min((gate.failureCounts?.get(observedID) ?? 0) + 1, 8)
  gate.failureCounts?.set(observedID, count)
  const factor = Math.min(2 ** (count - 1), 4)
  const base = Math.min(EXCLUSION_MS * factor, BACKOFF_CAP_MS)
  return Math.round(base + backoffJitterMS(observedID, at, base))
}

/**
 * True while recorded exclusions belong to the same consecutive chain.
 * Gates without chain metadata keep the legacy exclusion semantics.
 */
function chainHistoryLive(
  gate: Gate,
  observedID: string,
  at: number,
): boolean {
  if (isFiniteNumber(gate.chainExpiresAt)) {
    return gate.chainExpiresAt > at && gate.lastActivatedID === observedID
  }
  return true
}

/**
 * Forget the current consecutive chain's metadata so the next quota failure
 * starts again from every eligible profile. Per-profile exclusion windows,
 * cooldown, epoch and the last activated id stay intact.
 */
export function resetChain(gate: Gate): void {
  delete gate.chainExpiresAt
  delete gate.pendingAutoSwitch
}

function isFresh(failure: Failure, now: number): boolean {
  if (!isFiniteNumber(failure.observedAt)) return false
  const age = now - failure.observedAt
  return age >= 0 && age <= SNAPSHOT_TTL_MS
}

/**
 * Cooldown blocks every rotation except one observed on the credential that
 * the last verified activation switched to.
 */
function cooldownBlocks(
  gate: Gate,
  observedID: string,
  at: number,
): boolean {
  return at < gate.cooldownUntil && observedID !== gate.lastActivatedID
}

/**
 * Rotate away from the credential an explicit usage-limit failure was observed
 * on, reporting the one-based positions involved.
 *
 * The busy lock is claimed synchronously before the first `await` and released
 * in `finally`, so concurrent calls observe `busy` instead of racing. At most
 * one activation is attempted; exclusion changes, the cooldown reservation and
 * the epoch invalidation are committed together on the final clock instant
 * immediately before it, so no rejected rotation mutates the gate and an
 * ambiguous result stays closed.
 */
export async function rotateDetailed(
  failure: Failure,
  port: Port,
  gate: Gate,
  now: () => number = Date.now,
): Promise<RotationResult> {
  if (!isExplicitQuota(failure)) return { outcome: 'ignored' }

  const observedID = text(failure.observedCredentialID)
  if (!isEligibleID(observedID)) return { outcome: 'stale' }

  const startedAt = now()
  if (!isFresh(failure, startedAt)) return { outcome: 'stale' }
  if (!isFiniteNumber(failure.observedEpoch)) return { outcome: 'stale' }
  if (failure.observedEpoch !== gate.epoch) return { outcome: 'stale' }

  const stepID = failure.stepCredentialID
  if (stepID !== undefined && stepID !== observedID) return { outcome: 'stale' }

  if (gate.busy) return { outcome: 'busy' }
  gate.busy = true

  try {
    const at = now()
    if (cooldownBlocks(gate, observedID, at)) return { outcome: 'cooldown' }
    if (!isFresh(failure, at)) return { outcome: 'stale' }
    if (gate.epoch !== failure.observedEpoch) return { outcome: 'stale' }

    const active = await readActive(port)
    if (active === undefined) return { outcome: 'unavailable' }
    if (active !== observedID) return { outcome: 'stale' }

    const connections = await readConnections(port)
    if (connections === undefined) return { outcome: 'unavailable' }

    // One validated, duplicate-free inventory drives every lookup below.
    const profiles = inventory(connections)
    if (profiles === undefined) return { outcome: 'unavailable' }

    const currentIndex = profiles.findIndex(
      (profile) => profile.id === observedID,
    )
    if (currentIndex < 0) return { outcome: 'unavailable' }
    const from = currentIndex + 1

    // The successor order is derived exactly once per rotation, immediately
    // after the observed position is known and before any further await, so
    // both candidate checks below walk the same permutation even if the port's
    // numbering changes meanwhile. A missing or malformed projection is
    // discarded inside `traversalOrder`, which then orders by credential id.
    const order = traversalOrder(profiles, (ids: readonly string[]) =>
      port.profileNumbers?.(ids),
    )

    const selectAt = (
      at: number,
    ): {
      chained: boolean
      continuing: boolean
      nextAt: number | undefined
    } => {
      // Candidate selection uses a temporary exclusion snapshot; the gate is
      // not mutated until every confirmable check has passed. Only the current
      // consecutive chain's failures are excluded; an expired or unrelated
      // chain starts again from the full eligible inventory in circular order.
      // While a chain with recorded metadata is live, every failed id from it
      // stays excluded until the refreshed inactivity deadline instead of
      // aging out individually; legacy gates without chain metadata keep
      // per-entry expiry.
      const chained = isFiniteNumber(gate.chainExpiresAt)
      const continuing = chainHistoryLive(gate, observedID, at)
      // Every still-live exclusion is honoured, regardless of whether it
      // belongs to the current consecutive chain: per-profile long windows are
      // never shadowed by a shorter chain window.
      const excluded = new Set<string>(liveExclusions(gate, at).keys())
      // A blocked credential — a revoked sign-in the guard remembered — is
      // never a candidate while its window is live, even if its exclusion has
      // already expired.
      for (const id of liveBlocked(gate, at).keys()) excluded.add(id)
      excluded.add(observedID)
      return {
        chained,
        continuing,
        nextAt: nextIndex(profiles, currentIndex, excluded, order),
      }
    }

    const preliminaryAt = now()
    if (!isFresh(failure, preliminaryAt)) return { outcome: 'stale' }
    if (gate.epoch !== failure.observedEpoch) return { outcome: 'stale' }
    if (cooldownBlocks(gate, observedID, preliminaryAt)) {
      return { outcome: 'cooldown' }
    }
    const preliminary = selectAt(preliminaryAt)
    if (preliminary.nextAt === undefined) {
      return { outcome: 'unavailable', from }
    }
    const preliminaryTo = preliminary.nextAt + 1

    const recheckedAt = now()
    if (!isFresh(failure, recheckedAt)) {
      return { outcome: 'stale', from, to: preliminaryTo }
    }
    if (gate.epoch !== failure.observedEpoch) {
      return { outcome: 'stale', from, to: preliminaryTo }
    }
    if (cooldownBlocks(gate, observedID, recheckedAt)) {
      return { outcome: 'cooldown', from, to: preliminaryTo }
    }

    const confirmed = await readActive(port)
    if (confirmed === undefined) {
      return { outcome: 'unavailable', from, to: preliminaryTo }
    }
    if (confirmed !== observedID) {
      return { outcome: 'stale', from, to: preliminaryTo }
    }

    // Recompute against a fresh clock instant after the last await so the
    // snapshot cannot expire during the confirmation read, the cooldown is
    // anchored to the moment immediately before activation, and the final
    // candidate and chain state reflect anything that changed meanwhile. No
    // await occurs between this recomputation and the commit below.
    const activationAt = now()
    if (!isFresh(failure, activationAt)) {
      return { outcome: 'stale', from, to: preliminaryTo }
    }
    if (gate.epoch !== failure.observedEpoch) {
      return { outcome: 'stale', from, to: preliminaryTo }
    }
    if (cooldownBlocks(gate, observedID, activationAt)) {
      return { outcome: 'cooldown', from, to: preliminaryTo }
    }
    const final = selectAt(activationAt)
    if (preliminary.chained && !final.chained) {
      return { outcome: 'stale', from, to: preliminaryTo }
    }
    if (final.nextAt === undefined) return { outcome: 'unavailable', from }
    const next = profiles[final.nextAt]
    if (next === undefined) return { outcome: 'unavailable', from }
    const to = final.nextAt + 1

    // Single commit on the final clock instant, immediately before activation:
    // no earlier return can have left a stale exclusion or reserved cooldown.
    pruneExclusions(gate, activationAt)
    // A still-live exclusion is never extended by a premature retry: the
    // earliest expiry wins, so repeated failures observed on the same profile
    // cannot push its window past the real usage-limit reset. Exclusions of
    // other profiles are left untouched.
    const expiry = activationAt + exclusionWindow(gate, observedID, activationAt)
    const previous = gate.excludedUntil.get(observedID)
    if (
      previous === undefined ||
      !isFiniteNumber(previous) ||
      expiry < previous
    ) {
      gate.excludedUntil.set(observedID, expiry)
    }
    // Chain metadata is refreshed for the index's auto-switch markers; it never
    // rewrites the per-profile exclusion windows above.
    const chainUntil = activationAt + CHAIN_TTL_MS
    gate.cooldownUntil = activationAt + SWITCH_COOLDOWN_MS
    gate.chainExpiresAt = chainUntil
    gate.lastActivatedID = undefined
    invalidate(gate)

    try {
      await port.activate(next.id)
    } catch {
      return { outcome: 'failed', from, to }
    }

    const after = await readActive(port)
    if (after === undefined) return { outcome: 'failed', from, to }

    // Verified only from the post-activation active read: the ordinal actually
    // observed, which is reported even on a mismatch and omitted when the read
    // does not identify an inventory entry.
    const verifiedAt = profiles.findIndex((profile) => profile.id === after)
    if (after !== next.id) {
      return verifiedAt < 0
        ? { outcome: 'failed', from, to }
        : { outcome: 'failed', from, to, verified: verifiedAt + 1 }
    }
    gate.lastActivatedID = next.id
    return { outcome: 'activated', from, to, verified: verifiedAt + 1 }
  } catch {
    return { outcome: 'failed' }
  } finally {
    gate.busy = false
  }
}

/** Outcome-only wrapper around {@link rotateDetailed}. */
export async function rotate(
  failure: Failure,
  port: Port,
  gate: Gate,
  now: () => number = Date.now,
): Promise<Outcome> {
  const result = await rotateDetailed(failure, port, gate, now)
  return result.outcome
}
