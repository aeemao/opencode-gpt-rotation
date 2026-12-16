/**
 * opencode-gpt-rotation plugin.
 *
 * Observes primary OpenAI model requests and session step events without
 * reading request/response bodies or credentials directly, and delegates any
 * explicit usage-limit rotation to the pure policy in ./policy.ts.
 */
import { Plugin } from '@opencode/plugin'
import {
  asProfile,
  CODEX_POOL_ID,
  invalidate,
  isExplicitQuota,
  readActive,
  resetChain,
  rotateDetailed,
  SNAPSHOT_TTL_MS,
  SWITCH_COOLDOWN_MS,
  type Failure,
  type Gate,
  type Port,
} from './policy.ts'
import {
  localReporter,
  type RecoveryEvidence,
  type RecoveryReason,
} from './reporting.ts'
import { localUsage } from './usage.ts'
import {
  GOAL_SETTLE_MS,
  RECOVERY_TEXT,
  RECOVERY_TIMEOUT_MS,
  buildRecoveryAdmission,
  decideRecovery,
  goalRecoveryKey,
  recoveryKey,
  sameModel,
  type RecoveryCandidate,
  type RecoveryMessage,
  type RecoverySnapshot,
} from './continuation.ts'
import {
  authGuardEnabled,
  backoffEnabled,
  codexPoolEnabled,
  fallbackRotationEnabled,
  poolScopeRecoveryEnabled,
  preferTokenSharingEnabled,
  syntheticUserEnabled,
} from './flags.ts'
import {
  blockAuthCredential,
  loadBlockedAuth,
  unblockAuthCredential,
} from './guard.ts'

const GATE_KEY = Symbol.for('openai-oauth-rotation.v2')
const OPENAI = 'openai'
const MAX_SESSIONS = 256
const MAX_RETIRED_SESSIONS = 256
const MAX_RETIRED_STEP_IDS = 256
const MAX_SESSION_REQUESTS = 256
const MAX_SESSION_STEPS = 256
const MAX_RETRY_MARKERS = 256
const MAX_DEFERRED_QUOTA = 256
const MAX_GOALS = 256
const MAX_RECOVERY_CLAIMS = 2048
const RECOVERY_CLAIM_TTL_MS = 10 * 60_000
/** Longer settle for the Codex pool: the host reloads the provider after activation. */
const CODEX_POOL_SETTLE_MS = 2000
/** Transient provider-scope error produced while that reload is still running. */
const POOL_SCOPE_AUTH_TYPE = 'provider.auth'
const POOL_SCOPE_SCOPE_MARKER = 'api.responses.write'
const AUTO_SWITCH_TTL_MS = 30_000
/** Synthetic failure type dispatched after the host reported a revoked sign-in. */
const AUTH_REVOKED_TYPE = 'provider.auth-revoked'
/** Host message that identifies an expired or revoked OpenAI sign-in. */
const AUTH_REVOKED_MARKER = /sign-in has expired or was revoked|Connect again/i
/** Placeholder window for a blocked credential: only a fresh sign-in clears it. */
const BLOCKED_FAR_FUTURE_MS = 365 * 24 * 60 * 60 * 1000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** Best-effort message of a provider error object, including one nesting level. */
function errorText(value: Record<string, unknown>): string {
  const direct = text(value.message)
  if (direct.length > 0) return direct
  for (const key of ['data', 'payload', 'error']) {
    const nested = value[key]
    if (isRecord(nested)) {
      const message = text(nested.message)
      if (message.length > 0) return message
    }
  }
  return ''
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

/**
 * Minimum delay between the observed failure and the first continuation check.
 * The Codex pool needs a longer window because activating it makes OpenCode
 * reload the `oc-codex-multi-auth` provider asynchronously.
 */
function settleMS(targetConnectionID: string): number {
  if (!poolScopeRecoveryEnabled()) return GOAL_SETTLE_MS
  return targetConnectionID === CODEX_POOL_ID
    ? CODEX_POOL_SETTLE_MS
    : GOAL_SETTLE_MS
}

function sharedGate(): Gate {
  const existing = Reflect.get(globalThis, GATE_KEY)
  if (
    isRecord(existing) &&
    typeof existing.busy === 'boolean' &&
    typeof existing.epoch === 'number' &&
    Number.isFinite(existing.epoch) &&
    typeof existing.cooldownUntil === 'number' &&
    Number.isFinite(existing.cooldownUntil) &&
    existing.excludedUntil instanceof Map &&
    (existing.chainExpiresAt === undefined ||
      (typeof existing.chainExpiresAt === 'number' &&
        Number.isFinite(existing.chainExpiresAt)))
  ) {
    const gate = existing as unknown as Gate
    // Legacy gates without chain metadata only carry the old global
    // exclusions; drop them so the first new chain starts with all profiles.
    if (existing.chainExpiresAt === undefined) gate.excludedUntil.clear()
    // Gates created before the anti-abuse maps existed get fresh, empty ones:
    // the shared object is upgraded in place instead of being replaced.
    if (!(gate.blockedUntil instanceof Map)) {
      gate.blockedUntil = new Map<string, number>()
    }
    if (!(gate.failureCounts instanceof Map)) {
      gate.failureCounts = new Map<string, number>()
    }
    return gate
  }

  const gate: Gate = {
    busy: false,
    epoch: 0,
    cooldownUntil: 0,
    excludedUntil: new Map<string, number>(),
    blockedUntil: new Map<string, number>(),
    failureCounts: new Map<string, number>(),
  }
  Reflect.set(globalThis, GATE_KEY, gate)
  return gate
}

type RequestRecord = {
  id: number
  sessionID: string
  agent: string
  providerID: string
  modelID: string
  observedEpoch: number
  observedAt: number
  credentialState: 'pending' | 'ready'
  observedCredentialID?: string
  stepID?: string
  terminal: boolean
}

type StepRecord = {
  assistantMessageID: string
  agent: string
  providerID: string
  modelID: string
  variant?: string
  credentialID?: string
  request?: RequestRecord
  terminal: boolean
  consumed: boolean
}

type SessionRecord = {
  updatedAt: number
  requests: RequestRecord[]
  steps: Map<string, StepRecord>
  ambiguous: boolean
}

type RetryMarker = {
  sessionID: string
  assistantMessageID: string
  attempt: number
  epoch: number
  at: number
  expiresAt: number
  requestID: number
}

type RetryAttempt = {
  attempt: number
  expiresAt: number
}

type DeferredQuota = {
  requestID: number
  sessionID: string
  assistantMessageID: string
  errorType: string
  tokens: unknown
  failureAt: number
  expiresAt: number
}

type UsageCohort = {
  credentialID?: string
  conflict: boolean
  incomplete: boolean
}

type Retirement = {
  expiresAt: number
  stepIDs: Set<string>
  uncertain: boolean
}

type Report =
  | { reason: 'quota'; result: Awaited<ReturnType<typeof rotateDetailed>> }
  | RecoveryEvidence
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
    }

type GoalRecord = {
  id: string
  status: 'active' | 'paused' | 'complete'
  updatedAt: number
  failureRelated: boolean
}

type RecoverySeedBase = {
  sessionID: string
  assistantMessageID: string
  agent: string
  model: RecoveryCandidate['model']
  goalExpectedID?: string
  goalOtherMark?: number
  activityMark: number
}

type RecoverySeed = RecoverySeedBase & {
  targetConnectionID: string
  failureAt: number
  deadline: number
}

type PendingRecovery = {
  seed: RecoverySeed
  timer?: ReturnType<typeof setTimeout>
  checking: boolean
  recheck: boolean
  kick?: ReturnType<typeof setTimeout>
  sawGoal: boolean
  activity: number
  wait?: 'waiting-idle' | 'waiting-goal'
  recheckAt?: number
  recheckStep: number
}

type Inspection = {
  snapshot: RecoverySnapshot
  candidate: RecoveryCandidate
}

