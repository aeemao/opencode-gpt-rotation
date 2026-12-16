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

/** How long a credential stays out of the successor pool. */
export const EXCLUSION_MS = 1_800_000

/**
 * How long one consecutive failover chain remembers its attempted credentials.
 * After this bound a new chain starts with the full eligible inventory again.
 */
export const CHAIN_TTL_MS = SNAPSHOT_TTL_MS

/** Provider whose usage-limit failures are eligible for rotation. */
const OPENAI_PROVIDER = 'openai'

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
 * Forget the current consecutive chain's failed credentials so the next quota
 * failure starts again from every eligible profile. Cooldown, epoch and the
 * last activated id stay intact.
 */
export function resetChain(gate: Gate): void {
  gate.excludedUntil.clear()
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
      const excluded = new Set<string>()
      if (continuing) {
        if (chained) {
          for (const id of gate.excludedUntil.keys()) excluded.add(id)
        } else {
          for (const id of liveExclusions(gate, at).keys()) excluded.add(id)
        }
      }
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
    const chainUntil = activationAt + CHAIN_TTL_MS
    if (!final.continuing) gate.excludedUntil.clear()
    if (final.chained) {
      if (final.continuing) {
        for (const id of gate.excludedUntil.keys()) {
          gate.excludedUntil.set(id, chainUntil)
        }
      }
      gate.excludedUntil.set(observedID, chainUntil)
    } else {
      pruneExclusions(gate, activationAt)
      gate.excludedUntil.set(observedID, activationAt + EXCLUSION_MS)
    }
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
