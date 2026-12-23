/**
 * Pure rotation policy for OpenAI OAuth credentials.
 *
 * No I/O, no logging, no network, no SDK, no account actions: the module only
 * decides whether an observed failure justifies a switch, which credential is a
 * safe successor, and drives exactly one activation through the injected `Port`.
 *
 * Fail-closed rules:
 * - only an exact OpenAI ChatGPT usage-limit failure type qualifies;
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
 *   reservation and the epoch invalidation;
 * - the resulting active credential is verified, and an ambiguous result keeps
 *   the cooldown in place;
 * - positions are reported one-based: `from` is the observed credential, `to`
 *   the chosen successor, and `verified` the credential observed active after
 *   activation, taken only from that post-activation read;
 * - no retries, and no secret material is retained or returned.
 */

import { isRotationCause } from './failure.ts'
import type { RotationCause } from './failure.ts'
import {
  authGuardEnabled,
  backoffEnabled,
  codexPoolEnabled,
  fallbackRotationEnabled,
  rotationExclusionBaseMS,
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

export type ConfirmedFailure = Readonly<{
  failure: Failure
  cause: RotationCause
}>

export type ExhaustionEvidence = Readonly<{
  profiles: number
  reason: 'quota' | 'account' | 'mixed'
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
  /** Reports one proven full round of confirmed failures. */
  onExhausted?(evidence: ExhaustionEvidence): void
  /**
   * Optional authority check. When absent, callers preserve their default
   * allow behaviour; a `false` result or a throw denies the action.
   */
  authorized?(): boolean
  /**
   * Optional selectability check for one credential. When absent, callers
   * preserve their default allow behaviour; a `false` result or a throw denies
   * that credential as a candidate.
   */
  selectable?(credentialID: string): boolean
}

export type Gate = {
  busy: boolean
  epoch: number
  cooldownUntil: number
  excludedUntil: Map<string, number>
  /** Hard-blocked credential ids mapped to the end of their block window. */
  blockedUntil?: Map<string, number>
  /** Consecutive quota-failure counters per credential id, for the backoff. */
  failureCounts?: Map<string, number>
  lastActivatedID?: string
  /** End of the current consecutive failover chain's failure history. */
  chainExpiresAt?: number
  /** Shared marker for an auto-switch awaiting its notification. */
  pendingAutoSwitch?: { id: string; expiresAt: number }
  /** Shared cache of provable own-switch notification envelopes. */
  autoReplay?: {
    epoch: number
    target: string
    events: WeakSet<object>
  }
  /** Shared barrier for an unresolved historical switch confirmation. */
  historicalCheck?: {
    id: string
    target: string
    epoch: number
    settled: Promise<boolean>
    resetOnSafe?: boolean
  }
  /**
   * Shared confirmed-failure traversal for the live failover round. Plain data
   * on the gate so separately loaded plugin modules observe the same round.
   */
  verifiedTraversal?: {
    expiresAt: number
    departed: Array<{ id: string; kind: 'quota' | 'account' | 'mixed' }>
    attempted: string[]
    members?: string[]
    current?: string
    exhausted?: boolean
  }
}

type TrailState = NonNullable<Gate['verifiedTraversal']>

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
  /** TEMPORARY diagnostics: names the check that reported `stale`. */
  why?: string
}>

export type ManualSelection = Readonly<{
  targetNumber: number
  expectedActiveNumber: number
  expectedEpoch: number
}>

export type ManualResult = Readonly<{
  outcome:
    | 'activated'
    | 'already-active'
    | 'busy'
    | 'stale'
    | 'unavailable'
    | 'failed'
  from?: number
  to?: number
  /** TEMPORARY diagnostics: names the check that reported `stale`. */
  why?: string
}>

export type ManualPort = Port & {
  profileNumbers(
    ids: readonly string[],
  ): readonly (number | undefined)[] | undefined
  current(): boolean
}

export type NextSelection = Readonly<{
  expectedActiveNumber: number
  expectedEpoch: number
}>

export type NextResult =
  | ManualResult
  | Readonly<{ outcome: 'no-candidate' }>

/** A failure snapshot older than this is not trusted. */
export const SNAPSHOT_TTL_MS = 120_000

/** Minimum spacing between two switches. */
export const SWITCH_COOLDOWN_MS = 60_000

/** How long a credential stays out of the successor pool. */
export const EXCLUSION_MS = 1_800_000

/**
 * How long one consecutive failover chain remembers its attempted credentials.
 * After this bound a new chain starts with the full eligible inventory again.
 */
export const CHAIN_TTL_MS = SNAPSHOT_TTL_MS

/** Upper bound of one backed-off exclusion window. */
export const BACKOFF_CAP_MS = 24 * 60 * 60 * 1000

/** Provider whose usage-limit failures are eligible for rotation. */
const OPENAI_PROVIDER = 'openai'

/**
 * Logical profile that stands for every host credential owned by the Codex
 * plugin pool: those rows rotate as one profile, never as separate candidates.
 */
export const CODEX_POOL_ID = 'codex-pool'

/** The generic rate limit OpenCode reports for a pool-wide `429`. */
const POOL_RATE_LIMIT_TYPE = 'provider.rate-limit'

/** The only failure types that justify a switch. */
const QUOTA_TYPES: ReadonlySet<string> = new Set([
  'provider.chatgpt-limit',
  'provider.chatgpt-workspace-limit',
])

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
 * TEMPORARY diagnostics: a `stale` verdict that names the check which produced
 * it, so the suppression can be attributed from `rotation.log` alone.
 */