export default Plugin.define({
  id: 'opencode-gpt-rotation',
  async setup(ctx) {
    const gate = sharedGate()
    if (authGuardEnabled()) {
      // Restore the ids whose sign-in was revoked before a previous reload.
      try {
        const blocked = await loadBlockedAuth()
        const until = Date.now() + BLOCKED_FAR_FUTURE_MS
        for (const id of blocked) gate.blockedUntil!.set(id, until)
      } catch {
        // Guard state is best-effort; an unreadable file never breaks setup.
      }
    }
    let disabled = false
    let usage: ReturnType<typeof localUsage> | undefined
    try {
      usage = localUsage()
    } catch {
      usage = undefined
    }

    // The Codex plugin owns a whole pool behind a few host OAuth credentials.
    // Every such credential is one logical `codex-pool` profile; each
    // token-sharing credential stays a separate logical profile.
    const CODEX_METHOD_IDS: ReadonlySet<string> = new Set([
      'chatgpt-browser',
      'chatgpt-headless',
    ])
    const TOKEN_SHARING_METHOD_ID = 'chatgpt-token-sharing'
    const codexCredentialIDs = new Set<string>()
    const methodKindCache = new Map<
      string,
      'codex' | 'token-sharing' | 'other'
    >()
    let codexRepresentativeID: string | undefined
    let codexInventoryAt = 0
    /** A codex representative older than this is refreshed before activation. */
    const CODEX_INVENTORY_TTL_MS = 60_000

    const isCodexMethodID = (value: unknown): boolean =>
      typeof value === 'string' &&
      (value.startsWith('codex-multi-') || CODEX_METHOD_IDS.has(value))

    const isTokenSharingMethodID = (value: unknown): boolean =>
      value === TOKEN_SHARING_METHOD_ID

    const connectionAPI = ctx.integration.connection as unknown as {
      resolve?: (connection: unknown) => unknown
    }

    const resolveCredentialMethodID = async (
      connection: unknown,
    ): Promise<string | undefined> => {
      try {
        const resolve = connectionAPI.resolve
        if (typeof resolve !== 'function') return undefined
        const value: unknown = await resolve.call(connectionAPI, connection)
        if (!isRecord(value)) return undefined
        const methodID = value.methodID
        return typeof methodID === 'string' && methodID.length > 0
          ? methodID
          : undefined
      } catch {
        return undefined
      }
    }

    const oauthCredentialID = (value: unknown): string | undefined => {
      if (!isRecord(value)) return undefined
      if (value.type !== 'credential') return undefined
      if (value.method !== 'oauth') return undefined
      const id = text(value.id)
      return id.length === 0 ? undefined : id
    }

    // Resolve the method kind once per credential id: accounts never move
    // between methods, so the mapping stays valid for the session.
    const methodKind = async (
      connection: unknown,
      id: string,
    ): Promise<'codex' | 'token-sharing' | 'other' | undefined> => {
      const cached = methodKindCache.get(id)
      if (cached !== undefined) return cached
      const methodID = await resolveCredentialMethodID(connection)
      if (methodID === undefined) return undefined
      const kind: 'codex' | 'token-sharing' | 'other' = isCodexMethodID(
        methodID,
      )
        ? 'codex'
        : isTokenSharingMethodID(methodID)
          ? 'token-sharing'
          : 'other'
      methodKindCache.set(id, kind)
      return kind
    }

    const readIntegrationConnections = async (): Promise<readonly unknown[]> => {
      const result: unknown = await ctx.integration.get({
        integrationID: 'openai',
      })
      if (!isRecord(result)) {
        throw new Error('Invalid integration response')
      }
      const value =
        'connections' in result
          ? result.connections
          : isRecord(result.data)
            ? result.data.connections
            : undefined
      if (!Array.isArray(value)) {
        throw new Error('Invalid integration connections')
      }
      return value
    }

    // Token-sharing profiles in OpenCode order, then the single synthetic
    // Codex pool profile, so circular rotation reaches the other mode last.
    const buildInventory = async (): Promise<readonly unknown[]> => {
      const connections = await readIntegrationConnections()
      // Pool patch off: every host credential stays its own profile, as
      // upstream, and no pool cache is populated.
      if (!codexPoolEnabled()) return connections
      const logical: unknown[] = []
      const foundCodexIDs = new Set<string>()
      let representativeID: string | undefined

      for (const connection of connections) {
        const id = oauthCredentialID(connection)
        if (id === undefined) continue
        const kind = await methodKind(connection, id)
        if (kind === undefined) continue
        if (kind === 'codex') {
          foundCodexIDs.add(id)
          if (representativeID === undefined) representativeID = id
          continue
        }
        if (kind !== 'token-sharing') continue
        // Reuse the policy profile shape so status-flagged (re-login) rows stay
        // out of the candidate inventory, as before.
        const profile = asProfile(connection)
        if (profile === undefined) continue
        logical.push(profile)
      }

      codexCredentialIDs.clear()
      for (const id of foundCodexIDs) codexCredentialIDs.add(id)
      codexRepresentativeID = representativeID
      codexInventoryAt = Date.now()
      if (representativeID !== undefined) {
        logical.push({
          type: 'credential',
          id: CODEX_POOL_ID,
          method: 'oauth',
        })
      }
      return logical
    }

    const activateCodexPool = async (): Promise<void> => {
      const stale =
        codexRepresentativeID === undefined ||
        Date.now() - codexInventoryAt > CODEX_INVENTORY_TTL_MS
      if (stale) {
        // Missing or stale representative: refresh from the host and take the
        // first Codex credential in the order OpenCode returns.
        try {
          await buildInventory()
        } catch {
          // Keep the previous representative, if any.
        }
      }
      const actual = codexRepresentativeID
      if (actual === undefined) {
        throw new Error('Codex pool credential is unavailable')
      }
      try {
        await ctx.credential.activate({ credentialID: actual })
        return
      } catch (error) {
        // The representative may have been removed since the last refresh.
        try {
          await buildInventory()
        } catch {
          throw error
        }
        const refreshed = codexRepresentativeID
        if (refreshed === undefined || refreshed === actual) throw error
        await ctx.credential.activate({ credentialID: refreshed })
      }
    }

    const port: Port = {
      active: async () => {
        const active: unknown =
          await ctx.integration.connection.active('openai')
        // Pool patch off: the raw active connection is reported as upstream.
        if (!codexPoolEnabled()) return active
        const id = oauthCredentialID(active)
        if (id === undefined) return active
        // A status-flagged active credential is never a usable profile.
        if (isRecord(active) && active.status !== undefined) return active

        if (codexCredentialIDs.has(id)) {
          return { type: 'credential', id: CODEX_POOL_ID, method: 'oauth' }
        }
        const kind = await methodKind(active, id)
        if (kind === 'codex') {
          codexCredentialIDs.add(id)
          if (codexRepresentativeID === undefined) {
            codexRepresentativeID = id
          }
          return { type: 'credential', id: CODEX_POOL_ID, method: 'oauth' }
        }
        return active
      },
      connections: () =>
        codexPoolEnabled() ? buildInventory() : readIntegrationConnections(),
      activate: async (credentialID) => {
        // Pool patch off: activate the actual id directly, as upstream.
        if (!codexPoolEnabled() || credentialID !== CODEX_POOL_ID) {
          await ctx.credential.activate({ credentialID })
          return
        }
        await activateCodexPool()
      },
    }

    const sessions = new Map<string, SessionRecord>()
    const retired = new Map<string, Retirement>()
    const usageCohorts = new WeakMap<SessionRecord, UsageCohort>()
    const retryMarkers = new Map<string, RetryMarker>()
    const retryAttempts = new Map<string, RetryAttempt>()
    const deferredQuotas = new Map<string, DeferredQuota>()
    let nextRequestID = 1
    let globalQuarantineUntil = 0
    /** Last automatic return to token-sharing; throttles repeated activations. */
    let lastPreferReturnAt = 0
    const reporter = localReporter()

    const retryKey = (sessionID: string, assistantMessageID: string): string =>
      `${sessionID}\u0000${assistantMessageID}`

    const deferredKey = (
      sessionID: string,
      assistantMessageID: string,
    ): string => `${sessionID}\u0000${assistantMessageID}`

    const pruneDeferredQuotas = (now: number): void => {
      for (const [key, entry] of deferredQuotas) {
        if (now > entry.expiresAt) deferredQuotas.delete(key)
      }
    }

    const clearDeferredQuota = (
      sessionID: string,
      assistantMessageID: string,
    ): void => {
      deferredQuotas.delete(deferredKey(sessionID, assistantMessageID))
    }

    const clearSessionDeferredQuotas = (sessionID: string): void => {
      const prefix = `${sessionID}\u0000`
      for (const key of deferredQuotas.keys()) {
        if (key.startsWith(prefix)) deferredQuotas.delete(key)
      }
    }

    const clearAllDeferredQuotas = (): void => {
      deferredQuotas.clear()
    }

    const storeDeferredQuota = (entry: DeferredQuota, now: number): void => {
      pruneDeferredQuotas(now)
      const key = deferredKey(entry.sessionID, entry.assistantMessageID)
      if (
        !deferredQuotas.has(key) &&
        deferredQuotas.size >= MAX_DEFERRED_QUOTA
      ) {
        const oldest = deferredQuotas.keys().next().value
        if (oldest !== undefined) deferredQuotas.delete(oldest)
      }
      deferredQuotas.set(key, entry)
    }

    const takeDeferredQuota = (
      sessionID: string,
      assistantMessageID: string,
      requestID: number,
      now: number,
    ): DeferredQuota | undefined => {
      pruneDeferredQuotas(now)
      const key = deferredKey(sessionID, assistantMessageID)
      const entry = deferredQuotas.get(key)
      if (entry === undefined) return undefined
      deferredQuotas.delete(key)
      if (now > entry.expiresAt) return undefined
      if (entry.requestID !== requestID) return undefined
      return entry
    }

    const pruneRetryState = (now: number): void => {
      for (const [key, marker] of retryMarkers) {
        if (now > marker.expiresAt) retryMarkers.delete(key)
      }
      for (const [key, attempt] of retryAttempts) {
        if (now > attempt.expiresAt) retryAttempts.delete(key)
      }
    }

    const clearRetryMarker = (
      sessionID: string,
      assistantMessageID: string,
    ): void => {
      const key = retryKey(sessionID, assistantMessageID)
      retryMarkers.delete(key)
      retryAttempts.delete(key)
    }

    const clearSessionRetryState = (sessionID: string): void => {
      const prefix = `${sessionID}\u0000`
      for (const key of retryMarkers.keys()) {
        if (key.startsWith(prefix)) retryMarkers.delete(key)
      }
      for (const key of retryAttempts.keys()) {
        if (key.startsWith(prefix)) retryAttempts.delete(key)
      }
    }

    const clearAllRetryState = (): void => {
      retryMarkers.clear()
      retryAttempts.clear()
    }

    const storeRetryState = (
      key: string,
      marker: RetryMarker,
      now: number,
    ): void => {
      pruneRetryState(now)
      if (
        !retryMarkers.has(key) &&
        retryMarkers.size >= MAX_RETRY_MARKERS
      ) {
        const oldest = retryMarkers.keys().next().value
        if (oldest !== undefined) {
          retryMarkers.delete(oldest)
          retryAttempts.delete(oldest)
        }
      }
      if (
        !retryAttempts.has(key) &&
        retryAttempts.size >= MAX_RETRY_MARKERS
      ) {
        const oldest = retryAttempts.keys().next().value
        if (oldest !== undefined) {
          retryMarkers.delete(oldest)
          retryAttempts.delete(oldest)
        }
      }
      retryMarkers.set(key, marker)
      retryAttempts.set(key, {
        attempt: marker.attempt,
        expiresAt: marker.expiresAt,
      })
    }

    const emit = (report: Report): void => {
      try {
        const pending = reporter(report)
        if (isThenable(pending)) void Promise.resolve(pending).catch(() => {})
      } catch {
        // Reporting is best-effort and must not block handling.
      }
    }

    const observeInventory = (
      ids: readonly string[],
      active: string | null,
    ): void => {
      try {
        usage?.inventory(ids, active)
      } catch {
        // Usage observation is best-effort and must not affect rotation.
      }
    }

    const observeTerminal = (
      sessionID: string,
      assistantMessageID: string,
      credentialID: string | undefined,
      failed: boolean,
      tokens: unknown,
    ): void => {
      try {
        usage?.terminal(
          sessionID,
          assistantMessageID,
          credentialID,
          failed,
          tokens,
        )
      } catch {
        // Usage observation is best-effort and must not affect rotation.
      }
    }

    const observeSwitched = (credentialID: string | null): void => {
      try {
        usage?.switched(credentialID)
      } catch {
        // Usage observation is best-effort and must not affect rotation.
      }
    }

    const observeBeginAuto = (from: string, to: string): number | undefined => {
      if (usage === undefined) return undefined
      try {
        const attempt = usage.beginAuto(from, to)
        return typeof attempt === 'number' ? attempt : undefined
      } catch {
        return undefined
      }
    }

    const observeFinishAuto = (attempt: number, verified: boolean): void => {
      try {
        usage?.finishAuto(attempt, verified)
      } catch {
        // Usage observation is best-effort and must not affect rotation.
      }
    }

    const goals = new Map<string, GoalRecord>()
    const goalWatermarks = new Map<string, number>()
    const goalOtherEvents = new Map<string, number>()
    const pendingRecoveries = new Map<string, PendingRecovery>()
    const recoveryClaims = new Map<string, number>()
    const activity = new Map<string, number>()
    const RECOVERY_RECHECK_MS: readonly number[] = [250, 500, 1000]

    const reportRecovery = (code: RecoveryReason): void => {
      emit({ reason: 'recovery', code })
    }

    const claimRecovery = (key: string): boolean => {
      const now = Date.now()
      for (const [claim, expiresAt] of recoveryClaims) {
        if (expiresAt <= now) recoveryClaims.delete(claim)
      }
      if (recoveryClaims.has(key)) return false
      if (recoveryClaims.size >= MAX_RECOVERY_CLAIMS) return false
      recoveryClaims.set(key, now + RECOVERY_CLAIM_TTL_MS)
      return true
    }

    const clearPending = (
      sessionID: string,
      only?: PendingRecovery,
    ): void => {
      const current = pendingRecoveries.get(sessionID)
      if (current === undefined) return
      if (only !== undefined && current !== only) return
      if (current.timer !== undefined) {
        clearTimeout(current.timer)
        current.timer = undefined
      }
      if (current.kick !== undefined) {
        clearTimeout(current.kick)
        current.kick = undefined
      }
      pendingRecoveries.delete(sessionID)
    }

    const stopRecovery = (
      sessionID: string,
      pending: PendingRecovery,
      code: RecoveryReason,
    ): void => {
      if (pendingRecoveries.get(sessionID) !== pending) return
      clearPending(sessionID, pending)
      reportRecovery(code)
    }

    const bumpActivity = (sessionID: string): void => {
      if (sessionID.length === 0) return
      activity.set(sessionID, (activity.get(sessionID) ?? 0) + 1)
      const pending = pendingRecoveries.get(sessionID)
      if (pending !== undefined) stopRecovery(sessionID, pending, 'activity')
    }

    const bumpGoalOther = (sessionID: string): void => {
      if (
        !goalOtherEvents.has(sessionID) &&
        goalOtherEvents.size >= MAX_GOALS
      ) {
        const oldest = goalOtherEvents.keys().next().value
        if (oldest !== undefined) goalOtherEvents.delete(oldest)
      }
      goalOtherEvents.set(
        sessionID,
        (goalOtherEvents.get(sessionID) ?? 0) + 1,
      )
    }

    const storeGoal = (sessionID: string, goal: GoalRecord): void => {
      if (!goals.has(sessionID) && goals.size >= MAX_GOALS) {
        const oldest = goals.keys().next().value
        if (oldest !== undefined) goals.delete(oldest)
      }
      goals.set(sessionID, goal)
    }

    const storeGoalWatermark = (sessionID: string, at: number): void => {
      if (
        !goalWatermarks.has(sessionID) &&
        goalWatermarks.size >= MAX_GOALS
      ) {
        const oldest = goalWatermarks.keys().next().value
        if (oldest !== undefined) goalWatermarks.delete(oldest)
      }
      const existing = goalWatermarks.get(sessionID)
      goalWatermarks.set(
        sessionID,
        existing === undefined ? at : Math.max(existing, at),
      )
    }

    const unwrapData = (
      value: unknown,
    ): Record<string, unknown> | undefined => {
      if (!isRecord(value)) return undefined
      return isRecord(value.data) ? value.data : value
    }

    const modelIdentity = (
      value: unknown,
    ): RecoveryCandidate['model'] | undefined => {
      if (!isRecord(value)) return undefined
      const providerID = text(value.providerID)
      const id = text(value.id) || text(value.modelID)
      if (providerID.length === 0 || id.length === 0) return undefined
      const variant =
        typeof value.variant === 'string' ? value.variant : undefined
      return {
        providerID,
        id,
        ...(variant !== undefined ? { variant } : {}),
      }
    }

    const inspectSessionState = (
      sessionID: string,
      raw: unknown,
    ):
      | {
          session: Record<string, unknown>
          idle: boolean
          timeValid: boolean
        }
      | undefined => {
      const session = unwrapData(raw)
      if (session === undefined) return undefined
      if (text(session.id) !== sessionID) return undefined
      if (session.parentID !== undefined && session.parentID !== null) {
        return undefined
      }
      if (
        session.fork !== undefined &&
        session.fork !== null &&
        session.fork !== false
      ) {
        return undefined
      }
      if (
        session.forked === true ||
        (session.forkedFrom !== undefined && session.forkedFrom !== null)
      ) {
        return undefined
      }
      for (const key of [
        'forkID',
        'forkSessionID',
        'parentSessionID',
        'originSessionID',
      ]) {
        const marker = session[key]
        if (marker !== undefined && marker !== null && marker !== false) {
          return undefined
        }
      }

      const time = session.time
      let busy: number | undefined
      let idleAt: number | undefined
      let timeConflict = false
      if (time !== undefined && time !== null) {
        if (!isRecord(time)) {
          timeConflict = true
        } else {
          if (time.busy !== undefined && time.busy !== null) {
            if (
              typeof time.busy === 'number' &&
              Number.isFinite(time.busy)
            ) {
              busy = time.busy
            } else {
              timeConflict = true
            }
          }
          if (time.idle !== undefined && time.idle !== null) {
            if (
              typeof time.idle === 'number' &&
              Number.isFinite(time.idle)
            ) {
              idleAt = time.idle
            } else {
              timeConflict = true
            }
          }
        }
      }
      const timeValid = !timeConflict && idleAt !== undefined
      const idle = timeValid
        ? busy === undefined
          ? true
          : idleAt >= busy
        : false
      return { session, idle, timeValid }
    }

    const hasRecoveryMetadata = (value: unknown): boolean =>
      isRecord(value) && value.openaiOAuthRecovery === 1

    const isExactRecoveryText = (value: unknown, depth = 0): boolean => {
      if (value === RECOVERY_TEXT) return true
      if (depth >= 2 || !isRecord(value)) return false
      if (value.text === RECOVERY_TEXT) return true
      if (value.content === RECOVERY_TEXT) return true
      if (
        isRecord(value.payload) &&
        isExactRecoveryText(value.payload, depth + 1)
      ) {
        return true
      }
      if (
        Array.isArray(value.content) &&
        value.content.some((part) => isExactRecoveryText(part, depth + 1))
      ) {
        return true
      }
      return false
    }

    const normalizeMessage = (value: unknown): RecoveryMessage => {
      if (value === 'idle') return { type: 'idle' }
      if (!isRecord(value)) return { type: 'other' }
      const info = isRecord(value.info) ? value.info : value
      const kind =
        text(info.role) ||
        text(info.type) ||
        text(value.role) ||
        text(value.type)
      if (kind === 'idle') return { type: 'idle' }
      // Injected `<background-result ...>` messages carry type `synthetic` and
      // act as the user-side anchor of the following assistant turn, so they
      // are treated like user messages rather than as opaque entries. This is a
      // local patch: with `OPENAI_OAUTH_SYNTHETIC_USER=0` such a message is
      // opaque again, as upstream.
      if (kind === 'user' || (kind === 'synthetic' && syntheticUserEnabled())) {
        const id = text(info.id) || text(value.id)
        if (id.length === 0) return { type: 'other' }
        const valuePayload = isRecord(value.payload) ? value.payload : undefined
        const infoPayload = isRecord(info.payload) ? info.payload : undefined
        const recoveryOrigin =
          hasRecoveryMetadata(value.metadata) ||
          hasRecoveryMetadata(info.metadata) ||
          hasRecoveryMetadata(valuePayload?.metadata) ||
          hasRecoveryMetadata(infoPayload?.metadata) ||
          isExactRecoveryText(value) ||
          isExactRecoveryText(info)
        return {
          type: 'user',
          id,
          recoveryOrigin,
        }
      }
      if (kind === 'assistant') {
        const id = text(info.id) || text(value.id)
        const agent = text(info.agent) || text(value.agent)
        const model =
          modelIdentity(info.model) ?? modelIdentity(value.model)
        const content = Array.isArray(value.content)
          ? value.content
          : Array.isArray(info.content)
            ? info.content
            : undefined
        const finish =
          typeof info.finish === 'string'
            ? info.finish
            : typeof value.finish === 'string'
              ? value.finish
              : undefined
        if (
          id.length === 0 ||
          agent.length === 0 ||
          model === undefined ||
          content === undefined ||
          finish === undefined
        ) {
          return { type: 'other' }
        }
        return {
          type: 'assistant',
          id,
          agent,
          model,
          contentLength: content.length,
          finish,
        }
      }
      return { type: 'other' }
    }

    const inspectRecovery = async (
      seed: RecoverySeed,
    ): Promise<Inspection | undefined> => {
      const sessionID = seed.sessionID
      const state = inspectSessionState(
        sessionID,
        await ctx.session.get({ sessionID }),
      )
      if (state === undefined) return undefined
      const session = state.session
      const idle = state.idle
      const agent = text(session.agent)
      const model = modelIdentity(session.model)
      if (agent.length === 0 || model === undefined) return undefined
      if (agent !== seed.agent || !sameModel(model, seed.model)) {
        return undefined
      }

      const rawContext = await ctx.session.context({ sessionID })
      const context = unwrapData(rawContext)
      const rawMessages = Array.isArray(rawContext)
        ? rawContext
        : context !== undefined && Array.isArray(context.messages)
          ? context.messages
          : undefined
      if (rawMessages === undefined) return undefined
      const messages = rawMessages.map(normalizeMessage)

      let userMessageID = ''
      let end = messages.length
      if (end > 0 && messages[end - 1]?.type === 'idle') end -= 1
      let failedIndex = -1
      for (let i = end - 1; i >= 0; i -= 1) {
        const message = messages[i]
        if (
          message !== undefined &&
          message.type === 'assistant' &&
          message.id === seed.assistantMessageID
        ) {
          failedIndex = i
          break
        }
      }
      if (failedIndex >= 0) {
        for (let i = failedIndex - 1; i >= 0; i -= 1) {
          const message = messages[i]
          if (message === undefined) break
          if (message.type === 'assistant') continue
          if (message.type === 'user') {
            userMessageID = message.id
          }
          break
        }
      }

      const candidate: RecoveryCandidate = {
        sessionID,
        userMessageID,
        assistantMessageID: seed.assistantMessageID,
        agent: seed.agent,
        model: {
          providerID: seed.model.providerID,
          id: seed.model.id,
          ...(seed.model.variant !== undefined
            ? { variant: seed.model.variant }
            : {}),
        },
        targetConnectionID: seed.targetConnectionID,
        deadline: seed.deadline,
      }
      const snapshot: RecoverySnapshot = {
        sessionID,
        eligibleRoot: true,
        idle,
        agent,
        model,
        messages,
      }
      return { candidate, snapshot }
    }

    const activeMatches = async (target: string): Promise<boolean> => {
      const active = await port.active()
      return asProfile(active)?.id === target
    }

    const clearWait = (pending: PendingRecovery): void => {
      pending.wait = undefined
      pending.recheckAt = undefined
      pending.recheckStep = 0
    }

    const waitRecovery = (
      sessionID: string,
      pending: PendingRecovery,
      code: 'waiting-idle' | 'waiting-goal',
      busy: boolean,
    ): void => {
      if (disabled || pendingRecoveries.get(sessionID) !== pending) return
      const now = Date.now()
      const seed = pending.seed
      if (now >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (pending.wait !== code) {
        pending.wait = code
        reportRecovery(code)
      }
      if (!busy) {
        pending.recheckAt = undefined
        pending.recheckStep = 0
        armPendingTimer(sessionID, pending)
        return
      }
      const index = Math.min(
        pending.recheckStep,
        RECOVERY_RECHECK_MS.length - 1,
      )
      const delay = RECOVERY_RECHECK_MS[index] ?? 1000
      pending.recheckStep = Math.min(
        index + 1,
        RECOVERY_RECHECK_MS.length - 1,
      )
      pending.recheckAt = Math.min(now + delay, seed.deadline)
      armPendingTimer(sessionID, pending)
    }

    const resumeGoal = async (
      sessionID: string,
      pending: PendingRecovery,
      goal: GoalRecord,
    ): Promise<void> => {
      const seed = pending.seed
      const isCurrent = (): boolean =>
        !disabled &&
        pendingRecoveries.get(sessionID) === pending &&
        (activity.get(sessionID) ?? 0) === pending.activity
      const samePaused = (): boolean => {
        const nowGoal = goals.get(sessionID)
        return (
          pending.seed.goalExpectedID === goal.id &&
          nowGoal !== undefined &&
          nowGoal.id === goal.id &&
          nowGoal.status === 'paused' &&
          nowGoal.updatedAt === goal.updatedAt &&
          nowGoal.failureRelated
        )
      }
      const gateOpen = (): boolean => {
        if (!isCurrent()) return false
        if (!samePaused()) {
          stopRecovery(sessionID, pending, 'goal-ineligible')
          return false
        }
        if (Date.now() >= seed.deadline) {
          stopRecovery(sessionID, pending, 'expired')
          return false
        }
        if (typeof ctx.session.command !== 'function') {
          stopRecovery(sessionID, pending, 'api-unavailable')
          return false
        }
        return true
      }
      if (!isCurrent()) return
      if (!gateOpen()) return
      let state:
        | {
            session: Record<string, unknown>
            idle: boolean
            timeValid: boolean
          }
        | undefined
      try {
        state = inspectSessionState(
          sessionID,
          await ctx.session.get({ sessionID }),
        )
      } catch {
        stopRecovery(sessionID, pending, 'check-error')
        return
      }
      if (pending.recheck) return
      if (!isCurrent()) return
      if (!gateOpen()) return
      if (state === undefined || !state.timeValid) {
        stopRecovery(sessionID, pending, 'inspection-invalid')
        return
      }
      const matched = await activeMatches(seed.targetConnectionID)
      if (pending.recheck) return
      if (!isCurrent()) return
      if (!gateOpen()) return
      if (!matched) {
        stopRecovery(sessionID, pending, 'target-mismatch')
        return
      }
      if (!state.idle) {
        waitRecovery(sessionID, pending, 'waiting-idle', true)
        return
      }
      let key: string
      try {
        key = goalRecoveryKey(sessionID, goal.id, goal.updatedAt)
      } catch {
        stopRecovery(sessionID, pending, 'goal-ineligible')
        return
      }
      if (pending.recheck) return
      if (!isCurrent()) return
      if (!gateOpen()) return
      if (!claimRecovery(key)) {
        stopRecovery(sessionID, pending, 'claim-denied')
        return
      }
      clearWait(pending)
      clearPending(sessionID, pending)
      reportRecovery('goal-attempt')
      let result: unknown
      try {
        result = ctx.session.command({
          sessionID,
          name: 'goal',
          text: 'resume',
        })
      } catch {
        reportRecovery('goal-error')
        return
      }
      if (isThenable(result)) {
        void Promise.resolve(result).then(
          () => reportRecovery('goal-returned'),
          () => reportRecovery('goal-error'),
        )
      } else {
        reportRecovery('goal-returned')
      }
    }

    const routeGoal = async (
      sessionID: string,
      pending: PendingRecovery,
      goal: GoalRecord | undefined,
    ): Promise<boolean> => {
      if (disabled || pendingRecoveries.get(sessionID) !== pending) return true
      const expected = pending.seed.goalExpectedID
      const otherMark = goalOtherEvents.get(sessionID) ?? 0
      if (goal === undefined) {
        if (
          expected !== undefined ||
          pending.sawGoal ||
          (pending.seed.goalOtherMark ?? 0) !== otherMark
        ) {
          stopRecovery(sessionID, pending, 'goal-ineligible')
          return true
        }
        return false
      }
      pending.sawGoal = true
      if (goal.status === 'complete') {
        stopRecovery(sessionID, pending, 'goal-ineligible')
        return true
      }
      if (expected !== undefined) {
        if (goal.id !== expected) {
          stopRecovery(sessionID, pending, 'goal-ineligible')
          return true
        }
        if (goal.status === 'active') {
          waitRecovery(sessionID, pending, 'waiting-goal', false)
          return true
        }
        if (
          goal.failureRelated &&
          goal.updatedAt >= pending.seed.failureAt
        ) {
          await resumeGoal(sessionID, pending, goal)
        } else {
          waitRecovery(sessionID, pending, 'waiting-goal', false)
        }
        return true
      }
      if ((pending.seed.goalOtherMark ?? 0) !== otherMark) {
        stopRecovery(sessionID, pending, 'goal-ineligible')
        return true
      }
      if (
        goal.status === 'paused' &&
        goal.failureRelated &&
        goal.updatedAt >= pending.seed.failureAt
      ) {
        pending.seed.goalExpectedID = goal.id
        await resumeGoal(sessionID, pending, goal)
        return true
      }
      stopRecovery(sessionID, pending, 'goal-ineligible')
      return true
    }

    const goalEligibleForResume = (
      sessionID: string,
      pending: PendingRecovery,
    ): boolean => {
      const goal = goals.get(sessionID)
      if (
        goal === undefined ||
        goal.status !== 'paused' ||
        !goal.failureRelated ||
        goal.updatedAt < pending.seed.failureAt
      ) {
        return false
      }
      const expected = pending.seed.goalExpectedID
      if (expected !== undefined) return goal.id === expected
      return (
        (pending.seed.goalOtherMark ?? 0) ===
        (goalOtherEvents.get(sessionID) ?? 0)
      )
    }

    const runPendingCheck = async (
      sessionID: string,
      pending: PendingRecovery,
    ): Promise<void | 'settling'> => {
      const seed = pending.seed
      const isCurrent = (): boolean =>
        !disabled &&
        pendingRecoveries.get(sessionID) === pending &&
        (activity.get(sessionID) ?? 0) === pending.activity
      if (Date.now() >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (await routeGoal(sessionID, pending, goals.get(sessionID))) return
      if (pending.recheck) return
      if (!isCurrent()) return
      if (Date.now() < seed.failureAt + settleMS(seed.targetConnectionID)) {
        return 'settling'
      }

      let first: Inspection | undefined
      try {
        first = await inspectRecovery(seed)
      } catch {
        stopRecovery(sessionID, pending, 'check-error')
        return
      }
      if (pending.recheck) return
      if (!isCurrent()) return
      if (Date.now() >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (await routeGoal(sessionID, pending, goals.get(sessionID))) return
      if (pending.recheck) return
      if (!isCurrent()) return
      if (first === undefined) {
        stopRecovery(sessionID, pending, 'inspection-invalid')
        return
      }

      const decidedAt = Date.now()
      let decision: ReturnType<typeof decideRecovery>
      try {
        decision = decideRecovery(first.candidate, first.snapshot, decidedAt)
      } catch {
        stopRecovery(sessionID, pending, 'inspection-invalid')
        return
      }
      if (decision === 'not-idle') {
        waitRecovery(sessionID, pending, 'waiting-idle', true)
        return
      }
      if (decision === 'expired') {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (decision !== 'eligible') {
        stopRecovery(sessionID, pending, 'policy-rejected')
        return
      }
      clearWait(pending)

      let key: string
      try {
        key = recoveryKey(first.candidate)
      } catch {
        stopRecovery(sessionID, pending, 'inspection-invalid')
        return
      }
      if (!isCurrent()) return
      if (Date.now() >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }

      let second: Inspection | undefined
      try {
        second = await inspectRecovery(seed)
      } catch {
        stopRecovery(sessionID, pending, 'check-error')
        return
      }
      if (pending.recheck) return
      if (!isCurrent()) return
      if (Date.now() >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (second === undefined) {
        stopRecovery(sessionID, pending, 'inspection-invalid')
        return
      }
      let secondDecision: ReturnType<typeof decideRecovery>
      try {
        const secondKey = recoveryKey(second.candidate)
        if (secondKey !== key) {
          stopRecovery(sessionID, pending, 'policy-rejected')
          return
        }
        secondDecision = decideRecovery(
          second.candidate,
          second.snapshot,
          Date.now(),
        )
      } catch {
        stopRecovery(sessionID, pending, 'inspection-invalid')
        return
      }
      if (secondDecision === 'not-idle') {
        waitRecovery(sessionID, pending, 'waiting-idle', true)
        return
      }
      if (secondDecision === 'expired') {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (secondDecision !== 'eligible') {
        stopRecovery(sessionID, pending, 'policy-rejected')
        return
      }

      let matched: boolean
      try {
        matched = await activeMatches(seed.targetConnectionID)
      } catch {
        stopRecovery(sessionID, pending, 'check-error')
        return
      }
      if (pending.recheck) return
      if (!isCurrent()) return
      if (Date.now() >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (!matched) {
        stopRecovery(sessionID, pending, 'target-mismatch')
        return
      }
      if (await routeGoal(sessionID, pending, goals.get(sessionID))) return
      if (pending.recheck) return
      if (!isCurrent()) return
      if (Date.now() >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      let finalMatched: boolean
      try {
        finalMatched = await activeMatches(seed.targetConnectionID)
      } catch {
        stopRecovery(sessionID, pending, 'check-error')
        return
      }
      if (pending.recheck) return
      if (!isCurrent()) return
      if (Date.now() >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (goalEligibleForResume(sessionID, pending)) {
        pending.recheck = true
        return
      }
      if (!finalMatched) {
        stopRecovery(sessionID, pending, 'target-mismatch')
        return
      }

      if (!isCurrent()) return
      if (Date.now() >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (goalEligibleForResume(sessionID, pending)) {
        pending.recheck = true
        return
      }
      const finalAt = Date.now()
      if (finalAt >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (typeof ctx.session.prompt !== 'function') {
        stopRecovery(sessionID, pending, 'api-unavailable')
        return
      }

      let finalKey: string
      let finalDecision: ReturnType<typeof decideRecovery>
      let admission: ReturnType<typeof buildRecoveryAdmission>
      try {
        finalKey = recoveryKey(second.candidate)
        finalDecision = decideRecovery(
          second.candidate,
          second.snapshot,
          finalAt,
        )
      } catch {
        stopRecovery(sessionID, pending, 'inspection-invalid')
        return
      }
      if (finalKey !== key) {
        stopRecovery(sessionID, pending, 'policy-rejected')
        return
      }
      if (finalDecision === 'not-idle') {
        waitRecovery(sessionID, pending, 'waiting-idle', true)
        return
      }
      if (finalDecision === 'expired') {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (finalDecision !== 'eligible') {
        stopRecovery(sessionID, pending, 'policy-rejected')
        return
      }
      try {
        admission = buildRecoveryAdmission(second.candidate)
      } catch {
        stopRecovery(sessionID, pending, 'policy-rejected')
        return
      }
      if (!isCurrent()) return
      if (Date.now() >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      if (goalEligibleForResume(sessionID, pending)) {
        pending.recheck = true
        return
      }
      if (typeof ctx.session.prompt !== 'function') {
        stopRecovery(sessionID, pending, 'api-unavailable')
        return
      }
      if (!claimRecovery(finalKey)) {
        stopRecovery(sessionID, pending, 'claim-denied')
        return
      }
      clearWait(pending)
      clearPending(sessionID, pending)
      reportRecovery('prompt-attempt')
      let result: unknown
      try {
        result = ctx.session.prompt(admission)
      } catch {
        reportRecovery('prompt-error')
        return
      }
      if (isThenable(result)) {
        void Promise.resolve(result).then(
          () => reportRecovery('prompt-returned'),
          () => reportRecovery('prompt-error'),
        )
      } else {
        reportRecovery('prompt-returned')
      }
    }

    const checkPending = async (
      sessionID: string,
      pending: PendingRecovery,
    ): Promise<void> => {
      if (disabled || pendingRecoveries.get(sessionID) !== pending) return
      if (pending.checking) {
        pending.recheck = true
        return
      }
      pending.checking = true
      let settling = false
      try {
        for (;;) {
          pending.recheck = false
          settling = (await runPendingCheck(sessionID, pending)) === 'settling'
          if (
            disabled ||
            pendingRecoveries.get(sessionID) !== pending
          ) {
            return
          }
          if (!pending.recheck) break
        }
      } catch {
        stopRecovery(sessionID, pending, 'check-error')
      } finally {
        if (pendingRecoveries.get(sessionID) === pending) {
          pending.checking = false
          if (!disabled) armPendingTimer(sessionID, pending, settling)
        }
      }
    }

    const triggerPending = (sessionID: string): void => {
      const pending = pendingRecoveries.get(sessionID)
      if (pending === undefined || disabled) return
      armPendingTimer(sessionID, pending)
      if (pendingRecoveries.get(sessionID) !== pending) return
      void checkPending(sessionID, pending)
    }

    const armPendingTimer = (
      sessionID: string,
      pending: PendingRecovery,
      settling = false,
    ): void => {
      if (disabled || pendingRecoveries.get(sessionID) !== pending) return
      if (pending.timer !== undefined) {
        clearTimeout(pending.timer)
        pending.timer = undefined
      }
      const seed = pending.seed
      const now = Date.now()
      if (now >= seed.deadline) {
        stopRecovery(sessionID, pending, 'expired')
        return
      }
      let wakeAt = seed.deadline
      if (pending.wait !== 'waiting-goal') {
        const settleAt = seed.failureAt + settleMS(seed.targetConnectionID)
        if ((settling || now < settleAt) && settleAt < wakeAt) {
          wakeAt = Math.max(now, settleAt)
        }
        if (
          pending.recheckAt !== undefined &&
          pending.recheckAt < wakeAt
        ) {
          wakeAt = pending.recheckAt
        }
      }
      pending.timer = setTimeout(() => {
        pending.timer = undefined
        if (disabled || pendingRecoveries.get(sessionID) !== pending) return
        const at = Date.now()
        if (at >= seed.deadline) {
          stopRecovery(sessionID, pending, 'expired')
          return
        }
        if (
          pending.recheckAt !== undefined &&
          at >= pending.recheckAt
        ) {
          pending.recheckAt = undefined
        }
        if (pending.checking) {
          pending.recheck = true
          armPendingTimer(sessionID, pending)
          return
        }
        armPendingTimer(sessionID, pending)
        void checkPending(sessionID, pending)
      }, Math.max(0, wakeAt - now))
    }

    const scheduleRecovery = (
      seedBase: RecoverySeedBase,
      targetConnectionID: string,
      failureAt: number,
    ): void => {
      if (disabled) {
        reportRecovery('disabled')
        return
      }
      const sessionID = seedBase.sessionID
      const existing = pendingRecoveries.get(sessionID)
      if ((activity.get(sessionID) ?? 0) !== seedBase.activityMark) {
        reportRecovery('activity')
        return
      }
      if (existing !== undefined) {
        stopRecovery(sessionID, existing, 'superseded')
      }
      const now = Date.now()
      const seed: RecoverySeed = {
        sessionID,
        assistantMessageID: seedBase.assistantMessageID,
        agent: seedBase.agent,
        model: {
          providerID: seedBase.model.providerID,
          id: seedBase.model.id,
          ...(seedBase.model.variant !== undefined
            ? { variant: seedBase.model.variant }
            : {}),
        },
        targetConnectionID,
        failureAt,
        deadline: now + RECOVERY_TIMEOUT_MS,
        activityMark: seedBase.activityMark,
        ...(seedBase.goalExpectedID !== undefined
          ? { goalExpectedID: seedBase.goalExpectedID }
          : {}),
        ...(seedBase.goalOtherMark !== undefined
          ? { goalOtherMark: seedBase.goalOtherMark }
          : {}),
      }
      const pending: PendingRecovery = {
        seed,
        checking: false,
        recheck: false,
        sawGoal:
          goals.has(sessionID) || seedBase.goalExpectedID !== undefined,
        activity: seedBase.activityMark,
        recheckStep: 0,
      }
      pendingRecoveries.set(sessionID, pending)
      reportRecovery('scheduled')
      armPendingTimer(sessionID, pending)
      if (pendingRecoveries.get(sessionID) !== pending) return
      void checkPending(sessionID, pending)
    }

    const handleGoalChanged = (
      data: unknown,
      eventCreated?: number,
    ): void => {
      if (!isRecord(data)) return
      const sessionID = text(data.sessionID)
      if (sessionID.length === 0) return
      if (data.goal === null) {
        const cached = goals.get(sessionID)
        const watermark = goalWatermarks.get(sessionID)
        const known =
          cached !== undefined &&
          (watermark === undefined || cached.updatedAt > watermark)
            ? cached.updatedAt
            : watermark
        if (
          known !== undefined &&
          (eventCreated === undefined || eventCreated < known)
        ) {
          return
        }
        goals.delete(sessionID)
        bumpGoalOther(sessionID)
        if (eventCreated !== undefined) {
          storeGoalWatermark(sessionID, eventCreated)
        }
        const pending = pendingRecoveries.get(sessionID)
        if (pending !== undefined) {
          pending.sawGoal = true
          clearPending(sessionID, pending)
        }
        return
      }
      const goal = data.goal
      if (!isRecord(goal)) return
      const id = text(goal.id)
      if (id.length === 0) return
      const status = goal.status
      if (status !== 'active' && status !== 'paused' && status !== 'complete') {
        return
      }
      const updatedAt = goal.updatedAt
      if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return
      const cached = goals.get(sessionID)
      const watermark = goalWatermarks.get(sessionID)
      const known =
        cached !== undefined &&
        (watermark === undefined || cached.updatedAt > watermark)
          ? cached.updatedAt
          : watermark
      if (known !== undefined && updatedAt < known) return
      const reason = typeof goal.reason === 'string' ? goal.reason : ''
      const failureRelated =
        status === 'paused' &&
        (reason.startsWith('The session failed: ') ||
          reason === 'The goal stopped after an error')
      if (status !== 'paused' || !failureRelated) {
        bumpGoalOther(sessionID)
      }
      storeGoal(sessionID, { id, status, updatedAt, failureRelated })
      storeGoalWatermark(sessionID, updatedAt)
      const pending = pendingRecoveries.get(sessionID)
      if (pending === undefined) return
      pending.sawGoal = true
      if (status === 'complete') {
        clearPending(sessionID, pending)
        return
      }
      const expected = pending.seed.goalExpectedID
      if (expected !== undefined) {
        if (id !== expected) {
          clearPending(sessionID, pending)
          return
        }
        if (status === 'active') return
        if (failureRelated && updatedAt >= pending.seed.failureAt) {
          triggerPending(sessionID)
        }
        return
      }
      if (
        (pending.seed.goalOtherMark ?? 0) !==
        (goalOtherEvents.get(sessionID) ?? 0)
      ) {
        clearPending(sessionID, pending)
        return
      }
      if (
        status === 'paused' &&
        failureRelated &&
        updatedAt >= pending.seed.failureAt
      ) {
        pending.seed.goalExpectedID = id
        triggerPending(sessionID)
        return
      }
      clearPending(sessionID, pending)
    }

    const acceptedOAuthID = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined
      // Real Codex pool credentials are reported as the single logical profile.
      const normalized =
        codexPoolEnabled() &&
        (value === CODEX_POOL_ID || codexCredentialIDs.has(value))
          ? CODEX_POOL_ID
          : value
      return asProfile({
        type: 'credential',
        method: 'oauth',
        id: normalized,
      })?.id
    }

    const cohortFor = (session: SessionRecord): UsageCohort => {
      const existing = usageCohorts.get(session)
      if (existing !== undefined) return existing
      const created: UsageCohort = { conflict: false, incomplete: false }
      usageCohorts.set(session, created)
      return created
    }

    const markCohortIncomplete = (session: SessionRecord): void => {
      if (usage === undefined) return
      cohortFor(session).incomplete = true
    }

    const noteCohortCredential = (
      cohort: UsageCohort,
      credentialID: string | undefined,
    ): void => {
      if (credentialID === undefined) return
      if (cohort.credentialID === undefined) {
        cohort.credentialID = credentialID
      } else if (cohort.credentialID !== credentialID) {
        cohort.conflict = true
      }
    }

    const retainRequestEvidence = (
      cohort: UsageCohort,
      request: RequestRecord,
    ): void => {
      if (request.credentialState !== 'ready') {
        cohort.incomplete = true
        return
      }
      const credentialID = acceptedOAuthID(request.observedCredentialID)
      if (credentialID === undefined) {
        cohort.incomplete = true
        return
      }
      noteCohortCredential(cohort, credentialID)
    }

    const retainStepEvidence = (
      cohort: UsageCohort,
      step: StepRecord,
    ): void => {
      if (step.request === undefined) {
        cohort.incomplete = true
      } else {
        retainRequestEvidence(cohort, step.request)
      }
      if (step.credentialID !== undefined) {
        const credentialID = acceptedOAuthID(step.credentialID)
        if (credentialID === undefined) {
          cohort.incomplete = true
        } else {
          noteCohortCredential(cohort, credentialID)
        }
      }
    }

    const resetCohortOnDrain = (session: SessionRecord): void => {
      if (session.requests.length === 0 && session.steps.size === 0) {
        usageCohorts.delete(session)
      }
    }

    let inventoryGeneration = 0
    let inventoryLoaded = false
    const knownCredentialIDs = new Set<string>()

    const refreshInventory = (
      onReady?: (
        eligible: ReadonlySet<string>,
        activeID: string | null,
        activeConfirmedNonOAuth: boolean,
      ) => void,
    ): void => {
      if (disabled || usage === undefined) return
      const generation = inventoryGeneration
      void (async () => {
        try {
          const connections = await port.connections()
          const active = await port.active()
          if (disabled || generation !== inventoryGeneration) return
          const ids: string[] = []
          const eligible = new Set<string>()
          for (const connection of connections) {
            const profile = asProfile(connection)
            if (profile !== undefined) {
              ids.push(profile.id)
              eligible.add(profile.id)
            }
          }
          const activeProfile = asProfile(active)
          const activeID = activeProfile?.id ?? null
          const activeConfirmedNonOAuth =
            activeProfile === undefined &&
            isRecord(active) &&
            ((active.type === 'credential' &&
              typeof active.method === 'string' &&
              active.method !== 'oauth') ||
              active.type === 'env')
          onReady?.(eligible, activeID, activeConfirmedNonOAuth)
          knownCredentialIDs.clear()
          for (const id of ids) knownCredentialIDs.add(id)
          inventoryLoaded = true
          observeInventory(ids, activeID)
        } catch {
          // Usage inventory is best-effort and must not affect rotation.
        }
      })()
    }

    refreshInventory()

    // `provider.rate-limit` is a tentative quota classification only: the Codex
    // plugin reports `all_accounts_rate_limited` that way, and the strict check
    // in policy.ts still requires the observed profile to be the Codex pool.
    const POOL_QUOTA_TYPE = 'provider.rate-limit'

    const isQuotaType = (type: string): boolean =>
      type === POOL_QUOTA_TYPE ||
      isExplicitQuota({
        providerID: OPENAI,
        type,
        observedCredentialID: '',
        observedEpoch: 0,
        observedAt: 0,
      })

    const pruneSessions = (now: number): void => {
      for (const [sessionID, session] of sessions) {
        if (now - session.updatedAt >= SNAPSHOT_TTL_MS) {
          sessions.delete(sessionID)
          clearSessionRetryState(sessionID)
          clearSessionDeferredQuotas(sessionID)
        }
      }
    }

    const pruneRetired = (now: number): void => {
      pruneRetryState(now)
      pruneDeferredQuotas(now)
      for (const [sessionID, retirement] of retired) {
        if (retirement.expiresAt <= now) {
          retired.delete(sessionID)
        }
      }
      if (globalQuarantineUntil <= now) {
        globalQuarantineUntil = 0
      }
    }

    const quarantineRetired = (sessionID: string, now: number): boolean => {
      const retirement = retired.get(sessionID)
      return (
        retirement !== undefined &&
        retirement.expiresAt > now &&
        retirement.uncertain
      )
    }

    const noteGlobalQuarantine = (extra: number): void => {
      let until = extra
      for (const retirement of retired.values()) {
        if (retirement.expiresAt > until) until = retirement.expiresAt
      }
      if (globalQuarantineUntil > until) until = globalQuarantineUntil
      globalQuarantineUntil = until
    }

    const mergeRetirement = (
      sessionID: string,
      stepIDs: readonly string[],
      uncertain: boolean,
      now: number,
    ): void => {
      const expiry = now + SNAPSHOT_TTL_MS
      const existing = retired.get(sessionID)
      if (existing !== undefined && existing.expiresAt > now) {
        let overflow = false
        for (const id of stepIDs) {
          if (existing.stepIDs.has(id)) continue
          if (existing.stepIDs.size >= MAX_RETIRED_STEP_IDS) {
            overflow = true
            break
          }
          existing.stepIDs.add(id)
        }
        if (overflow) {
          noteGlobalQuarantine(
            existing.expiresAt > expiry ? existing.expiresAt : expiry,
          )
        }
        if (existing.uncertain) return
        existing.uncertain = uncertain
        if (existing.expiresAt < expiry) existing.expiresAt = expiry
        return
      }
      if (
        retired.size >= MAX_RETIRED_SESSIONS ||
        stepIDs.length > MAX_RETIRED_STEP_IDS
      ) {
        noteGlobalQuarantine(expiry)
        return
      }
      retired.set(sessionID, {
        expiresAt: expiry,
        stepIDs: new Set(stepIDs),
        uncertain,
      })
    }

    const retireSessions = (now: number): void => {
      pruneSessions(now)
      pruneRetired(now)
      if (now < globalQuarantineUntil) {
        sessions.clear()
        return
      }
      for (const [sessionID, session] of sessions) {
        const stepIDs: string[] = []
        let uncertain = session.ambiguous
        for (const [id, step] of session.steps) {
          if (step.terminal) continue
          stepIDs.push(id)
          if (
            step.request === undefined ||
            step.request.terminal ||
            step.request.stepID !== id
          ) {
            uncertain = true
          }
        }
        for (const request of session.requests) {
          if (request.terminal) continue
          if (
            request.credentialState === 'pending' ||
            request.stepID === undefined
          ) {
            uncertain = true
            continue
          }
          const step = session.steps.get(request.stepID)
          if (step === undefined || step.terminal || step.request !== request) {
            uncertain = true
          }
        }
        mergeRetirement(sessionID, stepIDs, uncertain, now)
      }
      sessions.clear()
    }

    const sessionFor = (
      sessionID: string,
      now: number,
    ): SessionRecord | undefined => {
      pruneSessions(now)
      pruneRetired(now)
      if (now < globalQuarantineUntil || quarantineRetired(sessionID, now)) {
        return undefined
      }
      const existing = sessions.get(sessionID)
      if (existing !== undefined) {
        existing.updatedAt = now
        return existing
      }
      if (sessions.size >= MAX_SESSIONS) return undefined

      const created: SessionRecord = {
        updatedAt: now,
        requests: [],
        steps: new Map(),
        ambiguous: false,
      }
      sessions.set(sessionID, created)
      return created
    }

    const matchRequest = (
      session: SessionRecord,
      request: RequestRecord,
    ): void => {
      const candidates = [...session.steps.values()].filter(
        (step) =>
          !step.terminal &&
          !step.consumed &&
          step.request === undefined &&
          step.agent === request.agent &&
          step.providerID === request.providerID &&
          step.modelID === request.modelID,
      )
      if (candidates.length === 0) return
      if (candidates.length > 1) {
        session.ambiguous = true
        return
      }
      const step = candidates[0]
      if (step === undefined) return
      step.request = request
      request.stepID = step.assistantMessageID
    }

    const matchStep = (session: SessionRecord, step: StepRecord): void => {
      if (step.request !== undefined) return
      const candidates = session.requests.filter(
        (request) =>
          !request.terminal &&
          request.stepID === undefined &&
          request.agent === step.agent &&
          request.providerID === step.providerID &&
          request.modelID === step.modelID,
      )
      if (candidates.length === 0) return
      if (candidates.length > 1) {
        session.ambiguous = true
        return
      }
      const request = candidates[0]
      if (request === undefined) return
      step.request = request
      request.stepID = step.assistantMessageID
    }

    const detachStep = (
      sessionID: string,
      session: SessionRecord,
      assistantMessageID: string,
      now: number,
    ): void => {
      const step = session.steps.get(assistantMessageID)
      if (step === undefined) return
      step.terminal = true
      if (usage !== undefined) {
        const cohort = cohortFor(session)
        retainStepEvidence(cohort, step)
        for (const request of session.requests) {
          if (
            request.stepID === assistantMessageID ||
            (step.request !== undefined && request === step.request)
          ) {
            retainRequestEvidence(cohort, request)
          }
        }
      }
      mergeRetirement(sessionID, [assistantMessageID], false, now)
      clearRetryMarker(sessionID, assistantMessageID)
      clearDeferredQuota(sessionID, assistantMessageID)
      session.steps.delete(assistantMessageID)
      session.requests = session.requests.filter((request) => {
        if (
          request.stepID === assistantMessageID ||
          (step.request !== undefined && request === step.request)
        ) {
          request.terminal = true
          return false
        }
        return true
      })
      if (session.requests.length === 0 && session.steps.size === 0) {
        if (session.ambiguous) {
          mergeRetirement(sessionID, [], true, now)
        }
        sessions.delete(sessionID)
        clearSessionRetryState(sessionID)
      }
      resetCohortOnDrain(session)
    }

    const tryRetryRequest = (
      session: SessionRecord,
      sessionID: string,
      agent: string,
      modelID: string,
      observedEpoch: number,
      observedAt: number,
      eventStepID: string,
    ): RequestRecord | undefined => {
      if (session.ambiguous) return undefined
      pruneRetryState(observedAt)
      let found:
        | {
            key: string
            step: StepRecord
            oldRequest: RequestRecord
          }
        | undefined
      let matches = 0
      for (const [key, marker] of retryMarkers) {
        if (marker.sessionID !== sessionID) continue
        if (
          eventStepID.length > 0 &&
          marker.assistantMessageID !== eventStepID
        ) {
          continue
        }
        if (marker.epoch !== observedEpoch) continue
        if (observedAt > marker.expiresAt) continue
        if (observedAt < marker.at) continue
        const latest = retryAttempts.get(key)
        if (
          latest === undefined ||
          marker.attempt <= 0 ||
          marker.attempt !== latest.attempt ||
          observedAt > latest.expiresAt
        ) {
          continue
        }
        const step = session.steps.get(marker.assistantMessageID)
        if (step === undefined || step.terminal || step.consumed) continue
        if (
          step.assistantMessageID !== marker.assistantMessageID ||
          step.agent !== agent ||
          step.providerID !== OPENAI ||
          step.modelID !== modelID
        ) {
          continue
        }
        const oldRequest = step.request
        if (oldRequest === undefined || oldRequest.terminal) continue
        if (
          oldRequest.id !== marker.requestID ||
          oldRequest.observedAt > marker.at + 5 ||
          oldRequest.sessionID !== sessionID ||
          oldRequest.agent !== agent ||
          oldRequest.providerID !== OPENAI ||
          oldRequest.modelID !== modelID ||
          oldRequest.stepID !== step.assistantMessageID ||
          !session.requests.includes(oldRequest)
        ) {
          continue
        }
        if (session.requests.length !== 1) continue
        let nonterminalSteps = 0
        for (const item of session.steps.values()) {
          if (!item.terminal) nonterminalSteps += 1
        }
        if (nonterminalSteps !== 1) continue
        matches += 1
        if (matches > 1) return undefined
        found = { key, step, oldRequest }
      }
      if (matches !== 1 || found === undefined) return undefined
      const { key, step, oldRequest } = found
      retryMarkers.delete(key)
      oldRequest.terminal = true
      if (usage !== undefined) {
        const cohort = cohortFor(session)
        retainRequestEvidence(cohort, oldRequest)
      }
      const request: RequestRecord = {
        id: nextRequestID,
        sessionID,
        agent,
        providerID: OPENAI,
        modelID,
        observedEpoch,
        observedAt,
        credentialState: 'pending',
        terminal: false,
        stepID: step.assistantMessageID,
      }
      nextRequestID += 1
      session.requests = [request]
      step.request = request
      session.updatedAt = observedAt
      return request
    }

    const reserveRequest = (
      sessionID: string,
      agent: string,
      modelID: string,
      observedEpoch: number,
      observedAt: number,
      assistantMessageID = '',
    ): RequestRecord | undefined => {
      const session = sessionFor(sessionID, observedAt)
      if (session === undefined) return undefined
      const retry = tryRetryRequest(
        session,
        sessionID,
        agent,
        modelID,
        observedEpoch,
        observedAt,
        assistantMessageID,
      )
      if (retry !== undefined) return retry
      if (session.requests.length >= MAX_SESSION_REQUESTS) {
        markCohortIncomplete(session)
        session.ambiguous = true
        session.updatedAt = observedAt
        return undefined
      }
      if (session.requests.some((request) => !request.terminal)) {
        session.ambiguous = true
      }
      const request: RequestRecord = {
        id: nextRequestID,
        sessionID,
        agent,
        providerID: OPENAI,
        modelID,
        observedEpoch,
        observedAt,
        credentialState: 'pending',
        terminal: false,
      }
      nextRequestID += 1
      session.requests.push(request)
      matchRequest(session, request)
      session.updatedAt = observedAt
      return request
    }

    const dropRequest = (request: RequestRecord): void => {
      request.terminal = true
      const session = sessions.get(request.sessionID)
      if (session === undefined) return
      if (!session.requests.includes(request)) {
        markCohortIncomplete(session)
        return
      }
      if (usage !== undefined) {
        const cohort = cohortFor(session)
        retainRequestEvidence(cohort, request)
        if (request.stepID !== undefined) {
          const step = session.steps.get(request.stepID)
          if (step !== undefined && step.request === request) {
            retainStepEvidence(cohort, step)
          }
        }
      }
      session.requests = session.requests.filter((item) => item !== request)
      if (request.stepID !== undefined) {
        const step = session.steps.get(request.stepID)
        if (step !== undefined && step.request === request) {
          step.terminal = true
          session.steps.delete(request.stepID)
          clearRetryMarker(request.sessionID, request.stepID)
          clearDeferredQuota(request.sessionID, request.stepID)
        }
      }
      if (session.requests.length === 0 && session.steps.size === 0) {
        if (session.ambiguous) {
          mergeRetirement(request.sessionID, [], true, Date.now())
        }
        sessions.delete(request.sessionID)
        clearSessionRetryState(request.sessionID)
      }
      resetCohortOnDrain(session)
    }

    const completeRequest = (
      request: RequestRecord,
      observedCredentialID: string | undefined,
    ): void => {
      const now = Date.now()
      pruneSessions(now)
      pruneRetired(now)
      const session = sessions.get(request.sessionID)
      if (session === undefined) return
      if (!session.requests.includes(request) || request.terminal) return
      if (
        gate.epoch !== request.observedEpoch ||
        now < globalQuarantineUntil ||
        quarantineRetired(request.sessionID, now)
      ) {
        dropRequest(request)
        return
      }
      request.credentialState = 'ready'
      request.observedCredentialID = observedCredentialID
      session.updatedAt = now
      if (request.stepID !== undefined) {
        const deferred = takeDeferredQuota(
          request.sessionID,
          request.stepID,
          request.id,
          now,
        )
        if (deferred !== undefined) {
          handleStepFailed(
            {
              sessionID: deferred.sessionID,
              assistantMessageID: deferred.assistantMessageID,
              error: { type: deferred.errorType },
              tokens: deferred.tokens,
            },
            deferred.failureAt,
          )
        }
      }
    }

    const dispatchQuota = async (
      failure: Failure,
      seedBase: RecoverySeedBase | undefined,
      failureAt: number,
    ): Promise<void> => {
      const auto: {
        attempt: number | undefined
        target?: string
        marker?: { id: string; expiresAt: number }
      } = {
        attempt: undefined,
      }
      const dispatchPort: Port = {
        active: () => port.active(),
        connections: () => port.connections(),
        profileNumbers: (ids) => usage?.profileNumbers?.(ids),
        activate: (credentialID) => {
          auto.attempt = observeBeginAuto(
            failure.observedCredentialID,
            credentialID,
          )
          auto.target = credentialID
          const marker =
            typeof credentialID === 'string' && credentialID.length > 0
              ? { id: credentialID, expiresAt: Date.now() + AUTO_SWITCH_TTL_MS }
              : undefined
          auto.marker = marker
          if (marker !== undefined) gate.pendingAutoSwitch = marker
          return port.activate(credentialID)
        },
      }
      try {
        const result = await rotateDetailed(failure, dispatchPort, gate)
        if (
          result.outcome !== 'activated' &&
          auto.marker !== undefined &&
          gate.pendingAutoSwitch === auto.marker
        ) {
          delete gate.pendingAutoSwitch
        }
        if (auto.attempt !== undefined) {
          observeFinishAuto(auto.attempt, result.outcome === 'activated')
        }
        emit({ reason: 'quota', result })
        if (
          result.outcome === 'activated' &&
          auto.target !== undefined &&
          auto.target.length > 0 &&
          auto.target !== failure.observedCredentialID
        ) {
          if (disabled) {
            reportRecovery('disabled')
          } else if (seedBase === undefined) {
            reportRecovery('no-seed')
          } else {
            try {
              scheduleRecovery(seedBase, auto.target, failureAt)
            } catch {
              reportRecovery('schedule-error')
            }
          }
        }
      } catch {
        if (
          auto.marker !== undefined &&
          gate.pendingAutoSwitch === auto.marker
        ) {
          delete gate.pendingAutoSwitch
        }
        if (auto.attempt !== undefined) {
          observeFinishAuto(auto.attempt, false)
        }
        // Rotation failures stay contained; no unsanitized report is emitted.
      }
    }

      const dispatchQuotaFromActive = async (
      errorType: string,
      seedBase: RecoverySeedBase | undefined,
      failureAt: number,
      suppression:
        | 'ambiguous'
        | 'unmatched-no-request'
        | 'unmatched-mismatch'
        | 'unmatched-epoch',
    ): Promise<void> => {
      let activeID: string | undefined
      try {
        const active = await port.active()
        activeID = asProfile(active)?.id
      } catch {
        activeID = undefined
      }
      if (activeID === undefined) {
        emit({ reason: suppression })
        return
      }
      await dispatchQuota(
        {
          providerID: OPENAI,
          type: errorType,
          observedCredentialID: activeID,
          observedEpoch: gate.epoch,
          observedAt: failureAt,
        },
        seedBase,
        failureAt,
      )
    }

    /** Auto-return switch: `OPENAI_OAUTH_PREFER_TOKEN_SHARING=0` disables it. */
    const preferTokenSharing = (): boolean => preferTokenSharingEnabled()

    /**
     * Return from the Codex pool to a token-sharing profile when no quota error
     * is left to trigger a rotation: once the pool is active and every
     * token-sharing profile stays out of the picture, nothing would move the
     * session back on its own.
     *
     * One activation only: no exclusion, no cooldown reservation, no quota
     * dispatch and no recovery message, so the rotation gate stays untouched. A
     * returned profile that fails immediately is handled by normal rotation,
     * which then applies the usual exclusion.
     */
    const maybeReturnToTokenSharing = async (): Promise<void> => {
      if (disabled || gate.busy) return
      if (!preferTokenSharing()) return
      const now = Date.now()
      if (now < gate.cooldownUntil) return
      if (now - lastPreferReturnAt < SWITCH_COOLDOWN_MS) return

      let active: unknown
      try {
        active = await port.active()
      } catch {
        return
      }
      if (disabled || gate.busy) return
      if (asProfile(active)?.id !== CODEX_POOL_ID) return

      let connections: readonly unknown[] | undefined
      try {
        const value: unknown = await port.connections()
        connections = Array.isArray(value) ? value : undefined
      } catch {
        connections = undefined
      }
      if (connections === undefined) return
      if (disabled || gate.busy) return

      const at = Date.now()
      if (at < gate.cooldownUntil) return

      // First profile in inventory order that is not the pool, not excluded and
      // not blocked by a revoked sign-in; expired windows are dropped on the way.
      let candidate: string | undefined
      for (const connection of connections) {
        const profile = asProfile(connection)
        if (profile === undefined) continue
        if (profile.id === CODEX_POOL_ID) continue
        const blockedUntil = gate.blockedUntil?.get(profile.id)
        if (
          typeof blockedUntil === 'number' &&
          Number.isFinite(blockedUntil) &&
          blockedUntil > at
        ) {
          continue
        }
        if (blockedUntil !== undefined) gate.blockedUntil?.delete(profile.id)
        const until = gate.excludedUntil.get(profile.id)
        if (typeof until === 'number' && until > at) continue
        if (until !== undefined) gate.excludedUntil.delete(profile.id)
        candidate = profile.id
        break
      }
      if (candidate === undefined) return

      lastPreferReturnAt = at
      try {
        await port.activate(candidate)
      } catch {
        // A failed return leaves the pool active; a later idle may retry.
      }
    }

    const chainLiveAt = (at: number): boolean => {
      const deadline = gate.chainExpiresAt
      return (
        typeof deadline === 'number' &&
        Number.isFinite(deadline) &&
        deadline > at
      )
    }

    const confirmHistoricalSwitch = async (
      id: string,
      switchEpoch: number,
      generation: number,
    ): Promise<void> => {
      const active = await readActive(port)
      const now = Date.now()
      if (disabled) return
      if (gate.epoch !== switchEpoch) return
      if (!chainLiveAt(now)) return
      if (!gate.excludedUntil.has(id)) return
      if (gate.busy || gate.lastActivatedID === undefined) return
      if (active === undefined) return
      if (generation !== inventoryGeneration) return
      if (active === id) resetChain(gate)
      observeSwitched(active)
    }

    const handleCredentialSwitched = (data: unknown): void => {
      if (!isRecord(data) || data.integrationID !== OPENAI) return
      const now = Date.now()
      const rawCredentialID = data.credentialID
      invalidate(gate)
      const switchEpoch = gate.epoch
      clearAllRetryState()
      clearAllDeferredQuotas()
      retireSessions(now)
      inventoryGeneration += 1
      const generation = inventoryGeneration

      const marker = gate.pendingAutoSwitch
      let ownAutoSwitch = false
      if (marker !== undefined) {
        if (now > marker.expiresAt) {
          delete gate.pendingAutoSwitch
        } else if (
          typeof rawCredentialID === 'string' &&
          rawCredentialID === marker.id
        ) {
          // Keep the shared marker and the current verified live target so
          // every observer receiving the matching notification recognizes
          // this as an automatic switch.
          ownAutoSwitch = true
        }
      }
      if (
        typeof rawCredentialID === 'string' &&
        rawCredentialID.length > 0 &&
        chainLiveAt(now) &&
        rawCredentialID === gate.lastActivatedID
      ) {
        ownAutoSwitch = true
      }

      if (
        !ownAutoSwitch &&
        typeof rawCredentialID === 'string' &&
        rawCredentialID.length > 0 &&
        chainLiveAt(now) &&
        gate.excludedUntil.has(rawCredentialID)
      ) {
        // Delayed switch event for a credential already excluded by the live
        // chain: retain marker/history and confirm the active credential
        // asynchronously before deciding whether this is a historical switch.
        void confirmHistoricalSwitch(
          rawCredentialID,
          switchEpoch,
          generation,
        ).catch(() => {})
        return
      }
      if (!ownAutoSwitch) resetChain(gate)

      if (typeof rawCredentialID !== 'string') {
        observeSwitched(null)
        if (!inventoryLoaded) refreshInventory()
        return
      }
      const credentialID = acceptedOAuthID(rawCredentialID)
      if (credentialID !== undefined && knownCredentialIDs.has(credentialID)) {
        observeSwitched(credentialID)
        return
      }
      refreshInventory((eligible, activeID, activeConfirmedNonOAuth) => {
        if (disabled || generation !== inventoryGeneration) return
        // Re-resolve after the refresh: it also warmed the Codex pool cache.
        const resolvedID = acceptedOAuthID(rawCredentialID) ?? credentialID
        if (
          resolvedID !== undefined &&
          eligible.has(resolvedID) &&
          activeID === resolvedID
        ) {
          observeSwitched(resolvedID)
        } else if (activeConfirmedNonOAuth) {
          observeSwitched(null)
        }
      })
    }

    const handleCredentialUpdated = (data: unknown): void => {
      if (!isRecord(data)) return
      if (data.integrationID !== OPENAI) return
      try {
        const raw = text(data.credentialID)
        if (raw.length === 0) return
        // A fresh sign-in clears every trace of the revoked state: the shared
        // blocked/excluded/failure windows, whether or not the guard is on, and
        // the persisted guard file. The logical Codex pool row is cleared too.
        const ids = new Set<string>([raw])
        const mapped = acceptedOAuthID(raw)
        if (mapped !== undefined) ids.add(mapped)
        for (const id of ids) {
          gate.blockedUntil?.delete(id)
          gate.excludedUntil.delete(id)
          gate.failureCounts?.delete(id)
          if (authGuardEnabled()) void unblockAuthCredential(id)
        }
      } catch {
        // A malformed credential event never reaches the caller.
      }
    }

    const handleRetryScheduled = (data: unknown): void => {
      if (!isRecord(data)) return
      const sessionID = text(data.sessionID)
      const assistantMessageID = text(data.assistantMessageID)
      if (
        sessionID.length === 0 ||
        assistantMessageID.length === 0 ||
        sessionID.includes('\u0000') ||
        assistantMessageID.includes('\u0000')
      ) {
        return
      }
      const attempt = data.attempt
      if (
        typeof attempt !== 'number' ||
        !Number.isSafeInteger(attempt) ||
        attempt <= 0
      ) {
        return
      }
      const at = data.at
      if (typeof at !== 'number' || !Number.isFinite(at)) return
      const session = sessions.get(sessionID)
      if (session === undefined) return
      const step = session.steps.get(assistantMessageID)
      if (step === undefined || step.terminal || step.consumed) return
      const oldRequest = step.request
      if (
        oldRequest === undefined ||
        oldRequest.terminal ||
        oldRequest.sessionID !== sessionID ||
        oldRequest.stepID !== assistantMessageID
      ) {
        return
      }
      const now = Date.now()
      const markerAt = Math.max(now - 1000, Math.min(at, now + 1000))
      if (oldRequest.observedAt > markerAt + 5) return
      pruneRetryState(now)
      const expiresAt = now + SNAPSHOT_TTL_MS
      const key = retryKey(sessionID, assistantMessageID)
      const prior = retryAttempts.get(key)
      if (prior !== undefined && attempt <= prior.attempt) return
      storeRetryState(
        key,
        {
          sessionID,
          assistantMessageID,
          attempt,
          epoch: gate.epoch,
          at: markerAt,
          expiresAt,
          requestID: oldRequest.id,
        },
        now,
      )
    }

    const handleStepStarted = (data: unknown): void => {
      if (!isRecord(data)) return
      const sessionID = text(data.sessionID)
      bumpActivity(sessionID)
      if (!isRecord(data.model)) return
      const assistantMessageID = text(data.assistantMessageID)
      const agent = text(data.agent)
      const providerID = text(data.model.providerID)
      const modelID = text(data.model.id)
      const variant =
        typeof data.model.variant === 'string' ? data.model.variant : undefined
      if (
        sessionID.length === 0 ||
        assistantMessageID.length === 0 ||
        agent.length === 0 ||
        providerID.length === 0 ||
        modelID.length === 0
      ) {
        return
      }
      if (providerID !== OPENAI) return

      let credentialID: string | undefined
      if (data.credentialID !== undefined) {
        if (typeof data.credentialID !== 'string') return
        // Raw id is kept here; every logical comparison normalizes it through
        // acceptedOAuthID, which maps Codex pool rows onto one profile.
        credentialID = data.credentialID
      }

      const now = Date.now()
      pruneSessions(now)
      pruneRetired(now)
      if (now < globalQuarantineUntil) return
      const retirement = retired.get(sessionID)
      if (
        retirement !== undefined &&
        retirement.expiresAt > now &&
        (retirement.uncertain || retirement.stepIDs.has(assistantMessageID))
      ) {
        return
      }
      const session = sessionFor(sessionID, now)
      if (session === undefined) return
      const existing = session.steps.get(assistantMessageID)
      if (existing !== undefined) {
        const same =
          !existing.terminal &&
          existing.agent === agent &&
          existing.providerID === providerID &&
          existing.modelID === modelID &&
          (existing.credentialID === undefined ||
            credentialID === undefined ||
            existing.credentialID === credentialID)
        if (!same) {
          markCohortIncomplete(session)
          session.ambiguous = true
          session.updatedAt = now
          return
        }
        if (existing.credentialID === undefined && credentialID !== undefined) {
          existing.credentialID = credentialID
        }
        if (existing.variant === undefined && variant !== undefined) {
          existing.variant = variant
        }
        matchStep(session, existing)
        session.updatedAt = now
        return
      }

      if (session.steps.size >= MAX_SESSION_STEPS) {
        markCohortIncomplete(session)
        session.ambiguous = true
        session.updatedAt = now
        return
      }
      if ([...session.steps.values()].some((step) => !step.terminal)) {
        session.ambiguous = true
      }
      const step: StepRecord = {
        assistantMessageID,
        agent,
        providerID,
        modelID,
        terminal: false,
        consumed: false,
        ...(credentialID !== undefined ? { credentialID } : {}),
        ...(variant !== undefined ? { variant } : {}),
      }
      session.steps.set(assistantMessageID, step)
      matchStep(session, step)
      session.updatedAt = now
    }

    const resolveUsageCredential = (
      sessionID: string,
      session: SessionRecord,
      step: StepRecord,
      now: number,
    ): string | undefined => {
      if (step.terminal || step.providerID !== OPENAI) return undefined
      const request = step.request
      if (
        request === undefined ||
        request.terminal ||
        request.providerID !== OPENAI ||
        request.sessionID !== sessionID ||
        request.agent !== step.agent ||
        request.modelID !== step.modelID ||
        request.stepID !== step.assistantMessageID ||
        !session.requests.includes(request)
      ) {
        return undefined
      }
      if (request.credentialState !== 'ready') return undefined
      if (request.observedEpoch !== gate.epoch) return undefined
      const age = now - request.observedAt
      if (!(age >= 0 && age <= SNAPSHOT_TTL_MS)) return undefined
      const credentialID = acceptedOAuthID(request.observedCredentialID)
      if (credentialID === undefined) return undefined

      const cohort = usageCohorts.get(session)
      if (cohort !== undefined) {
        if (cohort.conflict || cohort.incomplete) return undefined
        if (
          cohort.credentialID !== undefined &&
          cohort.credentialID !== credentialID
        ) {
          return undefined
        }
      }

      if (step.credentialID !== undefined) {
        const stepCredentialID = acceptedOAuthID(step.credentialID)
        if (
          stepCredentialID === undefined ||
          stepCredentialID !== credentialID
        ) {
          return undefined
        }
      }

      for (const other of session.requests) {
        if (other === request) continue
        if (
          other.agent !== step.agent ||
          other.providerID !== step.providerID ||
          other.modelID !== step.modelID
        ) {
          continue
        }
        if (other.terminal) return undefined
        if (other.credentialState !== 'ready') return undefined
        if (other.observedEpoch !== gate.epoch) return undefined
        const otherAge = now - other.observedAt
        if (!(otherAge >= 0 && otherAge <= SNAPSHOT_TTL_MS)) {
          return undefined
        }
        const otherCredentialID = acceptedOAuthID(other.observedCredentialID)
        if (
          otherCredentialID === undefined ||
          otherCredentialID !== credentialID
        ) {
          return undefined
        }
      }

      for (const otherStep of session.steps.values()) {
        if (otherStep === step) continue
        if (
          otherStep.agent !== step.agent ||
          otherStep.providerID !== step.providerID ||
          otherStep.modelID !== step.modelID
        ) {
          continue
        }
        if (otherStep.terminal) continue
        if (otherStep.credentialID !== undefined) {
          const otherStepCredentialID = acceptedOAuthID(otherStep.credentialID)
          if (
            otherStepCredentialID === undefined ||
            otherStepCredentialID !== credentialID
          ) {
            return undefined
          }
        }
      }

      return credentialID
    }

    const observeStepTerminal = (
      sessionID: string,
      session: SessionRecord,
      step: StepRecord,
      failed: boolean,
      tokens: unknown,
      now: number,
    ): void => {
      try {
        const credentialID = resolveUsageCredential(
          sessionID,
          session,
          step,
          now,
        )
        observeTerminal(
          sessionID,
          step.assistantMessageID,
          credentialID,
          failed,
          tokens,
        )
      } catch {
        // Usage observation is best-effort and must not affect rotation.
      }
    }

    /**
     * A `provider.auth` error about `api.responses.write` is transient: it is
     * emitted while OpenCode is still reloading the freshly activated pool and
     * the native provider sends the Codex OAuth token to the plain OpenAI API.
     * It is not a quota: schedule a same-target continuation without rotating.
     */
    const recoverPoolScopeFailure = (
      errorType: string,
      error: Record<string, unknown>,
      seedBase: RecoverySeedBase,
      failureAt: number,
    ): boolean => {
      // Only the Codex pool patch reaches this race, and only when the
      // pool-scope recovery patch is on.
      if (!poolScopeRecoveryEnabled() || !codexPoolEnabled()) return false
      if (errorType !== POOL_SCOPE_AUTH_TYPE) return false
      if (!errorText(error).includes(POOL_SCOPE_SCOPE_MARKER)) return false
      void (async () => {
        try {
          const active = await port.active()
          if (disabled) return
          if (asProfile(active)?.id !== CODEX_POOL_ID) return
          try {
            scheduleRecovery(seedBase, CODEX_POOL_ID, failureAt)
          } catch {
            // Continuation scheduling is best-effort.
          }
        } catch {
          // The active lookup is best-effort; auth errors never rotate.
        }
      })()
      return true
    }

    /**
     * The host reported that the active credential's sign-in expired or was
     * revoked. Never a quota: remember the credential as blocked, keep it out of
     * every candidate pool and let the policy rotate away through a synthetic
     * `provider.auth-revoked` failure. Returns whether the failure was handled.
     */
    const recoverRevokedAuthFailure = (
      errorType: string,
      error: Record<string, unknown>,
      seedBase: RecoverySeedBase,
      failureAt: number,
    ): boolean => {
      if (!authGuardEnabled()) return false
      if (errorType !== POOL_SCOPE_AUTH_TYPE) return false
      if (!AUTH_REVOKED_MARKER.test(errorText(error))) return false
      void (async () => {
        try {
          const active = await port.active()
          if (disabled) return
          const id = asProfile(active)?.id
          if (id === undefined || id.length === 0) return
          await blockAuthCredential(id)
          gate.blockedUntil?.set(id, Date.now() + BLOCKED_FAR_FUTURE_MS)
          try {
            await dispatchQuota(
              {
                providerID: OPENAI,
                type: AUTH_REVOKED_TYPE,
                observedCredentialID: id,
                observedEpoch: gate.epoch,
                observedAt: failureAt,
              },
              seedBase,
              failureAt,
            )
          } catch {
            // Rotation away from a revoked credential is best-effort.
          }
        } catch {
          // The active lookup is best-effort; auth errors never raise.
        }
      })()
      return true
    }

    const handleStepFailed = (
      data: unknown,
      failureAtOverride?: number,
    ): void => {
      if (!isRecord(data) || !isRecord(data.error)) return
      if (typeof data.error.type !== 'string') return
      const sessionID = text(data.sessionID)
      const assistantMessageID = text(data.assistantMessageID)
      if (sessionID.length === 0 || assistantMessageID.length === 0) return
      clearRetryMarker(sessionID, assistantMessageID)
      clearDeferredQuota(sessionID, assistantMessageID)

      const errorType = data.error.type
      const quota = isQuotaType(errorType)
      const now = failureAtOverride ?? Date.now()
      pruneSessions(now)
      pruneRetired(now)
      if (now < globalQuarantineUntil) {
        if (quota) emit({ reason: 'quarantine' })
        return
      }
      const retirement = retired.get(sessionID)
      if (retirement !== undefined && retirement.expiresAt > now) {
        if (retirement.stepIDs.has(assistantMessageID)) {
          if (quota) emit({ reason: 'retired' })
          return
        }
        if (retirement.uncertain) {
          if (quota) emit({ reason: 'quarantine' })
          return
        }
      }

      const session = sessions.get(sessionID)
      if (session === undefined) {
        if (quota) emit({ reason: 'unmatched-missing' })
        return
      }
      const step = session.steps.get(assistantMessageID)
      if (step === undefined || step.terminal) {
        if (quota) emit({ reason: 'unmatched-missing' })
        return
      }

      const buildSeedBase = (): RecoverySeedBase => {
        const observedGoal = goals.get(sessionID)
        return {
          sessionID,
          assistantMessageID,
          agent: step.agent,
          model: {
            providerID: step.providerID,
            id: step.modelID,
            ...(step.variant !== undefined ? { variant: step.variant } : {}),
          },
          ...(observedGoal !== undefined
            ? { goalExpectedID: observedGoal.id }
            : {}),
          goalOtherMark: goalOtherEvents.get(sessionID) ?? 0,
          activityMark: activity.get(sessionID) ?? 0,
        }
      }

      if (session.ambiguous) {
        session.updatedAt = now
        step.consumed = true
        observeStepTerminal(sessionID, session, step, true, data.tokens, now)
        // Without the fallback-rotation patch an ambiguous session has no
        // observed credential to rotate from, so it is only reported.
        const fallback = fallbackRotationEnabled()
        const seedBase = fallback ? buildSeedBase() : undefined
        detachStep(sessionID, session, assistantMessageID, now)
        const remaining = sessions.get(sessionID)
        if (remaining !== undefined) remaining.updatedAt = now
        if (quota) {
          if (fallback && seedBase !== undefined) {
            void dispatchQuotaFromActive(errorType, seedBase, now, 'ambiguous')
          } else {
            emit({ reason: 'ambiguous' })
          }
        }
        return
      }

      const request = step.request
      let suppression:
        | 'unmatched-no-request'
        | 'unmatched-mismatch'
        | 'unmatched-epoch'
        | undefined
      if (quota) {
        if (request === undefined || request.terminal) {
          suppression = 'unmatched-no-request'
        } else if (
          request.sessionID !== sessionID ||
          request.agent !== step.agent ||
          request.providerID !== step.providerID ||
          request.modelID !== step.modelID ||
          request.stepID !== step.assistantMessageID
        ) {
          suppression = 'unmatched-mismatch'
        } else if (request.observedEpoch !== gate.epoch) {
          suppression = 'unmatched-epoch'
        } else if (request.credentialState === 'pending') {
          storeDeferredQuota(
            {
              requestID: request.id,
              sessionID,
              assistantMessageID,
              errorType,
              tokens: data.tokens,
              failureAt: now,
              expiresAt: now + SNAPSHOT_TTL_MS,
            },
            now,
          )
          return
        } else if (
          request.credentialState !== 'ready' ||
          typeof request.observedCredentialID !== 'string' ||
          request.observedCredentialID.length === 0
        ) {
          suppression = 'unmatched-mismatch'
        }
      }

      session.updatedAt = now
      step.consumed = true
      observeStepTerminal(sessionID, session, step, true, data.tokens, now)

      let failure: Failure | undefined
      const observedID =
        request !== undefined
          ? acceptedOAuthID(request.observedCredentialID)
          : undefined
      // Late normalization: the step id may have been stored before the Codex
      // pool cache was warm, so map it again on the same logical id space.
      const stepCredentialID =
        step.credentialID !== undefined
          ? (acceptedOAuthID(step.credentialID) ?? step.credentialID)
          : undefined
      if (
        quota &&
        suppression === undefined &&
        observedID !== undefined &&
        request !== undefined &&
        request.credentialState === 'ready'
      ) {
        failure = {
          providerID: OPENAI,
          type: errorType,
          observedCredentialID: observedID,
          observedEpoch: request.observedEpoch,
          observedAt: request.observedAt,
          ...(stepCredentialID !== undefined ? { stepCredentialID } : {}),
        }
      }
      const seedBase = buildSeedBase()

      detachStep(sessionID, session, assistantMessageID, now)
      const remaining = sessions.get(sessionID)
      if (remaining !== undefined) {
        remaining.updatedAt = now
      }

      if (now < globalQuarantineUntil) {
        if (quota) emit({ reason: 'quarantine' })
        return
      }
      if (!quota) {
        // A revoked sign-in is remembered and rotated away; anything else is at
        // most the transient pool reload race, which never rotates.
        if (
          recoverRevokedAuthFailure(
            errorType,
            data.error as Record<string, unknown>,
            seedBase,
            now,
          )
        ) {
          return
        }
        recoverPoolScopeFailure(errorType, data.error, seedBase, now)
        return
      }
      if (suppression !== undefined) {
        if (fallbackRotationEnabled()) {
          void dispatchQuotaFromActive(errorType, seedBase, now, suppression)
        } else {
          emit({ reason: suppression })
        }
        return
      }
      if (failure === undefined) {
        if (fallbackRotationEnabled()) {
          void dispatchQuotaFromActive(
            errorType,
            seedBase,
            now,
            'unmatched-mismatch',
          )
        } else {
          emit({ reason: 'unmatched-mismatch' })
        }
        return
      }
      void dispatchQuota(failure, seedBase, now)
    }

    const handleStepEnded = (data: unknown): void => {
      if (!isRecord(data)) return
      const sessionID = text(data.sessionID)
      const assistantMessageID = text(data.assistantMessageID)
      if (sessionID.length === 0 || assistantMessageID.length === 0) return
      clearRetryMarker(sessionID, assistantMessageID)
      clearDeferredQuota(sessionID, assistantMessageID)

      const now = Date.now()
      pruneSessions(now)
      pruneRetired(now)
      if (now < globalQuarantineUntil) return
      const retirement = retired.get(sessionID)
      if (
        retirement !== undefined &&
        retirement.expiresAt > now &&
        (retirement.uncertain || retirement.stepIDs.has(assistantMessageID))
      ) {
        return
      }
      const session = sessions.get(sessionID)
      if (session === undefined) return
      const step = session.steps.get(assistantMessageID)
      if (step === undefined) return

      session.updatedAt = now
      const failed = data.finish === 'error'
      // A completed step proves the credential works again: drop its backoff.
      if (!failed && backoffEnabled()) {
        const raw = step.credentialID ?? step.request?.observedCredentialID
        const id =
          typeof raw === 'string' ? (acceptedOAuthID(raw) ?? raw) : undefined
        if (id !== undefined) gate.failureCounts?.delete(id)
      }
      const request = step.request
      const observedCredentialID =
        request === undefined
          ? undefined
          : acceptedOAuthID(request.observedCredentialID)
      const stepCredentialID =
        step.credentialID === undefined
          ? undefined
          : acceptedOAuthID(step.credentialID)
      if (
        data.finish === 'stop' &&
        !step.terminal &&
        step.assistantMessageID === assistantMessageID &&
        request !== undefined &&
        !request.terminal &&
        step.request === request &&
        session.requests.includes(request) &&
        request.sessionID === sessionID &&
        request.stepID === assistantMessageID &&
        request.agent === step.agent &&
        request.providerID === step.providerID &&
        request.modelID === step.modelID &&
        request.observedEpoch === gate.epoch &&
        request.credentialState === 'ready' &&
        observedCredentialID !== undefined &&
        observedCredentialID === gate.lastActivatedID &&
        (step.credentialID === undefined ||
          stepCredentialID === observedCredentialID)
      ) {
        resetChain(gate)
      }
      observeStepTerminal(
        sessionID,
        session,
        step,
        failed,
        data.tokens,
        now,
      )
      detachStep(sessionID, session, assistantMessageID, now)
      const remaining = sessions.get(sessionID)
      if (remaining !== undefined) {
        remaining.updatedAt = now
      }
    }

    const handleIdle = (data: unknown): void => {
      if (!isRecord(data)) return
      const sessionID = text(data.sessionID)
      if (sessionID.length === 0) return
      const now = Date.now()
      pruneRetired(now)
      const session = sessions.get(sessionID)
      if (session !== undefined) {
        const stepIDs: string[] = []
        for (const [id, step] of session.steps) {
          if (!step.terminal) stepIDs.push(id)
        }
        if (stepIDs.length > 0) {
          mergeRetirement(sessionID, stepIDs, false, now)
        }
      }
      sessions.delete(sessionID)
      clearSessionRetryState(sessionID)
      clearSessionDeferredQuotas(sessionID)
      const retirement = retired.get(sessionID)
      if (retirement !== undefined) {
        retirement.uncertain = false
        if (retirement.stepIDs.size === 0) retired.delete(sessionID)
      }
      triggerPending(sessionID)
      // No tracked OpenAI session is left, so switching the credential cannot
      // pull it out from under an in-flight request.
      if (sessions.size === 0) {
        void maybeReturnToTokenSharing().catch(() => undefined)
      }
    }

    const handleEvent = (event: unknown): void => {
      if (disabled || !isRecord(event)) return
      const data = event.data
      switch (event.type) {
        case 'credential.switched':
          handleCredentialSwitched(data)
          return
        case 'credential.updated':
          handleCredentialUpdated(data)
          return
        case 'session.step.started':
          handleStepStarted(data)
          return
        case 'session.step.failed':
          handleStepFailed(data)
          return
        case 'session.step.ended':
          handleStepEnded(data)
          return
        case 'session.retry.scheduled':
          handleRetryScheduled(data)
          return
        case 'session.idle':
          handleIdle(data)
          return
        case 'rpc.opencode.goal.changed': {
          const created = event.created
          handleGoalChanged(
            data,
            typeof created === 'number' && Number.isFinite(created)
              ? created
              : undefined,
          )
          return
        }
        default:
          return
      }
    }

    const onModelRequest = async (event: unknown): Promise<void> => {
      if (disabled || !isRecord(event)) return
      const requestSessionID = text(event.sessionID)
      bumpActivity(requestSessionID)
      if (event.kind !== 'primary') return
      if (!isRecord(event.model) || event.model.providerID !== OPENAI) return
      const sessionID = requestSessionID
      const agent = text(event.agent)
      const modelID = text(event.model.id)
      if (
        sessionID.length === 0 ||
        agent.length === 0 ||
        modelID.length === 0
      ) {
        return
      }

      const observedEpoch = gate.epoch
      const observedAt = Date.now()
      const request = reserveRequest(
        sessionID,
        agent,
        modelID,
        observedEpoch,
        observedAt,
        text(event.assistantMessageID),
      )
      if (request === undefined) return

      let active: unknown
      try {
        active = await port.active()
      } catch {
        active = undefined
      }
      if (disabled) return
      const profile = asProfile(active)
      completeRequest(request, profile?.id)
    }

    const controller = new AbortController()
    let hookHandle: unknown
    let hookDisposed = false

    const disposeHook = (): unknown => {
      if (hookDisposed || hookHandle === undefined) return undefined
      hookDisposed = true
      const handle = hookHandle
      try {
        if (typeof handle === 'function') return handle()
        if (isRecord(handle)) {
          if (typeof handle.dispose === 'function') {
            return handle.dispose.call(handle)
          }
          const asyncDispose = Reflect.get(handle, Symbol.asyncDispose)
          if (typeof asyncDispose === 'function') {
            return asyncDispose.call(handle)
          }
          const dispose = Reflect.get(handle, Symbol.dispose)
          if (typeof dispose === 'function') {
            return dispose.call(handle)
          }
        }
      } catch {
        return undefined
      }
      return undefined
    }

    const stop = (): unknown => {
      if (!disabled) {
        disabled = true
        invalidate(gate)
        for (const pending of pendingRecoveries.values()) {
          if (pending.timer !== undefined) {
            clearTimeout(pending.timer)
            pending.timer = undefined
          }
          if (pending.kick !== undefined) {
            clearTimeout(pending.kick)
            pending.kick = undefined
          }
        }
        pendingRecoveries.clear()
        goals.clear()
        goalWatermarks.clear()
        goalOtherEvents.clear()
        recoveryClaims.clear()
        activity.clear()
        clearAllRetryState()
        clearAllDeferredQuotas()
        sessions.clear()
        retired.clear()
        globalQuarantineUntil = 0
        try {
          controller.abort()
        } catch {
          // Abort is best-effort; cleanup still completes.
        }
      }
      const result = disposeHook()
      if (isThenable(result)) {
        void Promise.resolve(result).catch(() => {})
      }
      return result
    }

    let stream: AsyncIterable<unknown>
    try {
      stream = ctx.event.subscribe({
        signal: controller.signal,
        types: [
          'credential.switched',
          'credential.updated' as any,
          'session.step.started',
          'session.step.failed',
          'session.step.ended',
          'session.retry.scheduled' as any,
          'session.idle',
          'rpc.opencode.goal.changed' as any,
        ],
      }) as AsyncIterable<unknown>
    } catch (error) {
      stop()
      throw error
    }

    void (async () => {
      try {
        for await (const event of stream) {
          if (disabled) break
          handleEvent(event)
        }
        if (!disabled) stop()
      } catch {
        if (!disabled) stop()
      }
    })()

    try {
      hookHandle = await ctx.session.hook(
        'model.request',
        async (event: unknown) => {
          await onModelRequest(event)
        },
        { providerID: 'openai' },
      )
    } catch (error) {
      stop()
      throw error
    }

    if (disabled) {
      const result = disposeHook()
      if (isThenable(result)) {
        void Promise.resolve(result).catch(() => {})
      }
    }

    return async () => {
      const result = stop()
      if (isThenable(result)) {
        try {
          await result
        } catch {
          // Cleanup is best-effort.
        }
      }
    }
  },
})