const stale = (
  why: string,
  extra?: { from?: number; to?: number },
): { outcome: 'stale'; why: string; from?: number; to?: number } => ({
  outcome: 'stale',
  why,
  ...(extra ?? {}),
})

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
 * True only for an exact OpenAI ChatGPT usage-limit failure type.
 *
 * A generic rate limit, a 429, a timeout or any other transient error never
 * qualifies.
 */
export function isExplicitQuota(failure: Failure): boolean {
  if (text(failure.providerID) !== OPENAI_PROVIDER) return false
  return QUOTA_TYPES.has(text(failure.type))
}

/**
 * True only for a generic rate limit observed on the synthetic pool profile
 * while the pool patch is on.
 *
 * The Codex plugin answers a pool-wide `all_accounts_rate_limited` with a plain
 * `429`, which OpenCode maps to `provider.rate-limit` instead of a ChatGPT
 * limit. Anywhere else — another profile, another type, pool patch off — a
 * generic rate limit never justifies a switch.
 */
export function poolRateLimitEligible(
  type: string,
  observedCredentialID: string,
): boolean {
  if (text(type) !== POOL_RATE_LIMIT_TYPE) return false
  if (text(observedCredentialID) !== CODEX_POOL_ID) return false
  return codexPoolEnabled()
}

type CauseKind = 'quota' | 'account'

function causeKind(cause: RotationCause): CauseKind {
  return cause === 'quota' || cause === 'workspace-quota'
    ? 'quota'
    : 'account'
}

/**
 * Flag-gated fallback confirmation: the observed credential is known and the
 * type is not one the account-specific branches own.
 *
 * Semantics: the account was rejected; the same request may succeed on another
 * profile. Off unless `OPENAI_OAUTH_FALLBACK_ROTATION` and the master switch
 * are set, so the flag-off path is unchanged.
 */
function fallbackConfirmable(
  failureValue: Record<string, unknown>,
  type: string,
): boolean {
  if (!fallbackRotationEnabled()) return false
  if (type === 'provider.auth') return false
  return text(failureValue.observedCredentialID).length > 0
}

/** Exact failure type and provider agreement for a confirmed cause. */
export function validateConfirmed(value: unknown): ConfirmedFailure | undefined {
  if (!isRecord(value)) return undefined
  const failureValue = value.failure
  if (!isRecord(failureValue)) return undefined

  const causeText = text(value.cause)
  if (!isRotationCause(causeText)) return undefined

  if (text(failureValue.providerID) !== OPENAI_PROVIDER) return undefined
  const type = text(failureValue.type)

  switch (causeText) {
    case 'quota':
      if (type !== 'provider.chatgpt-limit') {
        // A pool-wide `all_accounts_rate_limited` arrives as a plain
        // `provider.rate-limit`, which qualifies only with the pool profile on.
        if (type !== POOL_RATE_LIMIT_TYPE) {
          if (!fallbackConfirmable(failureValue, type)) return undefined
          break
        }
        if (!codexPoolEnabled()) {
          if (!fallbackConfirmable(failureValue, type)) return undefined
          break
        }
      }
      break
    case 'workspace-quota':
      if (type !== 'provider.chatgpt-workspace-limit') return undefined
      break
    case 'account-needs-auth':
    case 'account-invalid-user':
    case 'account-invalid-context':
      if (type !== 'provider.auth') return undefined
      break
    default:
      return undefined
  }

  return {
    failure: failureValue as unknown as Failure,
    cause: causeText as RotationCause,
  }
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

type InventoryEntry = Readonly<{
  profile: Profile
  activatable: boolean
}>

function needsAuthStatus(value: Record<string, unknown>): boolean {
  const status = value.status
  if (status === 'needs_auth') return true
  return isRecord(status) && status.status === 'needs_auth'
}

/**
 * Stable inventory entry for confirmed rotations: the failed current profile
 * may be `needs_auth`, but such a profile is never an activation target.
 */
function asInventoryEntry(value: unknown): InventoryEntry | undefined {
  const profile = asProfile(value)
  if (profile !== undefined) return { profile, activatable: true }
  if (!isRecord(value)) return undefined
  if (value.type !== 'credential') return undefined
  if (value.method !== 'oauth') return undefined
  if (!needsAuthStatus(value)) return undefined

  const id = value.id
  if (!isEligibleID(id)) return undefined
  return {
    profile: Object.freeze({ type: 'credential', id, method: 'oauth' }),
    activatable: false,
  }
}

function stableInventory(
  connections: readonly unknown[],
): readonly InventoryEntry[] | undefined {
  const entries: InventoryEntry[] = []
  const seen = new Set<string>()

  for (const connection of connections) {
    const entry = asInventoryEntry(connection)
    if (entry === undefined) continue
    if (seen.has(entry.profile.id)) return undefined
    seen.add(entry.profile.id)
    entries.push(entry)
  }

  return entries
}

function legacyInventory(
  connections: readonly unknown[],
): readonly InventoryEntry[] | undefined {
  const profiles = inventory(connections)
  if (profiles === undefined) return undefined
  return profiles.map((profile) => ({ profile, activatable: true }))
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
  accept?: (profile: Profile) => boolean,
): number | undefined {
  const position = order.indexOf(currentIndex)
  if (position < 0) return undefined

  for (let step = 1; step < order.length; step += 1) {
    const index = order[(position + step) % order.length]
    if (index === undefined) continue
    const candidate = profiles[index]
    if (candidate === undefined) continue
    if (excluded.has(candidate.id)) continue
    if (accept !== undefined && !accept(candidate)) continue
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

async function readActiveFor(
  port: Port,
  includeNeedsAuth: boolean,
): Promise<string | undefined> {
  try {
    const value: unknown = await port.active()
    if (includeNeedsAuth) {
      return asInventoryEntry(value)?.profile.id
    }
    return activeID(value)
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
 * Snapshot the hard-blocked credential ids still inside their block window,
 * dropping entries that have already expired.
 */
export function liveBlocked(gate: Gate, at: number): ReadonlySet<string> {
  const blocked = new Set<string>()
  const until = gate.blockedUntil
  if (until === undefined) return blocked
  for (const [id, expiry] of until) {
    if (!isFiniteNumber(expiry) || expiry <= at) {
      until.delete(id)
      continue
    }
    blocked.add(id)
  }
  return blocked
}

/** FNV-1a 32-bit hash of a text, used only for stable backoff jitter. */
function hashText(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * Deterministic 0..15% of `window`, derived from the credential id and the
 * failure count so the same failure always waits the same time.
 */
function backoffJitter(
  observedID: string,
  count: number,
  window: number,
): number {
  const spread = Math.floor(window * 0.15)
  if (spread <= 0) return 0
  return hashText(`${observedID}:${count}`) % (spread + 1)
}

/**
 * One exclusion window for the observed credential: the plain `base` while the
 * backoff patch is off, otherwise the base doubled per consecutive failure
 * (1x, 2x, 4x at most), capped at {@link BACKOFF_CAP_MS} and widened by a
 * deterministic jitter of at most 15%. The counter is only advanced on this
 * path, so a rejected rotation still leaves the gate unchanged.
 */
export function exclusionWindow(
  gate: Gate,
  observedID: string,
  base: number,
): number {
  if (!backoffEnabled()) return base
  if (gate.failureCounts === undefined) {
    gate.failureCounts = new Map<string, number>()
  }
  const counts = gate.failureCounts
  const count = (counts.get(observedID) ?? 0) + 1
  counts.set(observedID, count)
  const factor = Math.min(2 ** (count - 1), 4)
  const window = Math.min(base * factor, BACKOFF_CAP_MS)
  return window + backoffJitter(observedID, count, window)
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
 * Forget the current consecutive chain's traversal so the next quota failure
 * starts a fresh round. Only the successfully verified profile's own fixed
 * exclusion is cleared; every other unexpired exclusion stays in force.
 * Cooldown, epoch and the last activated id stay intact, and so do the hard
 * blocks in `blockedUntil` and the consecutive failure counters in
 * `failureCounts`: neither belongs to one chain.
 */
export function resetChain(gate: Gate): void {
  if (gate.lastActivatedID !== undefined) {
    gate.excludedUntil.delete(gate.lastActivatedID)
  }
  delete gate.chainExpiresAt
  delete gate.pendingAutoSwitch
  delete gate.verifiedTraversal
}

function cloneTrail(trail: TrailState): TrailState {
  return {
    expiresAt: trail.expiresAt,
    departed: trail.departed.map((departure) => ({
      id: departure.id,
      kind: departure.kind,
    })),
    attempted: [...trail.attempted],
    ...(trail.members !== undefined ? { members: [...trail.members] } : {}),
    ...(trail.current !== undefined ? { current: trail.current } : {}),
    ...(trail.exhausted === true ? { exhausted: true } : {}),
  }
}

function writeTrail(gate: Gate, trail: TrailState): void {
  gate.verifiedTraversal = {
    expiresAt: trail.expiresAt,
    departed: trail.departed.map((departure) => ({
      id: departure.id,
      kind: departure.kind,
    })),
    attempted: [...trail.attempted],
    ...(trail.members !== undefined ? { members: [...trail.members] } : {}),
    ...(trail.current !== undefined ? { current: trail.current } : {}),
    ...(trail.exhausted === true ? { exhausted: true } : {}),
  }
}

/**
 * Read and validate the shared traversal state without trusting module-local
 * classes, so separately loaded plugin modules share the same round.
 */
function readLiveTrail(gate: Gate, at: number): TrailState | undefined {
  const raw: unknown = gate.verifiedTraversal
  if (!isRecord(raw)) return undefined

  const expiresAt = raw.expiresAt
  if (!isFiniteNumber(expiresAt) || expiresAt <= at) return undefined
  if (
    isFiniteNumber(gate.chainExpiresAt) &&
    gate.chainExpiresAt !== expiresAt
  ) {
    return undefined
  }
  if (!isFiniteNumber(gate.chainExpiresAt) && raw.current !== undefined) {
    return undefined
  }

  const departedRaw: unknown = raw.departed
  const attemptedRaw: unknown = raw.attempted
  if (!Array.isArray(departedRaw) || !Array.isArray(attemptedRaw)) {
    return undefined
  }

  const departed: TrailState['departed'] = []
  const seen = new Set<string>()
  for (const item of departedRaw as readonly unknown[]) {
    if (!isRecord(item)) return undefined
    const id = item.id
    if (!isEligibleID(id)) return undefined
    if (seen.has(id)) return undefined
    const kind = item.kind
    if (kind !== 'quota' && kind !== 'account' && kind !== 'mixed') {
      return undefined
    }
    seen.add(id)
    departed.push({ id, kind })
  }

  const attempted: string[] = []
  const attemptedSeen = new Set<string>()
  for (const item of attemptedRaw as readonly unknown[]) {
    if (!isEligibleID(item)) return undefined
    if (attemptedSeen.has(item)) continue
    attemptedSeen.add(item)
    attempted.push(item)
  }

  const membersRaw: unknown = raw.members
  let members: string[] | undefined
  if (membersRaw !== undefined) {
    if (!Array.isArray(membersRaw)) return undefined
    members = []
    const memberSeen = new Set<string>()
    for (const item of membersRaw as readonly unknown[]) {
      if (!isEligibleID(item)) return undefined
      if (memberSeen.has(item)) return undefined
      memberSeen.add(item)
      members.push(item)
    }
  }

  const exhausted = raw.exhausted
  if (exhausted !== undefined && typeof exhausted !== 'boolean') {
    return undefined
  }
  const current = raw.current
  if (current !== undefined && !isEligibleID(current)) return undefined

  return {
    expiresAt,
    departed,
    attempted,
    ...(members !== undefined ? { members } : {}),
    ...(current !== undefined ? { current } : {}),
    ...(exhausted === true ? { exhausted: true } : {}),
  }
}

function readObservedTrail(
  gate: Gate,
  observedID: string,
  at: number,
): TrailState | undefined {
  const trail = readLiveTrail(gate, at)
  if (trail === undefined) return undefined
  if (trail.current !== undefined) {
    return trail.current === observedID ? trail : undefined
  }
  return chainHistoryLive(gate, observedID, at) ? trail : undefined
}

function addDeparture(
  trail: TrailState,
  id: string,
  kind: CauseKind,
): void {
  const existing = trail.departed.find((departure) => departure.id === id)
  if (existing !== undefined) {
    if (existing.kind !== kind) existing.kind = 'mixed'
    return
  }
  trail.departed.push({ id, kind })
}

function addAttempted(trail: TrailState, id: string): void {
  if (!trail.attempted.includes(id)) trail.attempted.push(id)
}

function memberIDs(entries: readonly InventoryEntry[]): string[] {
  const members: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (!entry.activatable) continue
    const id = entry.profile.id
    if (seen.has(id)) continue
    seen.add(id)
    members.push(id)
  }
  return members
}

function mergeMembers(
  trail: TrailState,
  entries: readonly InventoryEntry[],
): void {
  const members = trail.members ?? []
  const seen = new Set(members)
  for (const id of memberIDs(entries)) {
    if (seen.has(id)) continue
    seen.add(id)
    members.push(id)
  }
  trail.members = members
}

function baseTrail(
  gate: Gate,
  live: TrailState | undefined,
  at: number,
  entries: readonly InventoryEntry[],
): TrailState {
  if (live !== undefined) {
    const trail = cloneTrail(live)
    mergeMembers(trail, entries)
    return trail
  }
  const expiresAt =
    isFiniteNumber(gate.chainExpiresAt) && gate.chainExpiresAt > at
      ? gate.chainExpiresAt
      : at + CHAIN_TTL_MS
  return {
    expiresAt,
    departed: [],
    attempted: [],
    members: memberIDs(entries),
  }
}

function membershipExpanded(
  live: TrailState | undefined,
  trail: TrailState,
): boolean {
  if (live === undefined) return false
  const members = trail.members ?? []
  if (members.length === 0) return false
  const previous = new Set(live.members ?? [])
  return members.some((id) => !previous.has(id))
}

/**
 * Prove one complete round over the eligible inventory. Returns evidence only
 * when every eligible profile has a confirmed departure, ambiguity/unavailable
 * states were already rejected, and the live round has not reported yet.
 */
function provenExhaustion(
  gate: Gate,
  entries: readonly InventoryEntry[],
  live: TrailState | undefined,
  observedID: string,
  kind: CauseKind,
  at: number,
): { evidence?: ExhaustionEvidence; trail?: TrailState } | undefined {
  const trail = baseTrail(gate, live, at, entries)
  const expanded = membershipExpanded(live, trail)
  addDeparture(trail, observedID, kind)
  if (trail.exhausted === true) return undefined

  const covered = new Set(trail.departed.map((departure) => departure.id))
  covered.add(observedID)

  // Non-participating entries that are present in the inventory but not
  // activatable (for example needs_auth) are not candidates and never block a
  // proven round. A member that disappeared entirely from the inventory stays
  // in the universe so a shrunken round cannot close a full circle.
  const unavailable = new Set(
    entries
      .filter((entry) => !entry.activatable)
      .map((entry) => entry.profile.id),
  )
  const universe = (trail.members ?? memberIDs(entries)).filter(
    (id) => !unavailable.has(id),
  )
  if (universe.length === 0) return undefined
  if (!universe.every((id) => covered.has(id))) {
    return expanded ? { trail } : undefined
  }

  let quota = false
  let account = false
  for (const departure of trail.departed) {
    if (departure.kind === 'quota' || departure.kind === 'mixed') {
      quota = true
    }
    if (departure.kind === 'account' || departure.kind === 'mixed') {
      account = true
    }
  }
  const reason: ExhaustionEvidence['reason'] =
    quota && account ? 'mixed' : quota ? 'quota' : 'account'

  if (
    isFiniteNumber(gate.chainExpiresAt) &&
    gate.chainExpiresAt === trail.expiresAt
  ) {
    trail.current = observedID
  }
  trail.exhausted = true
  return {
    evidence: { profiles: universe.length, reason },
    trail,
  }
}

function noteFailedActivation(
  gate: Gate,
  trail: TrailState,
  id: string,
): void {
  if (gate.chainExpiresAt !== trail.expiresAt) return
  const next = cloneTrail(trail)
  addAttempted(next, id)
  writeTrail(gate, next)
}

function portIsCurrent(port: ManualPort): boolean {
  try {
    return port.current() === true
  } catch {
    return false
  }
}

/**
 * Optional authority predicate. Absent preserves the default allow behaviour;
 * a throwing or non-true result denies.
 */
function portAuthorized(port: Port): boolean {
  try {
    const check = port.authorized
    if (check === undefined) return true
    if (typeof check !== 'function') return false
    return check.call(port) === true
  } catch {
    return false
  }
}

/**
 * Optional candidate selectability predicate. Absent preserves the default
 * allow behaviour; a throwing or non-true result denies that credential.
 */
function portSelectable(port: Port, credentialID: string): boolean {
  try {
    const check = port.selectable
    if (check === undefined) return true
    if (typeof check !== 'function') return false
    return check.call(port, credentialID) === true
  } catch {
    return false
  }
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
async function rotateCore(
  failure: Failure,
  cause: RotationCause,
  port: Port,
  gate: Gate,
  now: () => number,
  stable: boolean,
): Promise<RotationResult> {
  const observedID = text(failure.observedCredentialID)
  if (!isEligibleID(observedID)) return stale('id')

  const startedAt = now()
  if (!isFresh(failure, startedAt)) return stale('fresh')
  if (!isFiniteNumber(failure.observedEpoch)) return stale('epoch-missing')
  if (failure.observedEpoch !== gate.epoch) return stale('epoch-moved')

  const stepID = failure.stepCredentialID
  if (stepID !== undefined && stepID !== observedID) return stale('step-id')

  if (gate.busy) return { outcome: 'busy' }
  gate.busy = true

  try {
    const at = now()
    if (cooldownBlocks(gate, observedID, at)) return { outcome: 'cooldown' }
    if (!isFresh(failure, at)) return stale('fresh-locked')
    if (gate.epoch !== failure.observedEpoch) return stale('epoch-locked')

    const active = await readActiveFor(port, stable)
    if (active === undefined) {
      return { outcome: 'unavailable', why: 'unavailable-active' }
    }
    if (active !== observedID) return stale('active-moved')

    const connections = await readConnections(port)
    if (connections === undefined) {
      return { outcome: 'unavailable', why: 'unavailable-connections' }
    }

    // One validated, duplicate-free inventory drives every lookup below.
    const entries = stable
      ? stableInventory(connections)
      : legacyInventory(connections)
    if (entries === undefined || entries.length === 0) {
      return { outcome: 'unavailable', why: 'unavailable-entries' }
    }
    const profiles = entries.map((entry) => entry.profile)

    const currentIndex = profiles.findIndex(
      (profile) => profile.id === observedID,
    )
    if (currentIndex < 0) {
      return { outcome: 'unavailable', why: 'unavailable-observed' }
    }
    const from = currentIndex + 1

    // The successor order is derived exactly once per rotation, immediately
    // after the observed position is known and before any further await, so
    // both candidate checks below walk the same permutation even if the port's
    // numbering changes meanwhile. A missing or malformed projection is
    // discarded inside `traversalOrder`, which then orders by credential id.
    const order = traversalOrder(profiles, (ids: readonly string[]) =>
      port.profileNumbers?.(ids),
    )

    const inactiveIDs = new Set<string>()
    if (stable) {
      for (const entry of entries) {
        if (!entry.activatable) inactiveIDs.add(entry.profile.id)
      }
    }

    const selectAt = (
      at: number,
    ): {
      chained: boolean
      nextAt: number | undefined
      trail: TrailState | undefined
    } => {
      // Candidate selection uses a temporary exclusion snapshot; the gate is
      // not mutated until every confirmable check has passed. Every live
      // fixed-window exclusion applies regardless of chain state: an expired
      // or unrelated chain does not shorten a profile's thirty-minute window.
      // Each exclusion keeps its own earliest expiry, so a repeat failure
      // cannot postpone a profile's return.
      const chained = isFiniteNumber(gate.chainExpiresAt)
      const excluded = new Set<string>()
      for (const id of liveExclusions(gate, at).keys()) excluded.add(id)
      excluded.add(observedID)
      // Hard-blocked credentials stay out of selection on every path, whether
      // or not a chain is live.
      for (const id of liveBlocked(gate, at)) excluded.add(id)
      const trail = stable
        ? readObservedTrail(gate, observedID, at)
        : undefined
      if (stable) {
        for (const id of inactiveIDs) excluded.add(id)
        if (trail !== undefined) {
          for (const departure of trail.departed) excluded.add(departure.id)
          for (const id of trail.attempted) excluded.add(id)
        }
      }
      return {
        chained,
        nextAt: nextIndex(profiles, currentIndex, excluded, order, (profile) =>
          portSelectable(port, profile.id),
        ),
        trail,
      }
    }

    const preliminaryAt = now()
    if (!isFresh(failure, preliminaryAt)) return stale('fresh-preliminary')
    if (gate.epoch !== failure.observedEpoch) return stale('epoch-preliminary')
    if (cooldownBlocks(gate, observedID, preliminaryAt)) {
      return { outcome: 'cooldown' }
    }
    const preliminary = selectAt(preliminaryAt)
    if (preliminary.nextAt === undefined) {
      if (!stable) {
        return { outcome: 'unavailable', from, why: 'unavailable-candidates' }
      }
      const recheckAt = now()
      if (!isFresh(failure, recheckAt)) return stale('recheck-fresh', { from })
      if (gate.epoch !== failure.observedEpoch) {
        return stale('recheck-epoch', { from })
      }
      if (cooldownBlocks(gate, observedID, recheckAt)) {
        return { outcome: 'cooldown', from }
      }
      const activeAgain = await readActiveFor(port, true)
      if (activeAgain === undefined) {
        return { outcome: 'unavailable', from, why: 'unavailable-recheck-active' }
      }
      if (activeAgain !== observedID) return stale('recheck-active', { from })
      const exhaustedAt = now()
      if (!isFresh(failure, exhaustedAt)) {
        return stale('exhausted-fresh', { from })
      }
      if (gate.epoch !== failure.observedEpoch) {
        return stale('exhausted-epoch', { from })
      }
      if (cooldownBlocks(gate, observedID, exhaustedAt)) {
        return { outcome: 'cooldown', from }
      }
      const live = readObservedTrail(gate, observedID, exhaustedAt)
      const proof = provenExhaustion(
        gate,
        entries,
        live,
        observedID,
        causeKind(cause),
        exhaustedAt,
      )
      if (proof !== undefined) {
        if (!portAuthorized(port)) {
          return {
            outcome: 'unavailable',
            from,
            why: 'unavailable-proof-unauthorized',
          }
        }
        if (proof.trail !== undefined) writeTrail(gate, proof.trail)
        if (proof.evidence !== undefined) {
          try {
            port.onExhausted?.(proof.evidence)
          } catch {
            // Reporting failure must not corrupt the rotation verdict.
          }
        }
      }
      return { outcome: 'unavailable', from, why: 'unavailable-candidates' }
    }
    const preliminaryTo = preliminary.nextAt + 1

    const recheckedAt = now()
    if (!isFresh(failure, recheckedAt)) {
      return stale('final-fresh', { from, to: preliminaryTo })
    }
    if (gate.epoch !== failure.observedEpoch) {
      return stale('final-epoch', { from, to: preliminaryTo })
    }
    if (cooldownBlocks(gate, observedID, recheckedAt)) {
      return { outcome: 'cooldown', from, to: preliminaryTo }
    }

    const confirmed = await readActiveFor(port, stable)
    if (confirmed === undefined) {
      return {
        outcome: 'unavailable',
        from,
        to: preliminaryTo,
        why: 'unavailable-confirm-active',
      }
    }
    if (confirmed !== observedID) {
      return stale('confirm-active', { from, to: preliminaryTo })
    }

    // Recompute against a fresh clock instant after the last await so the
    // snapshot cannot expire during the confirmation read, the cooldown is
    // anchored to the moment immediately before activation, and the final
    // candidate and chain state reflect anything that changed meanwhile. No
    // await occurs between this recomputation and the commit below.
    const activationAt = now()
    if (!isFresh(failure, activationAt)) {
      return stale('activation-fresh', { from, to: preliminaryTo })
    }
    if (gate.epoch !== failure.observedEpoch) {
      return stale('activation-epoch', { from, to: preliminaryTo })
    }
    if (cooldownBlocks(gate, observedID, activationAt)) {
      return { outcome: 'cooldown', from, to: preliminaryTo }
    }
    const final = selectAt(activationAt)
    if (preliminary.chained && !final.chained) {
      return stale('chain-dropped', { from, to: preliminaryTo })
    }
    if (final.nextAt === undefined) {
      return { outcome: 'unavailable', from, why: 'unavailable-candidates' }
    }
    const nextEntry = entries[final.nextAt]
    if (nextEntry === undefined || !nextEntry.activatable) {
      return { outcome: 'unavailable', from, why: 'unavailable-entry' }
    }
    const next = nextEntry.profile
    const to = final.nextAt + 1

    if (!portAuthorized(port)) {
      return { outcome: 'unavailable', from, to, why: 'unavailable-unauthorized' }
    }

    // Single commit on the final clock instant, immediately before activation:
    // no earlier return can have left a stale exclusion or reserved cooldown.
    const chainUntil = activationAt + CHAIN_TTL_MS
    // Never clear unexpired exclusions when a new chain or traversal starts;
    // only windows that already closed are pruned. With the patches off the
    // window is exactly `EXCLUSION_MS`; with them on it follows
    // `rotationExclusionBaseMS()` plus the optional backoff multiplier.
    pruneExclusions(gate, activationAt)
    // An open window is never extended: the earliest expiry of the same
    // credential wins, so a repeated failure cannot postpone its return.
    const expiry =
      activationAt +
      exclusionWindow(gate, observedID, rotationExclusionBaseMS())
    const existing = gate.excludedUntil.get(observedID)
    gate.excludedUntil.set(observedID, Math.min(existing ?? Infinity, expiry))
    gate.cooldownUntil = activationAt + SWITCH_COOLDOWN_MS
    gate.chainExpiresAt = chainUntil
    gate.lastActivatedID = undefined
    invalidate(gate)
    const committedEpoch = gate.epoch

    let trail: TrailState | undefined
    if (stable) {
      trail = baseTrail(gate, final.trail, activationAt, entries)
      addDeparture(trail, observedID, causeKind(cause))
      trail.expiresAt = chainUntil
      trail.current = observedID
      writeTrail(gate, trail)
    }

    try {
      await port.activate(next.id)
    } catch {
      if (trail !== undefined) noteFailedActivation(gate, trail, next.id)
      return { outcome: 'failed', from, to }
    }
    if (gate.epoch !== committedEpoch) {
      if (trail !== undefined) noteFailedActivation(gate, trail, next.id)
      return stale('post-activate-epoch', { from, to })
    }

    const after = await readActive(port)
    if (gate.epoch !== committedEpoch) {
      if (trail !== undefined) noteFailedActivation(gate, trail, next.id)
      return stale('post-read-epoch', { from, to })
    }
    if (after === undefined) {
      if (trail !== undefined) noteFailedActivation(gate, trail, next.id)
      return { outcome: 'failed', from, to }
    }

    // Verified only from the post-activation active read: the ordinal actually
    // observed, which is reported even on a mismatch and omitted when the read
    // does not identify an inventory entry.
    const verifiedAt = profiles.findIndex((profile) => profile.id === after)
    if (after !== next.id) {
      if (trail !== undefined) noteFailedActivation(gate, trail, next.id)
      return verifiedAt < 0
        ? { outcome: 'failed', from, to }
        : { outcome: 'failed', from, to, verified: verifiedAt + 1 }
    }
    gate.lastActivatedID = next.id
    if (trail !== undefined && gate.chainExpiresAt === trail.expiresAt) {
      trail.current = next.id
      writeTrail(gate, trail)
    }
    return { outcome: 'activated', from, to, verified: verifiedAt + 1 }
  } catch {
    return { outcome: 'failed' }
  } finally {
    gate.busy = false
  }
}

/**
 * Run one confirmed failure lap for any rotation cause.
 *
 * The classification is untrusted until revalidated against its exact failure
 * type. Quota and account causes share one traversal with stable membership,
 * reserving at most one activation and reporting a proven full lap once.
 */
export async function rotateConfirmed(
  confirmed: ConfirmedFailure,
  port: Port,
  gate: Gate,
  now: () => number = Date.now,
): Promise<RotationResult> {
  const valid = validateConfirmed(confirmed)
  if (valid === undefined) return { outcome: 'ignored' }
  return rotateCore(valid.failure, valid.cause, port, gate, now, true)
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
  const cause: RotationCause =
    failure.type === 'provider.chatgpt-workspace-limit'
      ? 'workspace-quota'
      : 'quota'
  return rotateCore(failure, cause, port, gate, now, false)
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

function numberedEntries(
  entries: readonly InventoryEntry[],
  port: ManualPort,
): Map<number, InventoryEntry> | undefined {
  const ids = entries.map((entry) => entry.profile.id)
  let projected: unknown
  try {
    projected = port.profileNumbers(ids)
  } catch {
    return undefined
  }
  if (!Array.isArray(projected) || projected.length !== entries.length) {
    return undefined
  }
  const byNumber = new Map<number, InventoryEntry>()
  for (let index = 0; index < projected.length; index += 1) {
    const value: unknown = projected[index]
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      return undefined
    }
    if (byNumber.has(value)) return undefined
    const entry = entries[index]
    if (entry === undefined) return undefined
    byNumber.set(value, entry)
  }
  return byNumber
}

/**
 * Next selectable numbered entry circularly after the active number, skipping
 * the active profile, unavailable entries, live exclusions and flagged ids.
 */
function nextNumberedEntry(
  byNumber: ReadonlyMap<number, InventoryEntry>,
  activeNumber: number,
  activeID: string,
  gate: Gate,
  port: ManualPort,
  at: number,
): { number: number; entry: InventoryEntry } | undefined {
  const ordered = [...byNumber.entries()].sort(
    (left, right) => left[0] - right[0],
  )
  const position = ordered.findIndex(([number]) => number === activeNumber)
  if (position < 0) return undefined
  const excluded = liveExclusions(gate, at)

  for (let step = 1; step < ordered.length; step += 1) {
    const item = ordered[(position + step) % ordered.length]
    if (item === undefined) continue
    const [number, entry] = item
    const id = entry.profile.id
    if (number === activeNumber || id === activeID) continue
    if (!entry.activatable) continue
    if (excluded.has(id)) continue
    if (!portSelectable(port, id)) continue
    return { number, entry }
  }
  return undefined
}

/**
 * Shared manual/next activation core with the single gate busy lock.
 *
 * A manual selection names its target; a next selection walks the stable
 * profile numbers circularly from the expected active profile. Every rejection
 * leaves the gate unchanged; the single activation happens only after owner,
 * epoch, barrier, active identity and authority are revalidated synchronously
 * after the final await, and the epoch and active profile are verified again
 * after activation.
 */
async function activateManualCore(
  selection: ManualSelection | NextSelection,
  port: ManualPort,
  gate: Gate,
  now: () => number,
): Promise<NextResult> {
  if (!isRecord(selection)) return stale('selection')
  const record = selection as unknown as Readonly<Record<string, unknown>>
  const expectedActiveNumber = record.expectedActiveNumber
  const expectedEpoch = record.expectedEpoch
  if (
    typeof expectedActiveNumber !== 'number' ||
    !Number.isSafeInteger(expectedActiveNumber) ||
    expectedActiveNumber <= 0 ||
    typeof expectedEpoch !== 'number' ||
    !Number.isSafeInteger(expectedEpoch) ||
    expectedEpoch < 0
  ) {
    return stale('selection-expected')
  }
  const manual = 'targetNumber' in record
  let targetNumber = 0
  if (manual) {
    const value = record.targetNumber
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      return stale('selection-target')
    }
    targetNumber = value
  }
  if (gate.busy) return { outcome: 'busy' }
  gate.busy = true

  try {
    if (gate.epoch !== expectedEpoch) return stale('expected-epoch')
    if (gate.historicalCheck !== undefined) return stale('historical')

    const connections = await readConnections(port)
    if (connections === undefined) return { outcome: 'unavailable' }
    const entries = stableInventory(connections)
    if (entries === undefined || entries.length === 0) {
      return { outcome: 'unavailable' }
    }

    const byNumber = numberedEntries(entries, port)
    if (byNumber === undefined) return { outcome: 'unavailable' }

    const expectedEntry = byNumber.get(expectedActiveNumber)
    if (expectedEntry === undefined) return stale('expected-entry')
    const expectedActiveID = expectedEntry.profile.id

    let targetEntry: InventoryEntry | undefined
    let to = targetNumber
    if (manual) {
      targetEntry = byNumber.get(targetNumber)
      if (targetEntry === undefined) return { outcome: 'unavailable' }
    }

    const active = manual
      ? await readActive(port)
      : await readActiveFor(port, true)
    if (active === undefined) return { outcome: 'unavailable' }
    if (active !== expectedActiveID) return stale('active-moved')

    if (manual) {
      if (targetEntry === undefined) return { outcome: 'unavailable' }
      if (targetEntry.profile.id === active) {
        return { outcome: 'already-active' }
      }
      if (!targetEntry.activatable) return { outcome: 'unavailable' }
      if (!portSelectable(port, targetEntry.profile.id)) {
        return { outcome: 'unavailable' }
      }
      if (!portIsCurrent(port)) return stale('owner-moved')
    } else {
      const chosen = nextNumberedEntry(
        byNumber,
        expectedActiveNumber,
        active,
        gate,
        port,
        now(),
      )
      if (chosen === undefined) return { outcome: 'no-candidate' }
      targetEntry = chosen.entry
      to = chosen.number
    }

    const targetID = targetEntry.profile.id

    // Final await, then synchronously revalidate owner, epoch, barrier, active
    // identity and authority with no await before invalidation and the single
    // activation.
    const activeAgain = manual
      ? await readActive(port)
      : await readActiveFor(port, true)
    if (!portIsCurrent(port)) return stale('owner-moved-final')
    if (gate.epoch !== expectedEpoch) return stale('expected-epoch-final')
    if (gate.historicalCheck !== undefined) return stale('historical-final')
    if (activeAgain === undefined) return { outcome: 'unavailable' }
    if (activeAgain !== expectedActiveID) return stale('active-moved-final')
    if (!portAuthorized(port)) return stale('owner-unauthorized')

    invalidate(gate)
    const committedEpoch = gate.epoch
    const from = expectedActiveNumber
    try {
      await port.activate(targetID)
    } catch {
      return { outcome: 'failed', from, to }
    }
    if (gate.epoch !== committedEpoch) {
      return stale('post-activate-epoch', { from, to })
    }

    const after = await readActive(port)
    if (gate.epoch !== committedEpoch) {
      return stale('post-read-epoch', { from, to })
    }
    if (after === undefined || after !== targetID) {
      return { outcome: 'failed', from, to }
    }
    if (!portIsCurrent(port)) {
      return { outcome: 'failed', from, to }
    }
    gate.lastActivatedID = targetID
    resetChain(gate)
    return { outcome: 'activated', from, to }
  } catch {
    return { outcome: 'failed' }
  } finally {
    gate.busy = false
  }
}

/**
 * Manually switch to a numbered profile through the shared gate lock.
 *
 * Every rejection leaves the gate unchanged; the single activation happens
 * only after identity, barrier, epoch and owner rechecks, and the chain is
 * reset only after the post-activation read verifies the target.
 */
export async function activateManual(
  selection: ManualSelection,
  port: ManualPort,
  gate: Gate,
): Promise<ManualResult> {
  if (!isRecord(selection) || !('targetNumber' in selection)) {
    return stale('selection-invalid')
  }
  const result = await activateManualCore(selection, port, gate, Date.now)
  return result.outcome === 'no-candidate'
    ? { outcome: 'unavailable' }
    : result
}

/**
 * Switch to the next selectable numbered profile circularly after the expected
 * active profile, sharing the manual activation lock and commit path.
 */
export async function activateNext(
  selection: NextSelection,
  port: ManualPort,
  gate: Gate,
  now: () => number = Date.now,
): Promise<NextResult> {
  if (isRecord(selection) && 'targetNumber' in selection) {
    return stale('target-missing')
  }
  return activateManualCore(selection, port, gate, now)
}
