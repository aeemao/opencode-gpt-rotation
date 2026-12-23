/**
 * opencode-gpt-rotation plugin.
 *
 * Observes primary OpenAI model requests and session step events without
 * reading request/response bodies or credentials directly, and delegates any
 * explicit usage-limit rotation to the pure policy in ./policy.ts.
 */
import { randomBytes } from 'node:crypto'
import { Plugin } from '@opencode/plugin'
import {
  activateManual,
  activateNext,
  asProfile,
  CODEX_POOL_ID,
  invalidate,
  poolRateLimitEligible,
  readActive,
  resetChain,
  rotateConfirmed,
  SNAPSHOT_TTL_MS,
  SWITCH_COOLDOWN_MS,
  type Failure,
  type Gate,
  type ManualPort,
  type ManualSelection,
  type Port,
  type RotationResult,
} from './policy.ts'
import {
  classifyFailure,
  confirmAccountFailure,
  type AccountConfirmation,
  type Classification,
  type FailureCause,
  type FailureSource,
  type RotationCause,
} from './failure.ts'
import {
  localReporter,
  type RecoveryEvidence,
  type RecoveryReason,
} from './reporting.ts'
import { isStaleReason } from './stale-reasons.ts'
import { localUsage } from './usage.ts'
import {
  GOAL_SETTLE_MS,
  RECOVERY_TEXT,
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
  codexPoolMembers,
  dashboardEnabled,
  codexPoolEnabled,
  fallbackRotationEnabled,
  patchesEnabled,
  poolScopeRecoveryEnabled,
  preferTokenSharingEnabled,
  recoveryTimeoutMS,
  rotationExcludeMembers,
  syntheticUserEnabled,
} from './flags.ts'
import { dataDirectory } from './paths.ts'
import {
  blockAuthCredential,
  loadBlockedAuth,
  unblockAuthCredential,
} from './guard.ts'
import {
  startDashboard,
  type DashboardHandle,
  type DashboardHost,
  type LiveProfile,
  type LiveView,
  type NextReply,
  type NextRequest,
  type SwitchReply,
  type SwitchRequest,
} from './dashboard-control.ts'
import {
  parsePreferencePatch,
  parsePreferences,
  type PreferencePatch,
  type Preferences,
} from './preferences.ts'
import type { ErrorDisposition, ErrorEntry } from './dashboard-history.ts'

const GATE_KEY = Symbol.for('openai-oauth-rotation.v1')
const ROTATION_CONTROL_KEY = Symbol.for('openai-oauth-rotation.control.v1')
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
const AUTO_SWITCH_TTL_MS = 30_000
const EVENT_DEDUP_LIMIT = 4096
const EVENT_DEDUP_TTL_MS = 30 * 60_000
const DASHBOARD_REVISION_TTL_MS = 30_000
const DASHBOARD_MAX_REVISIONS = 256
const MAX_CAPTURED_INTERRUPTIONS = 256
const MAX_PROFILE_LABEL_LENGTH = 200
const MAX_PROFILE_ORDINAL = 1_000_000
const AUTH_REVOKED_MARKER = /sign-in has expired or was revoked|Connect again/i
const BLOCKED_FAR_FUTURE_MS = 365 * 24 * 60 * 60 * 1000
/** Pool settle window before an `api.responses.write` recovery is scheduled. */
const CODEX_POOL_SETTLE_MS = 2000
/** Failure class carrying a missing OAuth scope. */
const POOL_SCOPE_AUTH_TYPE = 'provider.auth'
/** The only scope marker that justifies a pool-scope recovery. */
const POOL_SCOPE_SCOPE_MARKER = 'api.responses.write'
/** The only structured pool code that may promote a generic rate limit. */
const POOL_ALL_ACCOUNTS_RATE_LIMITED = 'all_accounts_rate_limited'

const EVENT_DEDUP_KEY = Symbol.for('openai-oauth-rotation.event-dedup.v1')
const DASHBOARD_STATE_KEY = Symbol.for('openai-oauth-rotation.dashboard.v1')
const INTERRUPTION_STORE_KEY = Symbol.for(
  'openai-oauth-rotation.interruptions.v1',
)

const HISTORICAL_CONTROL = Symbol.for(
  'openai-oauth-rotation.historical-control.v1',
)

type HistoricalControl = {
  owner: object
  settle?: (safe: boolean) => void
  timer?: ReturnType<typeof setTimeout>
}

type HistoricalBarrier = NonNullable<Gate['historicalCheck']> & {
  [HISTORICAL_CONTROL]?: HistoricalControl
}

function createHistoricalBarrier(
  id: string,
  target: string,
  epoch: number,
  owner: object,
): HistoricalBarrier {
  let settle!: (value: boolean) => void
  const settled = new Promise<boolean>((resolve) => {
    settle = resolve
  })
  const control: HistoricalControl = { owner, settle }
  const barrier: HistoricalBarrier = {
    id,
    target,
    epoch,
    settled,
    [HISTORICAL_CONTROL]: control,
  }
  return barrier
}

function armHistoricalTimeout(
  barrier: HistoricalBarrier,
  delay: number,
  run: () => void,
): void {
  const control = barrier[HISTORICAL_CONTROL]
  if (control === undefined) return
  const existing = control.timer
  if (existing !== undefined) clearTimeout(existing)
  const timer = setTimeout(
    () => {
      if (control.timer !== timer) return
      delete control.timer
      run()
    },
    Math.max(0, delay),
  )
  control.timer = timer
}

function settleHistoricalBarrier(
  barrier: HistoricalBarrier,
  value: boolean,
): void {
  const control = barrier[HISTORICAL_CONTROL]
  if (control === undefined) return
  const timer = control.timer
  if (timer !== undefined) {
    clearTimeout(timer)
    delete control.timer
  }
  if (!value) delete barrier.resetOnSafe
  const settle = control.settle
  if (settle === undefined) return
  delete control.settle
  settle(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** Flattened, sanitized text of an error payload: message, detail and code. */
function errorText(error: unknown): string {
  if (typeof error === 'string') return error
  if (typeof error !== 'object' || error === null) return ''
  const record = error as Record<string, unknown>
  return [record.message, record.detail, record.code]
    .filter((v) => typeof v === 'string')
    .join(' ')
}

/**
 * Account-rejection markers that may unlock the opt-in fallback. The list
 * stays short and exact: a plain `stop` classification, or any other provider
 * error shape, never qualifies on its own.
 */
const FALLBACK_REJECTION_MARKERS = [
  'subscription_sharing_usage_limit_exceeded',
] as const

/** A marker only counts as a whole token, never as part of a longer code. */
const MARKER_TOKEN_CHAR = /[a-z0-9_]/

function carriesExactMarker(haystack: string, marker: string): boolean {
  let from = 0
  for (;;) {
    const at = haystack.indexOf(marker, from)
    if (at < 0) return false
    const before = at > 0 ? haystack[at - 1] : ''
    const after = haystack.slice(at + marker.length, at + marker.length + 1)
    if (!MARKER_TOKEN_CHAR.test(before) && !MARKER_TOKEN_CHAR.test(after)) {
      return true
    }
    from = at + 1
  }
}

/**
 * The one positive predicate shared by both fallback paths.
 *
 * It accepts only the shape the classifier itself confirmed as a plain
 * `provider-error` stop — `provider.error` / `provider.internal` or a 5xx —
 * and only when the sanitized text carries a marker as a whole token.
 * `errorText` folds `message`, `detail` and `code`, so a record `code` counts,
 * but only exactly.
 *
 * Every denial the classifier owns maps to another stop cause: `403` is
 * `forbidden`, country/region is `region-restricted`, network is `transport`,
 * a timeout is `timeout`, a generic `429` or rate-limit code is `rate-limit`,
 * an arbitrary code or an unknown shape is `unknown`, a malformed one is
 * `invalid-error`, and an auth failure is `confirm-account` or `eligible`.
 * None of them can be overridden by rejection text, and an eligible quota
 * keeps its own independent path instead of being duplicated here.
 */
function fallbackRejectionSignal(
  classification: Classification,
  error: unknown,
): boolean {
  if (classification.decision !== 'stop') return false
  if (classification.cause !== 'provider-error') return false
  const haystack = errorText(error).toLowerCase()
  if (haystack.length === 0) return false
  return FALLBACK_REJECTION_MARKERS.some((marker) =>
    carriesExactMarker(haystack, marker),
  )
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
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
    // Legacy gates without chain metadata keep live exclusions; only prune
    // entries whose expiry is missing, invalid or already past.
    if (existing.chainExpiresAt === undefined) {
      const now = Date.now()
      for (const [id, until] of gate.excludedUntil) {
        if (
          typeof until !== 'number' ||
          !Number.isFinite(until) ||
          until <= now
        ) {
          gate.excludedUntil.delete(id)
        }
      }
    }
    // Gates written by an older module lack the hard blocks and the backoff
    // counters; both are plain maps on the shared gate.
    if (!(existing.blockedUntil instanceof Map)) {
      gate.blockedUntil = new Map<string, number>()
    }
    if (!(existing.failureCounts instanceof Map)) {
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

type RotationControl = {
  generation: number
  preferences?: Preferences
  preferencesStatus: 'valid' | 'invalid' | 'legacy'
  changing: boolean
  writes: Promise<void>
  traversal?: TraversalState
}

function validTraversalShape(value: unknown): value is TraversalState {
  if (!isRecord(value)) return false
  if (typeof value.owner !== 'object' || value.owner === null) return false
  if (
    typeof value.generation !== 'number' ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 0
  ) {
    return false
  }
  if (!isRecord(value.binding)) return false
  if (typeof value.sessionID !== 'string' || value.sessionID.length === 0) {
    return false
  }
  if (typeof value.deadline !== 'number' || !Number.isFinite(value.deadline)) {
    return false
  }
  if (
    typeof value.expectedEpoch !== 'number' ||
    !Number.isSafeInteger(value.expectedEpoch) ||
    value.expectedEpoch < 0
  ) {
    return false
  }
  if (typeof value.currentID !== 'string' || value.currentID.length === 0) {
    return false
  }
  if (!(value.members instanceof Set) || !(value.visited instanceof Set)) {
    return false
  }
  for (const member of value.members) {
    if (typeof member !== 'string') return false
  }
  for (const visited of value.visited) {
    if (typeof visited !== 'string') return false
  }
  if (
    value.phase !== 'dispatching' &&
    value.phase !== 'recovering' &&
    value.phase !== 'awaiting-result'
  ) {
    return false
  }
  if (
    value.expectedRecoveryID !== undefined &&
    typeof value.expectedRecoveryID !== 'string'
  ) {
    return false
  }
  if (
    value.expectedRecoveryMessageID !== undefined &&
    typeof value.expectedRecoveryMessageID !== 'string'
  ) {
    return false
  }
  if (
    value.expectedRecoveryText !== undefined &&
    typeof value.expectedRecoveryText !== 'string'
  ) {
    return false
  }
  if (
    value.activeRequestID !== undefined &&
    (typeof value.activeRequestID !== 'number' ||
      !Number.isSafeInteger(value.activeRequestID) ||
      value.activeRequestID <= 0)
  ) {
    return false
  }
  if (
    value.expectedStepID !== undefined &&
    typeof value.expectedStepID !== 'string'
  ) {
    return false
  }
  if (value.request !== undefined) {
    if (!isRecord(value.request)) return false
    if (!isRecord(value.request.failure)) return false
    if (
      typeof value.request.cause !== 'string' ||
      !isRecord(value.request.seedBase) ||
      typeof value.request.failureAt !== 'number' ||
      !Number.isFinite(value.request.failureAt)
    ) {
      return false
    }
  }
  return true
}

function sharedRotationControl(): RotationControl {
  const existing = Reflect.get(globalThis, ROTATION_CONTROL_KEY)
  if (
    isRecord(existing) &&
    typeof existing.generation === 'number' &&
    Number.isSafeInteger(existing.generation) &&
    existing.generation >= 0 &&
    typeof existing.changing === 'boolean' &&
    isThenable(existing.writes) &&
    (existing.preferences === undefined ||
      parsePreferences(existing.preferences) !== undefined)
  ) {
    const control = existing as unknown as RotationControl
    if (
      control.preferencesStatus !== 'valid' &&
      control.preferencesStatus !== 'invalid' &&
      control.preferencesStatus !== 'legacy'
    ) {
      control.preferencesStatus =
        control.preferences !== undefined ? 'valid' : 'legacy'
    }
    if (control.preferencesStatus === 'valid') {
      const canonical =
        control.preferences === undefined
          ? undefined
          : parsePreferences(control.preferences)
      if (canonical === undefined) {
        control.preferences = undefined
        control.preferencesStatus = 'invalid'
      } else {
        control.preferences = canonical
      }
    } else {
      control.preferences = undefined
    }
    if (control.traversal !== undefined) {
      const traversal: unknown = control.traversal
      const gate = sharedGate()
      if (!validTraversalShape(traversal)) {
        delete control.traversal
      } else {
        const committedOneStep =
          traversal.phase === 'dispatching' &&
          gate.epoch === traversal.expectedEpoch + 1
        if (
          traversal.generation !== control.generation ||
          traversal.deadline <= Date.now() ||
          (traversal.expectedEpoch !== gate.epoch && !committedOneStep)
        ) {
          delete control.traversal
        }
      }
    }
    return control
  }
  const control: RotationControl = {
    generation: 0,
    preferencesStatus: 'invalid',
    changing: false,
    writes: Promise.resolve(),
  }
  Reflect.set(globalThis, ROTATION_CONTROL_KEY, control)
  return control
}

function invalidateRotationPreferences(control: RotationControl): void {
  control.generation += 1
  delete control.traversal
  try {
    delete sharedGate().verifiedTraversal
  } catch {
    // Best-effort.
  }
  try {
    const state = Reflect.get(globalThis, DASHBOARD_STATE_KEY)
    if (isRecord(state) && state.revisions instanceof Map) {
      state.revisions.clear()
    }
  } catch {
    // Best-effort.
  }
}

function automaticTraversalAllowed(control: RotationControl): boolean {
  if (control.preferencesStatus === 'valid') {
    return control.preferences?.automaticTraversal === true
  }
  if (control.preferencesStatus === 'legacy') {
    return !dashboardEnabled()
  }
  return false
}

async function readStoredRotationPreferences(
  observer: ReturnType<typeof localUsage> | undefined,
): Promise<Preferences | undefined> {
  if (observer === undefined) return undefined
  const read = observer.getPreferences
  if (typeof read !== 'function') return undefined
  try {
    const value: unknown = await read.call(observer)
    return parsePreferences(value)
  } catch {
    return undefined
  }
}

async function readRotationPreferences(
  observer: ReturnType<typeof localUsage> | undefined,
): Promise<Preferences | undefined> {
  const control = sharedRotationControl()
  if (observer === undefined) {
    control.preferences = undefined
    control.preferencesStatus = 'invalid'
    return undefined
  }
  const read = observer.getPreferences
  if (typeof read !== 'function') {
    control.preferences = undefined
    control.preferencesStatus = 'legacy'
    return undefined
  }
  let preferences: Preferences | undefined
  try {
    const value: unknown = await read.call(observer)
    preferences = parsePreferences(value)
  } catch {
    preferences = undefined
  }
  if (preferences === undefined) {
    control.preferences = undefined
    control.preferencesStatus = 'invalid'
    return undefined
  }
  control.preferences = preferences
  control.preferencesStatus = 'valid'
  return preferences
}

async function updateRotationPreferences(
  observer: ReturnType<typeof localUsage> | undefined,
  patch: PreferencePatch,
): Promise<Preferences | undefined> {
  let validated: PreferencePatch | undefined
  try {
    validated = parsePreferencePatch(patch)
  } catch {
    validated = undefined
  }
  if (validated === undefined) return undefined
  if (observer === undefined) return undefined
  const update = observer.updatePreferences
  if (typeof update !== 'function') return undefined
  const control = sharedRotationControl()
  const previous = control.writes
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(
    () => gate,
    () => gate,
  )
  control.writes = tail
  control.changing = true
  try {
    await previous.catch(() => undefined)
    if (validated.automaticTraversal !== undefined) {
      const before = control.preferences?.automaticTraversal === true
      if (before !== validated.automaticTraversal) {
        invalidateRotationPreferences(control)
      }
    }
    let result: Preferences | undefined
    try {
      const value: unknown = await update.call(observer, validated)
      result = parsePreferences(value)
    } catch {
      result = undefined
    }
    if (result !== undefined) {
      control.preferences = result
      control.preferencesStatus = 'valid'
      return result
    }
    await readRotationPreferences(observer)
    return undefined
  } finally {
    release()
    if (control.writes === tail) control.changing = false
  }
}

type ObservationAuthority = Readonly<{
  generation: number
  allowed: boolean
}>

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
  traversalGrant?: TraversalState
  autoAuthority?: ObservationAuthority
}

type StepRecord = {
  assistantMessageID: string
  agent: string
  providerID: string
  modelID: string
  readonly observedEpoch: number
  readonly observedAt: number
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

type Observation = {
  source: FailureSource
  at: number
  profile: number | null
  cause: FailureCause
  disposition: ErrorDisposition
  entry: ErrorEntry
  handle?: number
}

type DeferredQuota = {
  requestID: number
  sessionID: string
  assistantMessageID: string
  errorType: string
  tokens: unknown
  failureAt: number
  expiresAt: number
  classification: Classification
  observation?: Observation
  authority?: ObservationAuthority
}

type UsageCohort = {
  credentialID?: string
  conflict: boolean
  incomplete: boolean
}

type Retirement = {
  stepExpiries: Map<string, number>
  uncertainUntil: number
}

type Report =
  | { reason: 'quota'; result: RotationResult }
  | RecoveryEvidence
  | {
      reason: 'observed-error'
      source: FailureSource
      cause: FailureCause
      profile?: number
    }
  | {
      reason: 'rotation-exhausted'
      profiles: number
      category: 'quota' | 'account' | 'mixed'
    }
  | {
      reason: 'stale-detail'
      detail: string
    }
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
        | 'fallback'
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
  recoveryID?: string
  traversalGrant?: TraversalState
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

type CapturedInterruptionEvidence = {
  failure: Failure
  cause?: RotationCause
}

type CapturedInterruption = {
  key: string
  sessionID: string
  assistantMessageID: string
  agent: string
  model: RecoveryCandidate['model']
  failureAt: number
  deadline: number
  activityMark: number
  goalExpectedID?: string
  goalOtherMark?: number
  owners: Set<object>
  activityMarks: Map<object, number>
  evidence?: CapturedInterruptionEvidence
}

type TerminalConfirmationClaim = {
  owner: object
  sessionID: string
  assistantMessageID: string
  agent: string
  providerID: string
  modelID: string
  variant?: string
  requestID: number
  requestObservedEpoch: number
  requestObservedAt: number
  observedCredentialID: string
  stepCredentialID?: string
  epoch: number
  failureAt: number
  failureObservedAt: number
  deadline: number
  activityMark: number
  session: SessionRecord
  request: RequestRecord
  sessionRetained: boolean
  retirementExpiry: number
}

type DashboardInterruptionBinding = {
  entry: CapturedInterruption
  key: string
  sessionID: string
  assistantMessageID: string
  agent: string
  model: RecoveryCandidate['model']
  failureAt: number
  deadline: number
  activityMark: number
  goalExpectedID?: string
  goalOtherMark?: number
}

type InterruptionStore = {
  version: 1
  entries: Map<string, CapturedInterruption>
}

type DashboardRevision = {
  owner: object
  epoch: number
  activeNumber: number
  activeID: string
  mapping: string
  issuedAt: number
  expiresAt: number
  interruption?: DashboardInterruptionBinding
}

type TraversalState = {
  owner: object
  generation: number
  binding: DashboardInterruptionBinding
  sessionID: string
  deadline: number
  expectedEpoch: number
  currentID: string
  members: ReadonlySet<string>
  visited: Set<string>
  phase: 'dispatching' | 'recovering' | 'awaiting-result'
  expectedRecoveryID?: string
  expectedRecoveryMessageID?: string
  expectedRecoveryText?: string
  activeRequestID?: number
  expectedStepID?: string
  request?: {
    failure: Failure
    cause: RotationCause
    seedBase: RecoverySeedBase
    failureAt: number
  }
}

type DashboardInventoryEntry = {
  id: string
  number: number
  activatable: boolean
  label?: string
}

type DashboardInventory = {
  entries: readonly DashboardInventoryEntry[]
  activeID: string | undefined
  activeNumber: number | undefined
  mapping: string
}

type DashboardOwnerState = {
  host: DashboardHost
  usage: ReturnType<typeof localUsage> | undefined
}

type SharedDashboardState = {
  gate: Gate
  owners: Map<object, DashboardOwnerState>
  activeOwner: object
  controller: AbortController
  handle?: DashboardHandle
  starting?: Promise<void>
  closing?: Promise<void>
  closed: boolean
  revisions: Map<string, DashboardRevision>
}

export default Plugin.define({
  id: 'opencode-gpt-rotation',
  async setup(ctx) {
    const gate = sharedGate()
    if (authGuardEnabled()) {
      try {
        const ids = await loadBlockedAuth()
        const until = Date.now() + BLOCKED_FAR_FUTURE_MS
        for (const id of ids) gate.blockedUntil?.set(id, until)
      } catch {
        // Guard state is best-effort: it never breaks setup.
      }
    }
    const observerToken = {}
    let disabled = false
    const sameCurrentEpoch = (
      step: StepRecord,
      request: RequestRecord,
    ): boolean =>
      step.observedEpoch === gate.epoch && request.observedEpoch === gate.epoch
    let usage: ReturnType<typeof localUsage> | undefined
    try {
      usage = localUsage()
    } catch {
      usage = undefined
    }
    try {
      await readRotationPreferences(usage)
    } catch {
      sharedRotationControl().preferences = undefined
    }

    // The Codex plugin owns a whole pool behind a few host OAuth credentials.
    // Membership is explicit (`OPENAI_OAUTH_CODEX_POOL_IDS`): the host exposes
    // no non-secret method id on a connection, so a listed id or label is the
    // only signal. Every member collapses into one logical `codex-pool`
    // profile; nothing here is active unless `OPENAI_OAUTH_CODEX_POOL` is on.
    /** How long a chosen pool representative stays valid before re-reading. */
    const CODEX_POOL_TTL_MS = 60_000
    /** Real credential ids known to belong to the pool. */
    const codexCredentialIDs = new Set<string>()
    let poolRepresentative: { id: string; at: number } | null = null

    const syntheticPoolProfile = (): unknown => ({
      type: 'credential',
      id: CODEX_POOL_ID,
      method: 'oauth',
    })

    const oauthCredentialID = (value: unknown): string | undefined => {
      if (!isRecord(value)) return undefined
      if (value.type !== 'credential') return undefined
      if (value.method !== 'oauth') return undefined
      const id = text(value.id)
      return id.length === 0 ? undefined : id
    }

    /** Explicit membership: the connection's id or label is a listed pool id. */
    const poolMembershipFor = (connection: unknown): boolean => {
      const members = codexPoolMembers()
      if (members.size === 0) return false
      if (!isRecord(connection)) return false
      const id = text(connection.id).trim().toLowerCase()
      if (id.length > 0 && members.has(id)) return true
      const label = text(connection.label).trim().toLowerCase()
      return label.length > 0 && members.has(label)
    }

    /**
     * Excluded credentials are never rotation targets; they stay activatable
     * manually. An empty exclude set returns the host array unchanged.
     */
    const withoutExcluded = (
      connections: readonly unknown[],
    ): readonly unknown[] => {
      const excluded = rotationExcludeMembers()
      if (excluded.size === 0) return connections
      return connections.filter((connection) => {
        if (!isRecord(connection)) return true
        const id = text(connection.id).trim().toLowerCase()
        if (id.length > 0 && excluded.has(id)) return false
        const label = text(connection.label).trim().toLowerCase()
        return !(label.length > 0 && excluded.has(label))
      })
    }

    /** The real credential id behind a pool member row. */
    const memberCredentialID = (connection: unknown): string | undefined => {
      const oauthID = oauthCredentialID(connection)
      if (oauthID !== undefined) return oauthID
      if (!isRecord(connection)) return undefined
      const id = text(connection.id).trim()
      return id.length === 0 ? undefined : id
    }

    const rememberPoolCredential = (id: string): void => {
      codexCredentialIDs.add(id)
      if (poolRepresentative === null) {
        poolRepresentative = { id, at: Date.now() }
      }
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

    /**
     * All pool members collapse into exactly one synthetic `codex-pool` entry
     * in place of the first member row; every other row stays exactly as the
     * host returned it, in the host's order. The host array is never mutated.
     *
     * Membership is collapsed before exclusions are applied: filtering the raw
     * host rows first would drop the member rows that the synthetic pool is
     * built from. The logical inventory is then filtered: an ordinary row is
     * dropped by its id or label, and the synthetic pool is dropped when
     * `codex-pool` itself or any member id/label is excluded.
     */
    const buildPoolInventory = async (): Promise<readonly unknown[]> => {
      const connections = await readIntegrationConnections()
      if (codexPoolMembers().size === 0) return withoutExcluded(connections)
      const logical: unknown[] = []
      const found = new Set<string>()
      const memberTokens = new Set<string>()
      const pool = syntheticPoolProfile()
      let placed = false
      for (const connection of connections) {
        if (!poolMembershipFor(connection)) {
          logical.push(connection)
          continue
        }
        if (isRecord(connection)) {
          const memberID = text(connection.id).trim().toLowerCase()
          if (memberID.length > 0) memberTokens.add(memberID)
          const memberLabel = text(connection.label).trim().toLowerCase()
          if (memberLabel.length > 0) memberTokens.add(memberLabel)
        }
        const id = memberCredentialID(connection)
        if (id !== undefined) found.add(id)
        if (!placed) {
          placed = true
          logical.push(pool)
        }
      }
      codexCredentialIDs.clear()
      for (const id of found) codexCredentialIDs.add(id)
      if (poolRepresentative !== null && !found.has(poolRepresentative.id)) {
        poolRepresentative = null
      }
      if (poolRepresentative === null) {
        const first = found.values().next()
        if (first.done !== true) {
          poolRepresentative = { id: first.value, at: Date.now() }
        }
      }
      const excluded = rotationExcludeMembers()
      if (excluded.size === 0) return logical
      let poolExcluded = excluded.has(CODEX_POOL_ID.toLowerCase())
      if (!poolExcluded) {
        for (const token of memberTokens) {
          if (excluded.has(token)) {
            poolExcluded = true
            break
          }
        }
      }
      return logical.filter((entry) => {
        if (entry === pool) return !poolExcluded
        if (!isRecord(entry)) return true
        const id = text(entry.id).trim().toLowerCase()
        if (id.length > 0 && excluded.has(id)) return false
        const label = text(entry.label).trim().toLowerCase()
        return !(label.length > 0 && excluded.has(label))
      })
    }

    /** The real pool credential to activate, refreshing a stale choice. */
    const poolActivationTarget = async (): Promise<string> => {
      const fresh =
        poolRepresentative !== null &&
        Date.now() - poolRepresentative.at <= CODEX_POOL_TTL_MS
      if (!fresh) {
        try {
          await buildPoolInventory()
        } catch {
          // Keep the previous representative, if any.
        }
      }
      const chosen = poolRepresentative
      if (chosen === null) {
        const first = codexCredentialIDs.values().next()
        if (first.done === true) {
          throw new Error('Codex pool credential is unavailable')
        }
        poolRepresentative = { id: first.value, at: Date.now() }
        return first.value
      }
      poolRepresentative = { id: chosen.id, at: Date.now() }
      return chosen.id
    }

    const port: Port = {
      active: async () => {
        const active: unknown =
          await ctx.integration.connection.active('openai')
        // No listed member: the raw active connection is reported as upstream.
        if (codexPoolMembers().size === 0) return active
        if (!poolMembershipFor(active)) return active
        const id = memberCredentialID(active)
        if (id === undefined) return active
        // A status-flagged active credential is never a usable profile.
        if (isRecord(active) && active.status !== undefined) return active
        rememberPoolCredential(id)
        return syntheticPoolProfile()
      },
      connections: async () => {
        if (codexPoolMembers().size === 0) {
          return withoutExcluded(await readIntegrationConnections())
        }
        return buildPoolInventory()
      },
      activate: async (credentialID) => {
        if (codexPoolMembers().size === 0 || credentialID !== CODEX_POOL_ID) {
          await ctx.credential.activate({ credentialID })
          return
        }
        // Never hand the synthetic id to the host: activate a real pool
        // credential and keep it as the representative for the next lap.
        await ctx.credential.activate({ credentialID: await poolActivationTarget() })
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

    // TEMPORARY diagnostics: name the check behind a stale quota suppression so
    // it can be attributed from `rotation.log` alone. Only a fixed allowlisted
    // code is reported, never a credential id or a raw reason string
    // (Invariant 8). An `unavailable` verdict carries its own fixed code; a
    // missing or unlisted code is not reported at all (fail closed).
    const emitStaleDetail = (result: {
      outcome: string
      why?: string
    }): void => {
      if (result.outcome === 'stale') {
        const raw: unknown = result.why
        const why = isStaleReason(raw) ? raw : 'unknown'
        emit({ reason: 'stale-detail', detail: `dispatch-stale:${why}` })
        return
      }
      if (result.outcome !== 'unavailable') return
      const raw: unknown = result.why
      if (!isStaleReason(raw)) return
      emit({ reason: 'stale-detail', detail: `dispatch-stale:${raw}` })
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

    const historySupported = (): boolean =>
      typeof usage?.recordError === 'function'

    const resolveProfileNumber = (
      credentialID: string | undefined,
    ): number | null => {
      if (credentialID === undefined || credentialID.length === 0) return null
      try {
        const numbers = usage?.profileNumbers?.([credentialID])
        if (!Array.isArray(numbers)) return null
        const value = numbers[0]
        return typeof value === 'number' && Number.isFinite(value) ? value : null
      } catch {
        return null
      }
    }

    const recordObservation = (input: {
      source: FailureSource
      at: number
      cause: FailureCause
      profile: number | null
      disposition: ErrorDisposition
    }): Observation | undefined => {
      const observer = usage
      if (
        observer === undefined ||
        typeof observer.recordError !== 'function'
      ) {
        return undefined
      }
      try {
        const entry: ErrorEntry = {
          kind: 'error',
          at: input.at,
          profile: input.profile,
          cause: input.cause,
          sources: [input.source],
          disposition: input.disposition,
        }
        const handle = observer.recordError(entry)
        emit({
          reason: 'observed-error',
          source: input.source,
          cause: input.cause,
          ...(input.profile !== null ? { profile: input.profile } : {}),
        })
        return {
          source: input.source,
          at: input.at,
          profile: input.profile,
          cause: input.cause,
          disposition: input.disposition,
          entry,
          ...(typeof handle === 'number' && Number.isFinite(handle)
            ? { handle }
            : {}),
        }
      } catch {
        return undefined
      }
    }

    const updateObservation = (
      observation: Observation | undefined,
      disposition: ErrorDisposition,
    ): void => {
      if (observation === undefined) return
      if (observation.disposition === disposition) return
      observation.disposition = disposition
      try {
        const observer = usage
        if (
          typeof observation.handle === 'number' &&
          observer !== undefined &&
          typeof observer.updateError === 'function'
        ) {
          observer.updateError(observation.handle, {
            ...observation.entry,
            disposition,
          })
        }
      } catch {
        // History updates are best-effort and must not affect rotation.
      }
    }

    const pruneEventDedup = (store: Map<string, number>, now: number): void => {
      for (const [key, at] of store) {
        if (now - at > EVENT_DEDUP_TTL_MS || now < at - EVENT_DEDUP_TTL_MS) {
          store.delete(key)
        }
      }
    }

    const eventDedupStore = (): Map<string, number> => {
      const existing = Reflect.get(globalThis, EVENT_DEDUP_KEY)
      if (existing instanceof Map) {
        return existing as Map<string, number>
      }
      const created = new Map<string, number>()
      try {
        Reflect.set(globalThis, EVENT_DEDUP_KEY, created)
      } catch {
        // Fall back to the local store when the shared slot is frozen.
      }
      return created
    }

    const claimEventIdentity = (identity: string, now: number): boolean => {
      const store = eventDedupStore()
      pruneEventDedup(store, now)
      if (store.has(identity)) return false
      if (store.size >= EVENT_DEDUP_LIMIT) {
        const oldest = store.keys().next().value
        if (oldest !== undefined) store.delete(oldest)
      }
      store.set(identity, now)
      return true
    }

    const seenEventIdentity = (identity: string, now: number): boolean => {
      const store = eventDedupStore()
      pruneEventDedup(store, now)
      return store.has(identity)
    }

    const eventIdentity = (
      source: FailureSource,
      event: unknown,
      data: unknown,
    ): string | undefined => {
      const identifier = (value: unknown): string | undefined => {
        if (typeof value === 'number' && Number.isFinite(value)) {
          return String(value)
        }
        if (
          typeof value === 'string' &&
          value.length > 0 &&
          value.length <= 256 &&
          !/[\u0000-\u001f]/.test(value)
        ) {
          return value
        }
        return undefined
      }
      const envelope = isRecord(event) ? event : undefined
      const record = isRecord(data) ? data : undefined
      const eventType =
        envelope !== undefined && typeof envelope.type === 'string'
          ? envelope.type
          : source
      const envelopeID =
        envelope !== undefined
          ? (identifier(envelope.id) ??
            identifier(envelope.eventID) ??
            identifier(envelope.seq))
          : undefined
      const created =
        envelope !== undefined ? identifier(envelope.created) : undefined
      const sessionID =
        record !== undefined ? identifier(record.sessionID) : undefined
      const assistantMessageID =
        record !== undefined
          ? (identifier(record.assistantMessageID) ??
            identifier(record.messageID))
          : undefined
      const attempt =
        record !== undefined
          ? (identifier(record.attempt) ?? identifier(record.retryAttempt))
          : undefined
      const callID =
        record !== undefined
          ? (identifier(record.callID) ??
            identifier(record.toolCallID) ??
            identifier(record.partID))
          : undefined
      if (
        envelopeID === undefined &&
        created === undefined &&
        assistantMessageID === undefined &&
        attempt === undefined &&
        callID === undefined
      ) {
        return undefined
      }
      const identity = [
        eventType,
        envelopeID ?? '',
        created ?? '',
        sessionID ?? '',
        assistantMessageID ?? '',
        attempt ?? '',
        callID ?? '',
      ].join('\u0000')
      return identity.length <= 1024 ? identity : undefined
    }

    const observationCredentialID = (
      data: unknown,
      sessionID: string,
      assistantMessageID: string,
    ): string | undefined => {
      const record = isRecord(data) ? data : undefined
      if (
        record !== undefined &&
        typeof record.credentialID === 'string' &&
        record.credentialID.length > 0
      ) {
        return record.credentialID
      }
      const session =
        sessionID.length > 0 ? sessions.get(sessionID) : undefined
      const step =
        assistantMessageID.length > 0
          ? session?.steps.get(assistantMessageID)
          : undefined
      const request = step?.request
      if (
        typeof request?.observedCredentialID === 'string' &&
        request.observedCredentialID.length > 0
      ) {
        return request.observedCredentialID
      }
      if (typeof step?.credentialID === 'string' && step.credentialID.length > 0) {
        return step.credentialID
      }
      return undefined
    }

    const observationProfile = (
      data: unknown,
      sessionID: string,
      assistantMessageID: string,
    ): number | null =>
      resolveProfileNumber(
        observationCredentialID(data, sessionID, assistantMessageID),
      )

    const handleObservedFailure = (
      source: Exclude<FailureSource, 'step'>,
      data: unknown,
      event?: unknown,
    ): void => {
      if (!isRecord(data)) return
      const now = Date.now()
      const classification = classifyFailure(data.error)
      const sessionID = text(data.sessionID)
      if (isForeignTraversalSession(sessionID)) return
      const identity = eventIdentity(source, event, data)
      if (identity !== undefined && !claimEventIdentity(identity, now)) return
      const assistantMessageID = text(data.assistantMessageID)
      recordObservation({
        source,
        at: now,
        cause: classification.cause,
        profile: observationProfile(data, sessionID, assistantMessageID),
        disposition:
          classification.decision === 'stop' ? 'stopped' : 'observed',
      })
    }

    const connectionCredentialID = (connection: unknown): string | undefined => {
      if (!isRecord(connection)) return undefined
      const profile = asProfile(connection)
      if (
        profile !== undefined &&
        typeof profile.id === 'string' &&
        profile.id.length > 0
      ) {
        return profile.id
      }
      if (typeof connection.id === 'string' && connection.id.length > 0) {
        return connection.id
      }
      if (
        typeof connection.credentialID === 'string' &&
        connection.credentialID.length > 0
      ) {
        return connection.credentialID
      }
      return undefined
    }

    const goals = new Map<string, GoalRecord>()
    const goalWatermarks = new Map<string, number>()
    const goalOtherEvents = new Map<string, number>()
    const pendingRecoveries = new Map<string, PendingRecovery>()
    const recoveryClaims = new Map<string, number>()
    const activity = new Map<string, number>()
    const RECOVERY_RECHECK_MS: readonly number[] = [250, 500, 1000]
    let localInterruptionStore: InterruptionStore | undefined

    const validCapturedInterruption = (
      value: unknown,
    ): value is CapturedInterruption => {
      if (!isRecord(value)) return false
      if (
        typeof value.key !== 'string' ||
        typeof value.sessionID !== 'string' ||
        value.sessionID.length === 0 ||
        typeof value.assistantMessageID !== 'string' ||
        value.assistantMessageID.length === 0
      ) {
        return false
      }
      if (typeof value.agent !== 'string' || value.agent.length === 0) {
        return false
      }
      if (
        !isRecord(value.model) ||
        typeof value.model.providerID !== 'string' ||
        typeof value.model.id !== 'string'
      ) {
        return false
      }
      if (
        typeof value.failureAt !== 'number' ||
        !Number.isFinite(value.failureAt) ||
        typeof value.deadline !== 'number' ||
        !Number.isFinite(value.deadline) ||
        typeof value.activityMark !== 'number' ||
        !Number.isFinite(value.activityMark)
      ) {
        return false
      }
      if (
        value.goalExpectedID !== undefined &&
        typeof value.goalExpectedID !== 'string'
      ) {
        return false
      }
      if (
        value.goalOtherMark !== undefined &&
        (typeof value.goalOtherMark !== 'number' ||
          !Number.isFinite(value.goalOtherMark))
      ) {
        return false
      }
      if (value.evidence !== undefined) {
        if (!isRecord(value.evidence)) return false
        const failure = value.evidence.failure
        if (!isRecord(failure)) return false
        if (
          typeof failure.providerID !== 'string' ||
          typeof failure.type !== 'string' ||
          typeof failure.observedCredentialID !== 'string' ||
          typeof failure.observedEpoch !== 'number' ||
          !Number.isFinite(failure.observedEpoch) ||
          typeof failure.observedAt !== 'number' ||
          !Number.isFinite(failure.observedAt) ||
          (failure.stepCredentialID !== undefined &&
            typeof failure.stepCredentialID !== 'string')
        ) {
          return false
        }
        if (
          value.evidence.cause !== undefined &&
          typeof value.evidence.cause !== 'string'
        ) {
          return false
        }
      }
      if (!(value.owners instanceof Set)) return false
      if (!(value.activityMarks instanceof Map)) return false
      return value.activityMarks.size === value.owners.size
    }

    const interruptionStore = (): InterruptionStore => {
      const existing = Reflect.get(globalThis, INTERRUPTION_STORE_KEY)
      if (
        isRecord(existing) &&
        existing.version === 1 &&
        existing.entries instanceof Map
      ) {
        return existing as unknown as InterruptionStore
      }
      const created: InterruptionStore = { version: 1, entries: new Map() }
      try {
        Reflect.set(globalThis, INTERRUPTION_STORE_KEY, created)
        return created
      } catch {
        if (localInterruptionStore === undefined) {
          localInterruptionStore = created
        }
        return localInterruptionStore
      }
    }

    const pruneInterruptions = (now: number): void => {
      const store = interruptionStore()
      for (const [key, entry] of store.entries) {
        if (
          !validCapturedInterruption(entry) ||
          entry.key !== key ||
          !(entry.deadline > now) ||
          entry.owners.size === 0 ||
          (entry.owners.has(observerToken) &&
            (entry.activityMarks.get(observerToken) ?? entry.activityMark) !==
              (activity.get(entry.sessionID) ?? 0))
        ) {
          store.entries.delete(key)
        }
      }
    }

    const liveInterruptions = (now: number): CapturedInterruption[] => {
      pruneInterruptions(now)
      return [...interruptionStore().entries.values()]
    }

    const captureInterruption = (
      seedBase: RecoverySeedBase,
      failureAt: number,
      evidence?: CapturedInterruptionEvidence,
    ): void => {
      if (disabled || !dashboardEnabled()) return
      if (typeof failureAt !== 'number' || !Number.isFinite(failureAt)) return
      const now = Date.now()
      const deadline = failureAt + recoveryTimeoutMS()
      if (!(deadline > now)) return
      const sessionID = seedBase.sessionID
      const assistantMessageID = seedBase.assistantMessageID
      if (
        sessionID.length === 0 ||
        assistantMessageID.length === 0 ||
        sessionID.includes('\u0000') ||
        assistantMessageID.includes('\u0000')
      ) {
        return
      }
      pruneInterruptions(now)
      const store = interruptionStore()
      const key = `${sessionID}\u0000${assistantMessageID}`
      const existing = store.entries.get(key)
      if (existing !== undefined) {
        existing.owners.add(observerToken)
        existing.activityMarks.set(observerToken, seedBase.activityMark)
        if (existing.evidence === undefined && evidence !== undefined) {
          existing.evidence = evidence
        }
        return
      }
      if (store.entries.size >= MAX_CAPTURED_INTERRUPTIONS) {
        const oldest = store.entries.keys().next().value
        if (oldest !== undefined) store.entries.delete(oldest)
      }
      const entry: CapturedInterruption = {
        key,
        sessionID,
        assistantMessageID,
        agent: seedBase.agent,
        model: {
          providerID: seedBase.model.providerID,
          id: seedBase.model.id,
          ...(seedBase.model.variant !== undefined
            ? { variant: seedBase.model.variant }
            : {}),
        },
        failureAt,
        deadline,
        activityMark: seedBase.activityMark,
        ...(seedBase.goalExpectedID !== undefined
          ? { goalExpectedID: seedBase.goalExpectedID }
          : {}),
        ...(seedBase.goalOtherMark !== undefined
          ? { goalOtherMark: seedBase.goalOtherMark }
          : {}),
        owners: new Set<object>([observerToken]),
        activityMarks: new Map<object, number>([
          [observerToken, seedBase.activityMark],
        ]),
        ...(evidence !== undefined ? { evidence } : {}),
      }
      store.entries.set(key, entry)
    }

    const attachInterruptionCause = (
      seedBase: RecoverySeedBase,
      failure: Failure,
      cause: RotationCause,
    ): void => {
      const entry = interruptionStore().entries.get(
        `${seedBase.sessionID}\u0000${seedBase.assistantMessageID}`,
      )
      if (
        entry === undefined ||
        !validCapturedInterruption(entry) ||
        entry.evidence === undefined
      ) {
        return
      }
      const original = entry.evidence.failure
      if (
        original.providerID !== failure.providerID ||
        original.type !== failure.type ||
        original.observedCredentialID !== failure.observedCredentialID ||
        original.observedEpoch !== failure.observedEpoch ||
        original.observedAt !== failure.observedAt
      ) {
        return
      }
      if (entry.evidence.cause === undefined) {
        entry.evidence = { failure: original, cause }
      }
    }

    const removeInterruption = (
      sessionID: string,
      assistantMessageID: string,
    ): void => {
      const store = interruptionStore()
      store.entries.delete(`${sessionID}\u0000${assistantMessageID}`)
    }

    const cancelSessionInterruptions = (sessionID: string): void => {
      const store = interruptionStore()
      for (const [key, entry] of store.entries) {
        if (!validCapturedInterruption(entry) || entry.sessionID === sessionID) {
          store.entries.delete(key)
        }
      }
    }

    const releaseInterruptionsForOwner = (): void => {
      const store = interruptionStore()
      for (const [key, entry] of store.entries) {
        if (!validCapturedInterruption(entry)) {
          store.entries.delete(key)
          continue
        }
        entry.owners.delete(observerToken)
        entry.activityMarks.delete(observerToken)
        if (entry.owners.size === 0) store.entries.delete(key)
      }
    }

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

    const releaseRecoveryClaim = (key: string): void => {
      recoveryClaims.delete(key)
    }

    const clearPending = (
      sessionID: string,
      only?: PendingRecovery,
      preserveTraversal = false,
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
      if (preserveTraversal) return
      const control = sharedRotationControl()
      const boundGrant = current.traversalGrant
      if (boundGrant !== undefined) {
        if (
          control.traversal === boundGrant &&
          boundGrant.owner === observerToken
        ) {
          delete control.traversal
        }
        return
      }
      if (
        control.traversal !== undefined &&
        control.traversal.owner === observerToken &&
        control.traversal.sessionID === sessionID
      ) {
        delete control.traversal
      }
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

    const bumpActivity = (
      sessionID: string,
      preserveTraversal = false,
    ): void => {
      if (sessionID.length === 0) return
      cancelSessionInterruptions(sessionID)
      activity.set(sessionID, (activity.get(sessionID) ?? 0) + 1)
      if (!preserveTraversal) {
        const control = sharedRotationControl()
        if (
          control.traversal !== undefined &&
          control.traversal.owner === observerToken &&
          control.traversal.sessionID === sessionID
        ) {
          delete control.traversal
        }
      }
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
      const idle =
        timeValid && idleAt !== undefined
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
        if (!pendingTraversalGrantLive(sessionID, pending)) {
          stopRecovery(sessionID, pending, 'policy-rejected')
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
        releaseRecoveryClaim(key)
        reportRecovery('goal-error')
        return
      }
      if (isThenable(result)) {
        void Promise.resolve(result).then(
          () => reportRecovery('goal-returned'),
          () => {
            releaseRecoveryClaim(key)
            reportRecovery('goal-error')
          },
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
      if (Date.now() < seed.failureAt + GOAL_SETTLE_MS) return 'settling'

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
        admission = buildRecoveryAdmission(
          second.candidate,
          sharedRotationControl().preferences?.language,
        )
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
      if (!pendingTraversalGrantLive(sessionID, pending)) {
        stopRecovery(sessionID, pending, 'policy-rejected')
        return
      }
      if (!claimRecovery(finalKey)) {
        stopRecovery(sessionID, pending, 'claim-denied')
        return
      }
      const control = sharedRotationControl()
      const grant = control.traversal
      const admittedGrant =
        !disabled &&
        grant !== undefined &&
        grant.owner === observerToken &&
        grant.sessionID === sessionID &&
        grant.expectedRecoveryID !== undefined &&
        pending.recoveryID === grant.expectedRecoveryID &&
        grant.generation === control.generation &&
        grant.deadline > Date.now() &&
        gate.epoch === grant.expectedEpoch
          ? grant
          : undefined
      if (pending.traversalGrant !== undefined) {
        const boundGrant = pending.traversalGrant
        if (
          admittedGrant === undefined ||
          admittedGrant !== boundGrant ||
          control.traversal !== boundGrant ||
          boundGrant.owner !== observerToken ||
          !traversalGrantLive(boundGrant)
        ) {
          stopRecovery(sessionID, pending, 'policy-rejected')
          return
        }
      }
      if (admittedGrant !== undefined) {
        admittedGrant.activeRequestID = undefined
        admittedGrant.expectedStepID = undefined
        admittedGrant.expectedRecoveryMessageID = admission.id
        admittedGrant.expectedRecoveryText = admission.text
        admittedGrant.phase = 'awaiting-result'
      }
      clearWait(pending)
      clearPending(sessionID, pending, admittedGrant !== undefined)
      reportRecovery('prompt-attempt')
      let result: unknown
      try {
        result = ctx.session.prompt(admission)
      } catch {
        if (admittedGrant !== undefined) releaseTraversal(admittedGrant)
        reportRecovery('prompt-error')
        return
      }
      if (isThenable(result)) {
        void Promise.resolve(result).then(
          () => reportRecovery('prompt-returned'),
          () => {
            if (admittedGrant !== undefined) releaseTraversal(admittedGrant)
            reportRecovery('prompt-error')
          },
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
        const settleAt = seed.failureAt + GOAL_SETTLE_MS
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
      deadlineOverride?: number,
      grant?: TraversalState,
      recoveryID?: string,
    ): boolean => {
      if (disabled) {
        reportRecovery('disabled')
        return false
      }
      if (grant !== undefined && !traversalGrantLive(grant)) {
        return false
      }
      const sessionID = seedBase.sessionID
      const existing = pendingRecoveries.get(sessionID)
      if ((activity.get(sessionID) ?? 0) !== seedBase.activityMark) {
        reportRecovery('activity')
        return false
      }
      const now = Date.now()
      // The default window starts at the failure, exactly like upstream, not
      // at the moment the schedule runs: a late replay must not widen it.
      const deadline = deadlineOverride ?? failureAt + recoveryTimeoutMS()
      if (!(deadline > now)) {
        reportRecovery('expired')
        return false
      }
      if (existing !== undefined) {
        stopRecovery(sessionID, existing, 'superseded')
      }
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
        deadline,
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
        recoveryID: recoveryID ?? randomBytes(16).toString('base64url'),
        ...(grant !== undefined ? { traversalGrant: grant } : {}),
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
      if (pendingRecoveries.get(sessionID) !== pending) return false
      void checkPending(sessionID, pending)
      return true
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
      return asProfile({
        type: 'credential',
        method: 'oauth',
        id: value,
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

    const isQuotaClassification = (classification: Classification): boolean =>
      classification.decision === 'eligible' &&
      (classification.cause === 'quota' ||
        classification.cause === 'workspace-quota')

    const pruneSessions = (now: number): void => {
      for (const [sessionID, session] of sessions) {
        if (now - session.updatedAt >= SNAPSHOT_TTL_MS) {
          sessions.delete(sessionID)
          clearSessionRetryState(sessionID)
          clearSessionDeferredQuotas(sessionID)
        }
      }
    }

    const retirementDeadline = (retirement: Retirement): number => {
      let until = retirement.uncertainUntil
      for (const expiry of retirement.stepExpiries.values()) {
        if (expiry > until) until = expiry
      }
      return until
    }

    const pruneRetirement = (
      retirement: Retirement,
      now: number,
    ): boolean => {
      for (const [id, expiry] of retirement.stepExpiries) {
        if (!Number.isFinite(expiry) || expiry <= now) {
          retirement.stepExpiries.delete(id)
        }
      }
      if (
        !Number.isFinite(retirement.uncertainUntil) ||
        retirement.uncertainUntil <= now
      ) {
        retirement.uncertainUntil = 0
      }
      return (
        retirement.stepExpiries.size > 0 || retirement.uncertainUntil > now
      )
    }

    const pruneRetired = (now: number): void => {
      pruneRetryState(now)
      pruneDeferredQuotas(now)
      for (const [sessionID, retirement] of retired) {
        if (!pruneRetirement(retirement, now)) {
          retired.delete(sessionID)
        }
      }
      if (globalQuarantineUntil <= now) {
        globalQuarantineUntil = 0
      }
    }

    const quarantineRetired = (sessionID: string, now: number): boolean => {
      const retirement = retired.get(sessionID)
      return retirement !== undefined && retirement.uncertainUntil > now
    }

    const noteGlobalQuarantine = (extra: number): void => {
      let until = extra
      for (const retirement of retired.values()) {
        const deadline = retirementDeadline(retirement)
        if (deadline > until) until = deadline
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
      pruneRetired(now)
      const expiry = now + SNAPSHOT_TTL_MS
      const incoming = new Set(stepIDs)
      const existing = retired.get(sessionID)
      if (existing !== undefined) {
        let overflow = false
        for (const id of incoming) {
          if (existing.stepExpiries.has(id)) {
            existing.stepExpiries.set(id, expiry)
            continue
          }
          if (existing.stepExpiries.size >= MAX_RETIRED_STEP_IDS) {
            overflow = true
            break
          }
          existing.stepExpiries.set(id, expiry)
        }
        if (overflow) {
          noteGlobalQuarantine(
            Math.max(expiry, retirementDeadline(existing)),
          )
        }
        if (uncertain && existing.uncertainUntil === 0) {
          existing.uncertainUntil = expiry
        }
        return
      }
      if (
        retired.size >= MAX_RETIRED_SESSIONS ||
        incoming.size > MAX_RETIRED_STEP_IDS
      ) {
        noteGlobalQuarantine(expiry)
        return
      }
      const stepExpiries = new Map<string, number>()
      for (const id of incoming) stepExpiries.set(id, expiry)
      retired.set(sessionID, {
        stepExpiries,
        uncertainUntil: uncertain ? expiry : 0,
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
          sameCurrentEpoch(step, request) &&
          !step.terminal &&
          !step.consumed &&
          step.request === undefined &&
          step.agent === request.agent &&
          step.providerID === request.providerID &&
          step.modelID === request.modelID,
      )
      if (candidates.length === 0) {
        return
      }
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
          sameCurrentEpoch(step, request) &&
          !request.terminal &&
          request.stepID === undefined &&
          request.agent === step.agent &&
          request.providerID === step.providerID &&
          request.modelID === step.modelID,
      )
      if (candidates.length === 0) {
        return
      }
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
        if (marker.epoch !== observedEpoch || marker.epoch !== gate.epoch) {
          continue
        }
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
        if (!sameCurrentEpoch(step, oldRequest)) continue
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
      const authorityControl = sharedRotationControl()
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
        autoAuthority: {
          generation: authorityControl.generation,
          allowed: automaticTraversalAllowed(authorityControl),
        },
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
      if (session === undefined) {
        return undefined
      }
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
      const wasAmbiguous = session.ambiguous
      if (session.requests.some((request) => !request.terminal)) {
        session.ambiguous = true
      }
      // A repeated `model.request` for an assistant message that already owns a
      // live step and a bound live request used to leave two live requests
      // behind: the new one claimed no step and shadowed the exact attribution
      // of the bound one for the whole session. While the session was already
      // ambiguous before this request the bound request is superseded instead —
      // it becomes terminal, the step is detached and the new request takes
      // over that same step — so the live shape stays unique and a later
      // failure is attributed to the step's own request. A session made
      // ambiguous by this very request, an unknown or consumed step and a
      // disagreeing agent, provider or model keep the plain path. When the
      // host omits `assistantMessageID` (the V2 `model.request` payload has no
      // such field) or the supplied id does not resolve, one uniquely live
      // step with its own live bound request names the owner just as exactly.
      const requestMatches = (
        target: StepRecord,
        candidate: RequestRecord,
      ): boolean =>
        candidate.sessionID === sessionID &&
        candidate.agent === agent &&
        candidate.providerID === OPENAI &&
        candidate.modelID === modelID &&
        candidate.observedEpoch === observedEpoch &&
        candidate.stepID === target.assistantMessageID &&
        !candidate.terminal &&
        session.requests.includes(candidate) &&
        sameCurrentEpoch(target, candidate)
      let supersededStep: StepRecord | undefined
      if (wasAmbiguous) {
        const trySupersede = (target: StepRecord | undefined): boolean => {
          if (target === undefined) return false
          const superseded = target.request
          if (
            target.terminal ||
            target.consumed ||
            target.agent !== agent ||
            target.providerID !== OPENAI ||
            target.modelID !== modelID ||
            target.observedEpoch !== observedEpoch ||
            superseded === undefined ||
            !requestMatches(target, superseded)
          ) {
            return false
          }
          superseded.terminal = true
          if (usage !== undefined) {
            retainRequestEvidence(cohortFor(session), superseded)
          }
          target.request = undefined
          supersededStep = target
          return true
        }
        if (assistantMessageID.length > 0) {
          trySupersede(session.steps.get(assistantMessageID))
        } else {
          const liveSteps = [...session.steps.values()].filter(
            (item) => !item.terminal,
          )
          if (liveSteps.length === 1) {
            trySupersede(liveSteps[0])
          }
        }
      }
      const authorityControl = sharedRotationControl()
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
        autoAuthority: {
          generation: authorityControl.generation,
          allowed: automaticTraversalAllowed(authorityControl),
        },
      }
      nextRequestID += 1
      session.requests.push(request)
      if (supersededStep !== undefined) {
        request.stepID = supersededStep.assistantMessageID
        supersededStep.request = request
      } else {
        matchRequest(session, request)
      }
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
            {
              classification: deferred.classification,
              observation: deferred.observation,
              authority: deferred.authority,
            },
          )
        }
      }
    }

    const waitForHistoricalBarrier = async (
      failure: Failure,
      check: HistoricalBarrier,
    ): Promise<boolean> => {
      if (disabled || gate.epoch !== failure.observedEpoch) return false
      const deadline = failure.observedAt + SNAPSHOT_TTL_MS
      const remaining = deadline - Date.now()
      if (!(remaining > 0)) return false
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const safe = await Promise.race([
          check.settled.then(
            (value) => value === true,
            () => false,
          ),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), remaining)
          }),
        ])
        if (!safe) return false
        if (disabled || gate.epoch !== failure.observedEpoch) return false
        if (gate.historicalCheck === check) return false
        if (!(deadline - Date.now() > 0)) return false
        return true
      } catch {
        return false
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }

    const traversalGrantLive = (
      traversal: TraversalState,
      phase?: TraversalState['phase'],
    ): boolean => {
      const control = sharedRotationControl()
      if (disabled) return false
      if (control.traversal !== traversal) return false
      if (traversal.owner !== observerToken) return false
      if (traversal.generation !== control.generation) return false
      if (!(traversal.deadline > Date.now())) return false
      if (gate.epoch !== traversal.expectedEpoch) return false
      if (phase !== undefined && traversal.phase !== phase) return false
      return true
    }

    const releaseTraversal = (only?: TraversalState): void => {
      const control = sharedRotationControl()
      const traversal = control.traversal
      if (traversal === undefined) return
      if (only !== undefined && traversal !== only) return
      if (traversal.owner !== observerToken) return
      delete control.traversal
    }

    const pendingTraversalGrantLive = (
      sessionID: string,
      pending: PendingRecovery,
    ): boolean => {
      const bound = pending.traversalGrant
      if (bound === undefined) return true
      const control = sharedRotationControl()
      return (
        control.traversal === bound &&
        bound.owner === observerToken &&
        bound.sessionID === sessionID &&
        bound.expectedRecoveryID !== undefined &&
        pending.recoveryID === bound.expectedRecoveryID &&
        traversalGrantLive(bound)
      )
    }

    const isForeignTraversalSession = (sessionID: string): boolean => {
      if (sessionID.length === 0) return false
      const control = sharedRotationControl()
      const active: unknown = control.traversal
      if (active === undefined) return false
      if (!validTraversalShape(active)) return false
      if (active.owner === observerToken) return false
      if (active.sessionID !== sessionID) return false
      if (active.generation !== control.generation) return false
      if (!(active.deadline > Date.now())) return false
      if (active.expectedEpoch !== gate.epoch) {
        const committedOneStep =
          active.phase === 'dispatching' &&
          gate.epoch === active.expectedEpoch + 1
        if (!committedOneStep) return false
      }
      return true
    }

    const releaseRequestGrant = (request: RequestRecord | undefined): void => {
      if (request === undefined) return
      const grant = request.traversalGrant
      if (grant === undefined) return
      releaseTraversal(grant)
    }

    const exactRequestGrant = (
      request: RequestRecord | undefined,
      assistantMessageID?: string,
      variant?: string,
    ): TraversalState | undefined => {
      if (request === undefined) return undefined
      const grant = request.traversalGrant
      if (grant === undefined) return undefined
      if (request.credentialState !== 'ready') return undefined
      if (request.terminal) return undefined
      if (grant.owner !== observerToken) return undefined
      if (grant.sessionID !== request.sessionID) return undefined
      if (grant.activeRequestID !== request.id) return undefined
      if (
        typeof request.observedCredentialID !== 'string' ||
        request.observedCredentialID.length === 0 ||
        grant.currentID !== request.observedCredentialID
      ) {
        return undefined
      }
      if (!traversalGrantLive(grant)) return undefined
      if (
        grant.expectedStepID !== undefined &&
        assistantMessageID !== undefined &&
        assistantMessageID.length > 0 &&
        grant.expectedStepID !== assistantMessageID
      ) {
        return undefined
      }
      if (
        grant.binding.model.variant !== undefined &&
        variant !== undefined &&
        variant !== grant.binding.model.variant
      ) {
        return undefined
      }
      return grant
    }

    const dispatchQuota = async (
      failure: Failure,
      cause: RotationCause,
      seedBase: RecoverySeedBase | undefined,
      failureAt: number,
      observation?: Observation,
      grant?: TraversalState,
      authority?: ObservationAuthority,
    ): Promise<RotationResult | undefined> => {
      const auto: {
        attempt: number | undefined
        target?: string
        marker?: { id: string; expiresAt: number }
      } = {
        attempt: undefined,
      }
      const control = sharedRotationControl()
      const generation = control.generation
      if (seedBase !== undefined) {
        attachInterruptionCause(seedBase, failure, cause)
      }
      if (grant !== undefined && seedBase !== undefined) {
        grant.expectedStepID = seedBase.assistantMessageID
        grant.phase = 'dispatching'
        if (!traversalGrantLive(grant)) {
          releaseTraversal(grant)
          return { outcome: 'stale' as const }
        }
      }
      const frozenAuthority = authority
      const pruneDispatchTraversal = (): void => {
        const active: unknown = control.traversal
        if (active === undefined) return
        if (!validTraversalShape(active)) {
          delete control.traversal
          return
        }
        const committedOneStep =
          active.phase === 'dispatching' &&
          gate.epoch === active.expectedEpoch + 1
        if (
          active.generation !== control.generation ||
          active.deadline <= Date.now() ||
          (active.expectedEpoch !== gate.epoch && !committedOneStep)
        ) {
          delete control.traversal
        }
      }
      const dispatchPort: Port = {
        active: () => port.active(),
        connections: () => port.connections(),
        profileNumbers: (ids) => usage?.profileNumbers?.(ids),
        authorized: () => {
          if (disabled) return false
          pruneDispatchTraversal()
          const active = control.traversal
          if (active !== undefined) {
            if (grant === undefined || active !== grant) return false
            return traversalGrantLive(grant, 'dispatching')
          }
          if (grant !== undefined) return false
          if (frozenAuthority !== undefined) {
            return (
              frozenAuthority.allowed === true &&
              control.generation === frozenAuthority.generation &&
              control.generation === generation &&
              automaticTraversalAllowed(control)
            )
          }
          return (
            control.generation === generation &&
            automaticTraversalAllowed(control)
          )
        },
        selectable: (id) => {
          pruneDispatchTraversal()
          const active = control.traversal
          if (active !== undefined) {
            if (grant === undefined || active !== grant) return false
            if (!traversalGrantLive(grant, 'dispatching')) return false
            if (!grant.members.has(id) || grant.visited.has(id)) {
              return false
            }
          }
          return true
        },
        onExhausted: (evidence) => {
          try {
            if (!historySupported()) return
            const observer = usage
            try {
              observer?.exhausted?.({
                kind: 'exhausted',
                at: Date.now(),
                profiles: evidence.profiles,
                reason: evidence.reason,
              })
            } catch {
              // History observation is best-effort.
            }
            emit({
              reason: 'rotation-exhausted',
              profiles: evidence.profiles,
              category: evidence.reason,
            })
          } catch {
            // Exhaustion reporting must not affect rotation.
          }
        },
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
        while (gate.historicalCheck !== undefined) {
          const check = gate.historicalCheck
          const safe = await waitForHistoricalBarrier(failure, check)
          if (
            !safe ||
            disabled ||
            gate.epoch !== failure.observedEpoch
          ) {
            const result = { outcome: 'stale' as const }
            if (auto.attempt !== undefined) {
              observeFinishAuto(auto.attempt, false)
            }
            updateObservation(observation, 'suppressed')
            emitStaleDetail(result)
            emit({ reason: 'quota', result })
            return result
          }
        }
        const grantAllows =
          grant !== undefined &&
          control.traversal === grant &&
          traversalGrantLive(grant, 'dispatching')
        if (!automaticTraversalAllowed(control) && !grantAllows) {
          const result = { outcome: 'stale' as const }
          updateObservation(observation, 'suppressed')
          emitStaleDetail(result)
          emit({ reason: 'quota', result })
          if (grant !== undefined) releaseTraversal(grant)
          return result
        }
        const result = await rotateConfirmed({ failure, cause }, dispatchPort, gate)
        if (
          grant !== undefined &&
          result.outcome === 'activated' &&
          control.traversal === grant &&
          grant.owner === observerToken &&
          grant.generation === control.generation &&
          grant.deadline > Date.now() &&
          failure.observedEpoch === grant.expectedEpoch &&
          gate.epoch === grant.expectedEpoch + 1
        ) {
          grant.expectedEpoch = gate.epoch
          if (
            auto.target !== undefined &&
            auto.target.length > 0 &&
            grant.members.has(auto.target)
          ) {
            grant.visited.add(auto.target)
            grant.currentID = auto.target
          }
        }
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
        updateObservation(observation, rotationOutcomeDisposition(result.outcome))
        emitStaleDetail(result)
        emit({ reason: 'quota', result })
        if (result.outcome === 'activated' && seedBase !== undefined) {
          removeInterruption(seedBase.sessionID, seedBase.assistantMessageID)
        }
        let scheduledHop = false
        if (
          result.outcome === 'activated' &&
          auto.target !== undefined &&
          auto.target.length > 0 &&
          auto.target !== failure.observedCredentialID &&
          (grant === undefined || traversalGrantLive(grant, 'dispatching'))
        ) {
          if (disabled) {
            reportRecovery('disabled')
          } else if (seedBase === undefined) {
            reportRecovery('no-seed')
          } else {
            try {
              if (grant !== undefined) grant.phase = 'recovering'
              const nextRecoveryID =
                grant === undefined
                  ? undefined
                  : randomBytes(16).toString('base64url')
              if (grant !== undefined && nextRecoveryID !== undefined) {
                grant.expectedRecoveryID = nextRecoveryID
              }
              scheduledHop = scheduleRecovery(
                seedBase,
                auto.target,
                failureAt,
                grant === undefined
                  ? failureAt + recoveryTimeoutMS()
                  : grant.deadline,
                grant,
                nextRecoveryID,
              )
              if (
                scheduledHop &&
                grant !== undefined &&
                pendingRecoveries.get(seedBase.sessionID) !== undefined
              ) {
                const createdRecoveryID =
                  pendingRecoveries.get(seedBase.sessionID)?.recoveryID
                if (createdRecoveryID !== undefined) {
                  grant.expectedRecoveryID = createdRecoveryID
                }
              }
            } catch {
              reportRecovery('schedule-error')
            }
          }
        }
        if (grant !== undefined) {
          const keep =
            scheduledHop &&
            control.traversal === grant &&
            traversalGrantLive(grant, 'recovering')
          if (!keep) releaseTraversal(grant)
        }
        return result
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
        updateObservation(observation, 'stopped')
        if (grant !== undefined) releaseTraversal(grant)
        // Rotation failures stay contained; no unsanitized report is emitted.
        return undefined
      }
    }

    /**
     * Rejected-account failures can reach the host without a string
     * `error.type`. Only the opt-in fallback layer needs a type there: a
     * provider-style code is used as-is, any other record collapses into one
     * generic type so the fallback stays type-driven and nothing else changes.
     */
    const PROVIDER_CODE_SHAPE = /^[a-z][a-z0-9]{0,63}(?:[._-][a-z0-9]+)*$/
    const syntheticProviderErrorType = (
      error: Record<string, unknown>,
    ): string | undefined => {
      const code = text(error.code)
      const message = text(error.message)
      if (code.length === 0 && message.length === 0) return undefined
      if (code.length > 0 && PROVIDER_CODE_SHAPE.test(code)) return code
      return 'provider.error'
    }

    /**
     * Fallback rotation: the current account was rejected by the provider and
     * the failure carries no explicit quota signal, so the same request is
     * retried on the next profile. Opt-in, master-switch gated, best-effort and
     * never throws.
     *
     * The attribution is never repaired here. A missing credential id, time or
     * epoch fails closed instead of being replaced by `port.active()`,
     * `Date.now()` or `gate.epoch`: a late failure must not borrow whichever
     * profile is active now, or the current epoch, as evidence of its author.
     */
    const dispatchFallbackRotation = async (
      errorType: string,
      seedBase: RecoverySeedBase | undefined,
      observation: {
        credentialID: string
        observedAt: number
        observedEpoch: number
      },
      failureAt: number,
    ): Promise<void> => {
      if (!fallbackRotationEnabled() || seedBase === undefined) return
      if (disabled || gate.busy) return
      // The revoked-auth guard owns `provider.auth`; this path never takes it.
      if (errorType.length === 0 || errorType === 'provider.auth') return
      const credentialID = acceptedOAuthID(observation.credentialID)
      if (credentialID === undefined) return
      if (
        !Number.isFinite(observation.observedAt) ||
        !Number.isFinite(observation.observedEpoch)
      ) {
        return
      }
      // The failure keeps its original epoch and time, so a snapshot taken
      // before a switch stops qualifying instead of being refreshed here.
      if (observation.observedEpoch !== gate.epoch) return
      if (observation.observedAt > failureAt) return
      if (failureAt - observation.observedAt > SNAPSHOT_TTL_MS) return
      try {
        emit({ reason: 'fallback' })
        await dispatchQuota(
          {
            providerID: OPENAI,
            type: errorType,
            observedCredentialID: credentialID,
            observedEpoch: observation.observedEpoch,
            observedAt: observation.observedAt,
          },
          'quota',
          seedBase,
          failureAt,
        )
      } catch {
        // Fallback rotation stays contained on the failure path.
      }
    }

    const rotationOutcomeDisposition = (
      outcome: unknown,
    ): ErrorDisposition => {
      const value = String(outcome)
      if (value === 'activated') return 'switched'
      if (
        value === 'activation-failed' ||
        value === 'activate-failed' ||
        value === 'failed'
      ) {
        return 'activation-failed'
      }
      if (value === 'busy' || value === 'ignored' || value === 'stale') {
        return 'suppressed'
      }
      return 'stopped'
    }

    const confirmAccountAndDispatch = async (
      failure: Failure,
      classification: Classification,
      seedBase: RecoverySeedBase,
      failureAt: number,
      observation: Observation | undefined,
      claim: TerminalConfirmationClaim | undefined,
      grant?: TraversalState,
      authority?: ObservationAuthority,
    ): Promise<void> => {
      const claimValid = (at: number): boolean => {
        if (disabled || claim === undefined) return false
        if (claim.owner !== observerToken) return false
        if (
          claim.epoch !== gate.epoch ||
          failure.observedEpoch !== claim.epoch ||
          claim.requestObservedEpoch !== claim.epoch
        ) {
          return false
        }
        if (
          failure.observedCredentialID !== claim.observedCredentialID ||
          failure.observedAt !== claim.failureObservedAt ||
          failureAt !== claim.failureAt
        ) {
          return false
        }
        if (!(claim.deadline - at > 0)) return false
        if (at - claim.failureObservedAt > SNAPSHOT_TTL_MS) return false
        if (at - claim.failureAt > SNAPSHOT_TTL_MS) return false
        if (at < globalQuarantineUntil) return false
        if ((activity.get(claim.sessionID) ?? 0) !== claim.activityMark) {
          return false
        }
        if (
          seedBase.sessionID !== claim.sessionID ||
          seedBase.assistantMessageID !== claim.assistantMessageID ||
          seedBase.agent !== claim.agent ||
          seedBase.model.providerID !== claim.providerID ||
          seedBase.model.id !== claim.modelID ||
          seedBase.model.variant !== claim.variant ||
          seedBase.activityMark !== claim.activityMark
        ) {
          return false
        }
        const request = claim.request
        const session = claim.session
        if (
          request.id !== claim.requestID ||
          request.sessionID !== claim.sessionID ||
          request.agent !== claim.agent ||
          request.providerID !== claim.providerID ||
          request.modelID !== claim.modelID ||
          request.stepID !== claim.assistantMessageID ||
          request.observedEpoch !== claim.requestObservedEpoch ||
          request.observedAt !== claim.requestObservedAt ||
          request.observedCredentialID !== claim.observedCredentialID ||
          request.credentialState !== 'ready' ||
          !request.terminal
        ) {
          return false
        }
        if (session.ambiguous) return false
        if (session.steps.get(claim.assistantMessageID) !== undefined) {
          return false
        }
        if (session.requests.includes(request)) return false
        const current = sessions.get(claim.sessionID)
        if (claim.sessionRetained) {
          if (current !== session) return false
        } else if (current !== undefined) {
          return false
        }
        const retirement = retired.get(claim.sessionID)
        if (retirement === undefined) return false
        if (retirement.uncertainUntil > at) return false
        if (
          (retirement.stepExpiries.get(claim.assistantMessageID) ?? 0) !==
          claim.retirementExpiry
        ) {
          return false
        }
        if (!(claim.retirementExpiry > at)) return false
        return true
      }
      if (!claimValid(Date.now())) {
        if (grant !== undefined) releaseTraversal(grant)
        updateObservation(observation, 'suppressed')
        return
      }
      let confirmation: AccountConfirmation = 'unavailable'
      try {
        const connections = await port.connections()
        let matches = 0
        let needsAuth = false
        for (const connection of connections) {
          if (
            connectionCredentialID(connection) !==
            failure.observedCredentialID
          ) {
            continue
          }
          matches += 1
          const status = isRecord(connection) ? connection.status : undefined
          if (isRecord(status) && status.status === 'needs_auth') {
            needsAuth = true
          }
        }
        if (matches === 0) confirmation = 'other'
        else if (matches > 1) confirmation = 'ambiguous'
        else confirmation = needsAuth ? 'needs-auth' : 'other'
      } catch {
        confirmation = 'unavailable'
      }
      const now = Date.now()
      if (!claimValid(now)) {
        if (grant !== undefined) releaseTraversal(grant)
        updateObservation(observation, 'suppressed')
        return
      }
      const confirmed = confirmAccountFailure(classification, confirmation)
      if (confirmed.decision !== 'eligible') {
        if (grant !== undefined) releaseTraversal(grant)
        updateObservation(observation, 'stopped')
        return
      }
      if (
        confirmed.cause === 'account-needs-auth' &&
        authGuardEnabled() &&
        failure.observedCredentialID.length > 0
      ) {
        const blockedID = failure.observedCredentialID
        gate.blockedUntil?.set(blockedID, Date.now() + BLOCKED_FAR_FUTURE_MS)
        try {
          void blockAuthCredential(blockedID).catch(() => {})
        } catch {
          // Guard state is best-effort and never breaks a confirmation.
        }
      }
      await dispatchQuota(
        failure,
        confirmed.cause,
        seedBase,
        failureAt,
        observation,
        grant,
        authority,
      )
    }

    const chainLiveAt = (at: number): boolean => {
      const deadline = gate.chainExpiresAt
      return (
        typeof deadline === 'number' &&
        Number.isFinite(deadline) &&
        deadline > at
      )
    }

    const invalidateLocalRequests = (now: number): void => {
      clearAllRetryState()
      clearAllDeferredQuotas()
      retireSessions(now)
      inventoryGeneration += 1
    }

    const invalidateRequests = (now: number): void => {
      invalidate(gate)
      invalidateLocalRequests(now)
    }

    const watchedHistoricalChecks = new WeakSet<object>()

    const watchHistoricalCheck = (barrier: HistoricalBarrier): void => {
      if (watchedHistoricalChecks.has(barrier)) return
      watchedHistoricalChecks.add(barrier)
      const token = inventoryGeneration
      const onSettled = (safe: boolean): void => {
        if (safe || disabled) return
        if (inventoryGeneration !== token) return
        invalidateLocalRequests(Date.now())
      }
      void barrier.settled.then(onSettled, () => onSettled(false))
    }

    const confirmHistoricalSwitch = async (
      barrier: HistoricalBarrier,
    ): Promise<void> => {
      let safe = false
      let observe: string | undefined
      try {
        const active = await readActive(port)
        const now = Date.now()
        if (disabled) return
        if (gate.historicalCheck !== barrier) return
        if (gate.epoch !== barrier.epoch) return
        if (
          !chainLiveAt(now) ||
          !gate.excludedUntil.has(barrier.id) ||
          gate.busy ||
          barrier.target.length === 0 ||
          gate.lastActivatedID !== barrier.target
        ) {
          invalidate(gate)
          return
        }
        if (active === undefined) {
          invalidate(gate)
          return
        }
        observe = active
        if (active === barrier.id) {
          invalidate(gate)
          resetChain(gate)
          return
        }
        if (active === barrier.target) {
          if (barrier.resetOnSafe === true) {
            delete barrier.resetOnSafe
            resetChain(gate)
          }
          safe = true
          return
        }
        invalidate(gate)
        return
      } finally {
        if (gate.historicalCheck === barrier) delete gate.historicalCheck
        settleHistoricalBarrier(barrier, safe)
        if (observe !== undefined && !disabled) observeSwitched(observe)
      }
    }

    const handleCredentialSwitched = (
      data: unknown,
      envelope?: unknown,
    ): void => {
      if (!isRecord(data) || data.integrationID !== OPENAI) return
      const now = Date.now()
      const rawCredentialID = data.credentialID
      const replayEnvelope = isRecord(envelope) ? envelope : undefined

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
      const replayEcho =
        gate.historicalCheck === undefined &&
        !gate.busy &&
        replayEnvelope !== undefined &&
        gate.autoReplay !== undefined &&
        gate.autoReplay.events.has(replayEnvelope) &&
        gate.autoReplay.epoch === gate.epoch &&
        typeof rawCredentialID === 'string' &&
        rawCredentialID.length > 0 &&
        gate.autoReplay.target === rawCredentialID &&
        gate.lastActivatedID === rawCredentialID
      if (replayEcho) ownAutoSwitch = true

      const historicalExcluded =
        !ownAutoSwitch &&
        typeof rawCredentialID === 'string' &&
        rawCredentialID.length > 0 &&
        chainLiveAt(now) &&
        gate.excludedUntil.has(rawCredentialID)

      const currentTarget =
        typeof gate.lastActivatedID === 'string' ? gate.lastActivatedID : ''
      let invalidatedForPending = false
      const pending = gate.historicalCheck
      if (pending !== undefined) {
        const samePending =
          historicalExcluded &&
          typeof rawCredentialID === 'string' &&
          pending.id === rawCredentialID &&
          pending.target !== rawCredentialID &&
          pending.target === currentTarget &&
          pending.epoch === gate.epoch
        if (samePending && !gate.busy) {
          watchHistoricalCheck(pending)
          return
        }
        const replay = gate.autoReplay
        const replayTarget =
          replayEnvelope !== undefined &&
          replay !== undefined &&
          replay.events.has(replayEnvelope) &&
          typeof rawCredentialID === 'string' &&
          rawCredentialID.length > 0 &&
          replay.epoch === gate.epoch &&
          replay.target === rawCredentialID &&
          pending.epoch === gate.epoch &&
          pending.id !== rawCredentialID &&
          pending.target === rawCredentialID &&
          pending.target === currentTarget &&
          currentTarget === gate.lastActivatedID &&
          chainLiveAt(now) &&
          !gate.busy
        if (replayTarget) {
          watchHistoricalCheck(pending)
          return
        }
        if (gate.historicalCheck === pending) delete gate.historicalCheck
        invalidateRequests(now)
        settleHistoricalBarrier(pending, false)
        invalidatedForPending = true
      }

      if (ownAutoSwitch) {
        if (
          !invalidatedForPending &&
          replayEnvelope !== undefined &&
          typeof rawCredentialID === 'string' &&
          rawCredentialID.length > 0
        ) {
          const replay = gate.autoReplay
          if (
            replay !== undefined &&
            replay.epoch === gate.epoch &&
            replay.target === rawCredentialID
          ) {
            replay.events.add(replayEnvelope)
          } else {
            const events = new WeakSet<object>()
            events.add(replayEnvelope)
            gate.autoReplay = {
              epoch: gate.epoch,
              target: rawCredentialID,
              events,
            }
          }
        }
        // Preserve the current epoch and bound observations across duplicate
        // observers: policy already invalidated at commit, so never rebase.
        if (!invalidatedForPending) inventoryGeneration += 1
        const generation = inventoryGeneration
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
          if (
            credentialID !== undefined &&
            eligible.has(credentialID) &&
            activeID === credentialID
          ) {
            observeSwitched(credentialID)
          } else if (activeConfirmedNonOAuth) {
            observeSwitched(null)
          }
        })
        return
      }

      if (historicalExcluded && typeof rawCredentialID === 'string') {
        if (gate.busy) {
          if (!invalidatedForPending) invalidateRequests(now)
          return
        }
        if (!invalidatedForPending) inventoryGeneration += 1
        const barrier = createHistoricalBarrier(
          rawCredentialID,
          currentTarget,
          gate.epoch,
          observerToken,
        )
        gate.historicalCheck = barrier
        watchHistoricalCheck(barrier)
        const chainDeadline = gate.chainExpiresAt
        const chainRemaining =
          typeof chainDeadline === 'number' && Number.isFinite(chainDeadline)
            ? chainDeadline - now
            : SNAPSHOT_TTL_MS
        armHistoricalTimeout(
          barrier,
          Math.min(chainRemaining, SNAPSHOT_TTL_MS),
          () => {
            if (disabled) return
            if (gate.historicalCheck !== barrier) return
            if (gate.epoch === barrier.epoch) {
              invalidate(gate)
            }
            if (gate.historicalCheck === barrier) delete gate.historicalCheck
            settleHistoricalBarrier(barrier, false)
          },
        )
        void confirmHistoricalSwitch(barrier).catch(() => {})
        return
      }

      if (!invalidatedForPending) invalidateRequests(now)
      const generation = inventoryGeneration
      const switchControl = sharedRotationControl()
      if (
        switchControl.traversal !== undefined &&
        switchControl.traversal.owner === observerToken
      ) {
        delete switchControl.traversal
      }
      resetChain(gate)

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
        if (
          credentialID !== undefined &&
          eligible.has(credentialID) &&
          activeID === credentialID
        ) {
          observeSwitched(credentialID)
        } else if (activeConfirmedNonOAuth) {
          observeSwitched(null)
        }
      })
    }

    /**
     * A fresh sign-in for one credential clears every per-credential penalty
     * this process holds: the hard block, the exclusion window, the consecutive
     * backoff counter and the persisted guard entry.
     */
    const handleCredentialUpdated = (data: unknown): void => {
      if (!isRecord(data) || data.integrationID !== OPENAI) return
      const rawCredentialID = data.credentialID
      if (typeof rawCredentialID !== 'string' || rawCredentialID.length === 0) {
        return
      }
      const credentialID = acceptedOAuthID(rawCredentialID)
      if (credentialID === undefined) return
      gate.blockedUntil?.delete(credentialID)
      gate.excludedUntil.delete(credentialID)
      gate.failureCounts?.delete(credentialID)
      if (!authGuardEnabled()) return
      try {
        void unblockAuthCredential(credentialID).catch(() => {})
      } catch {
        // Guard state is best-effort and never breaks an event handler.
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
        !sameCurrentEpoch(step, oldRequest) ||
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
      const stepAssistantID = text(data.assistantMessageID)
      let preserveTraversal = false
      if (sessionID.length > 0 && stepAssistantID.length > 0) {
        const control = sharedRotationControl()
        const grant = control.traversal
        if (
          grant !== undefined &&
          grant.owner === observerToken &&
          grant.sessionID === sessionID &&
          traversalGrantLive(grant)
        ) {
          const stepModel = isRecord(data.model) ? data.model : undefined
          const stepAgent = text(data.agent)
          const stepProviderID =
            stepModel === undefined ? '' : text(stepModel.providerID)
          const stepModelID = stepModel === undefined ? '' : text(stepModel.id)
          const stepVariant =
            stepModel !== undefined && typeof stepModel.variant === 'string'
              ? stepModel.variant
              : undefined
          const stepMatchesBinding =
            stepAgent.length > 0 &&
            stepProviderID === OPENAI &&
            grant.binding.agent === stepAgent &&
            grant.binding.model.providerID === stepProviderID &&
            grant.binding.model.id === stepModelID &&
            !(
              grant.binding.model.variant !== undefined &&
              stepVariant !== undefined &&
              stepVariant !== grant.binding.model.variant
            )
          if (
            grant.phase === 'awaiting-result' &&
            grant.activeRequestID === undefined &&
            stepMatchesBinding
          ) {
            preserveTraversal = true
          }
          const session = sessions.get(sessionID)
          const existing = session?.steps.get(stepAssistantID)
          if (
            existing?.request?.traversalGrant === grant &&
            existing.request.id === grant.activeRequestID
          ) {
            preserveTraversal = true
          } else if (
            grant.activeRequestID !== undefined &&
            (grant.expectedStepID === undefined ||
              grant.expectedStepID === stepAssistantID) &&
            stepMatchesBinding &&
            session?.requests.some(
              (item) =>
                item.id === grant.activeRequestID &&
                item.sessionID === sessionID &&
                item.traversalGrant === grant,
            ) === true
          ) {
            preserveTraversal = true
          }
        }
      }
      bumpActivity(sessionID, preserveTraversal)
      if (!isRecord(data.model)) {
        return
      }
      const assistantMessageID = text(data.assistantMessageID)
      const agent = text(data.agent)
      const providerID = text(data.model.providerID)
      const modelID = text(data.model.id)
      const variant =
        typeof data.model.variant === 'string' ? data.model.variant : undefined
      const logStepStarted = (
        reason: string,
        currentSession?: SessionRecord,
        knownStep?: StepRecord,
      ): void => {
        const current =
          currentSession ??
          (sessionID.length > 0 ? sessions.get(sessionID) : undefined)
        const existingStep =
          knownStep ??
          (assistantMessageID.length > 0
            ? current?.steps.get(assistantMessageID)
            : undefined)
        const request = existingStep?.request
      }
      if (
        sessionID.length === 0 ||
        assistantMessageID.length === 0 ||
        agent.length === 0 ||
        providerID.length === 0 ||
        modelID.length === 0
      ) {
        logStepStarted('empty-ids')
        return
      }
      if (providerID !== OPENAI) {
        logStepStarted('non-openai')
        return
      }

      let credentialID: string | undefined
      if (data.credentialID !== undefined) {
        if (typeof data.credentialID !== 'string') return
        credentialID = data.credentialID
      }

      const now = Date.now()
      pruneSessions(now)
      pruneRetired(now)
      if (now < globalQuarantineUntil) {
        logStepStarted('quarantine')
        return
      }
      const retirement = retired.get(sessionID)
      if (
        retirement !== undefined &&
        (retirement.uncertainUntil > now ||
          (retirement.stepExpiries.get(assistantMessageID) ?? 0) > now)
      ) {
        logStepStarted(
          (retirement.stepExpiries.get(assistantMessageID) ?? 0) > now
            ? 'retired-expired'
            : 'retired-uncertain',
        )
        return
      }
      const session = sessionFor(sessionID, now)
      if (session === undefined) {
        logStepStarted('session-missing')
        return
      }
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
          logStepStarted('existing-different', session, existing)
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
        logStepStarted('existing-same', session, existing)
        session.updatedAt = now
        return
      }

      if (session.steps.size >= MAX_SESSION_STEPS) {
        logStepStarted('max-steps', session)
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
        observedEpoch: gate.epoch,
        observedAt: now,
        terminal: false,
        consumed: false,
        ...(credentialID !== undefined ? { credentialID } : {}),
        ...(variant !== undefined ? { variant } : {}),
      }
      session.steps.set(assistantMessageID, step)
      matchStep(session, step)
      logStepStarted('created', session, step)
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
      if (!sameCurrentEpoch(step, request)) return undefined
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
        if (!sameCurrentEpoch(step, other)) return undefined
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
     * Pool-scope recovery: an `api.responses.write` scope failure observed on
     * the synthetic pool schedules one continuation after the pool settles. It
     * never touches the quota path and never counts as a quota failure.
     */
    const recoverPoolScopeFailure = (
      errorType: string,
      error: unknown,
      seedBase: RecoverySeedBase | undefined,
      failureAt: number,
    ): boolean => {
      if (
        !poolScopeRecoveryEnabled() ||
        !codexPoolEnabled() ||
        seedBase === undefined
      ) {
        return false
      }
      if (errorType !== POOL_SCOPE_AUTH_TYPE) return false
      if (!errorText(error).includes(POOL_SCOPE_SCOPE_MARKER)) return false
      const seed = seedBase
      void (async () => {
        try {
          const active = await port.active()
          if (disabled) return
          const profile = asProfile(active)
          if (!profile || profile.id !== CODEX_POOL_ID) return
          await scheduleRecovery(
            seed,
            CODEX_POOL_ID,
            failureAt,
            failureAt + CODEX_POOL_SETTLE_MS,
          )
        } catch {
          // Pool-scope recovery is best-effort and never affects rotation.
        }
      })()
      return true
    }

    /**
     * Structured confirmation of a pool-wide `all_accounts_rate_limited`.
     *
     * Only the parsed `response.body` JSON may confirm it: `code`, or a nested
     * `error.code`, must equal the pool marker exactly. The pool limit reaches
     * the host as a `429`, so that status is allowed, but any other stated
     * `status` or `response.status` — and two disagreeing ones — fails closed;
     * a body with the exact code and no status at all stays accepted. A body
     * without a code, with disagreeing codes, with a non-string code, with a
     * `codes` array, with a malformed nested `error`, or that does not parse
     * fails closed, and a message or any other free text never confirms a pool
     * exhaustion.
     */
    const poolRateLimitConfirmed = (error: unknown): boolean => {
      if (!isRecord(error)) return false
      const hasOwn = (target: Record<string, unknown>, key: string): boolean =>
        Object.prototype.hasOwnProperty.call(target, key)
      // Every status this error states must be the pool-wide `429`; anything
      // else is the generic denial itself and never promotes.
      const statuses: number[] = []
      if (hasOwn(error, 'status') && error.status !== undefined) {
        if (typeof error.status !== 'number') return false
        statuses.push(error.status)
      }
      const response = error.response
      if (!isRecord(response)) return false
      if (hasOwn(response, 'status') && response.status !== undefined) {
        if (typeof response.status !== 'number') return false
        statuses.push(response.status)
      }
      if (statuses.some((status) => status !== 429)) return false
      const body = response.body
      if (typeof body !== 'string') return false
      let parsed: unknown
      try {
        parsed = JSON.parse(body)
      } catch {
        return false
      }
      if (!isRecord(parsed)) return false
      const codes: string[] = []
      let malformed = false
      const collect = (container: Record<string, unknown>): void => {
        // An array of codes is never a confirmation, even next to no `code`.
        if (hasOwn(container, 'codes') && Array.isArray(container.codes)) {
          malformed = true
        }
        if (!hasOwn(container, 'code')) return
        const value = container.code
        if (typeof value === 'string') codes.push(value)
        else malformed = true
      }
      collect(parsed)
      if (hasOwn(parsed, 'error')) {
        const nested = parsed.error
        if (Array.isArray(nested)) malformed = true
        else if (isRecord(nested)) collect(nested)
        else malformed = true
      }
      if (malformed || codes.length === 0) return false
      return codes.every((code) => code === POOL_ALL_ACCOUNTS_RATE_LIMITED)
    }

    const handleStepFailed = (
      data: unknown,
      failureAtOverride?: number,
      replay?: {
        classification: Classification
        observation?: Observation
        authority?: ObservationAuthority
      },
      event?: unknown,
    ): void => {
      if (!isRecord(data)) return
      let classification: Classification =
        replay?.classification ?? classifyFailure(data.error)
      // A pool-wide `all_accounts_rate_limited` reaches the host as a plain
      // `provider.rate-limit` on the synthetic pool profile, which the failure
      // classifier stops. Only that generic rate-limit stop — never a `403`,
      // a country/region block, a transport, timeout or a 5xx deny — plus an
      // explicit member list and the pool flag turns it into an eligible
      // rotation; anywhere else it still stops. The pool code is the only
      // promotion, and it counts only when the parsed `response.body` names it
      // exactly: a bare `429` without that structured confirmation stops.
      if (
        classification.decision === 'stop' &&
        classification.cause === 'rate-limit'
      ) {
        const poolObservedID = observationCredentialID(
          data,
          text(data.sessionID),
          text(data.assistantMessageID),
        )
        const poolErrorType =
          isRecord(data.error) && typeof data.error.type === 'string'
            ? data.error.type
            : ''
        if (
          poolRateLimitEligible(poolErrorType, poolObservedID ?? '') &&
          poolRateLimitConfirmed(data.error)
        ) {
          classification = { decision: 'eligible', cause: 'quota' }
        }
      }
      const now = failureAtOverride ?? Date.now()
      const rawErrorType =
        isRecord(data.error) && typeof data.error.type === 'string'
          ? data.error.type
          : undefined
      // The fallback layer may synthesise a type for a rejected account that
      // arrived without one; every other consumer keeps using `rawErrorType`.
      let fallbackErrorType = rawErrorType ?? ''
      const oldQuota = isQuotaClassification(classification)
      const reportable = classification.decision !== 'stop'
      const reportReasons = oldQuota || (historySupported() && reportable)
      const sessionID = text(data.sessionID)
      const assistantMessageID = text(data.assistantMessageID)
      if (isForeignTraversalSession(sessionID)) return
      const preSession =
        sessionID.length > 0 ? sessions.get(sessionID) : undefined
      const preStep =
        assistantMessageID.length > 0
          ? preSession?.steps.get(assistantMessageID)
          : undefined
      const preRequest = preStep?.request
      const strongPreBinding =
        preSession !== undefined &&
        preStep !== undefined &&
        !preStep.terminal &&
        preStep.providerID === OPENAI &&
        preRequest !== undefined &&
        !preRequest.terminal &&
        preRequest.sessionID === sessionID &&
        preRequest.agent === preStep.agent &&
        preRequest.providerID === preStep.providerID &&
        preRequest.modelID === preStep.modelID &&
        preRequest.stepID === assistantMessageID &&
        preStep.observedEpoch === gate.epoch &&
        preRequest.observedEpoch === gate.epoch
      const preRetirement =
        sessionID.length > 0 ? retired.get(sessionID) : undefined
      const claimableEvent =
        strongPreBinding &&
        preSession !== undefined &&
        now - preSession.updatedAt < SNAPSHOT_TTL_MS &&
        !preSession.ambiguous &&
        now >= globalQuarantineUntil &&
        (preRetirement === undefined ||
          (preRetirement.uncertainUntil <= now &&
            (preRetirement.stepExpiries.get(assistantMessageID) ?? 0) <=
              now)) &&
        isRecord(data.error) &&
        typeof data.error.type === 'string' &&
        preRequest !== undefined &&
        (preRequest.credentialState !== 'ready' ||
          (typeof preRequest.observedCredentialID === 'string' &&
            preRequest.observedCredentialID.length > 0))
      let duplicateEvent = false
      if (replay === undefined) {
        const identity = eventIdentity('step', event, data)
        if (identity !== undefined) {
          if (claimableEvent) {
            if (!claimEventIdentity(identity, now)) duplicateEvent = true
          } else if (seenEventIdentity(identity, now)) {
            duplicateEvent = true
          } else {
            claimEventIdentity(identity, now)
          }
        }
      }
      const reportFailure = reportReasons && !duplicateEvent
      let observation = replay?.observation
      if (observation === undefined && !duplicateEvent) {
        observation = recordObservation({
          source: 'step',
          at: now,
          cause: classification.cause,
          profile: observationProfile(data, sessionID, assistantMessageID),
          disposition:
            classification.decision === 'stop' ? 'stopped' : 'observed',
        })
      }
      if (!isRecord(data.error)) {
        releaseRequestGrant(preRequest)
        return
      }
      if (typeof data.error.type !== 'string') {
        if (!fallbackRotationEnabled()) {
          releaseRequestGrant(preRequest)
          return
        }
        const syntheticType = syntheticProviderErrorType(data.error)
        if (syntheticType === undefined) {
          releaseRequestGrant(preRequest)
          return
        }
        fallbackErrorType = syntheticType
      }
      if (sessionID.length === 0 || assistantMessageID.length === 0) {
        releaseRequestGrant(preRequest)
        return
      }
      if (!duplicateEvent) {
        clearRetryMarker(sessionID, assistantMessageID)
        clearDeferredQuota(sessionID, assistantMessageID)
      }

      pruneSessions(now)
      pruneRetired(now)
      const suppressedDetail = (
        target: SessionRecord | undefined,
        prefix: string,
        currentID: string | undefined,
      ): string => {
        // TEMPORARY diagnostics: prove the conditions of the suppressed quota
        // recovery. Only the presence of a credential is reported, never the
        // id itself (Invariant 8).
        const known =
          currentID === undefined || currentID.length === 0 ? 'none' : 'yes'
        const requests =
          target === undefined
            ? 0
            : target.requests.filter((item) => !item.terminal).length
        const steps =
          target === undefined
            ? 0
            : [...target.steps.values()].filter((item) => !item.terminal)
                .length
        return (
          prefix +
          [`requests=${requests}`, `steps=${steps}`, `known=${known}`].join(',')
        )
      }
      const seedBaseFor = (seedStep: StepRecord): RecoverySeedBase => {
        const seedGoal = goals.get(sessionID)
        return {
          sessionID,
          assistantMessageID,
          agent: seedStep.agent,
          model: {
            providerID: seedStep.providerID,
            id: seedStep.modelID,
            ...(seedStep.variant !== undefined
              ? { variant: seedStep.variant }
              : {}),
          },
          ...(seedGoal !== undefined ? { goalExpectedID: seedGoal.id } : {}),
          goalOtherMark: goalOtherEvents.get(sessionID) ?? 0,
          activityMark: activity.get(sessionID) ?? 0,
        }
      }
      // A quarantined gate or a retired step means the failure can no longer be
      // attributed to a live, uniquely bound request. The opt-in fallback layer
      // must not re-switch here and never synthesises a seed: a stale event may
      // belong to another profile, so the only safe disposition is a
      // suppression with the upstream release and reporting below.
      if (now < globalQuarantineUntil) {
        releaseRequestGrant(preRequest)
        updateObservation(observation, 'suppressed')
        if (reportFailure) emit({ reason: 'quarantine' })
        return
      }
      const retirement = retired.get(sessionID)
      if (retirement !== undefined) {
        if ((retirement.stepExpiries.get(assistantMessageID) ?? 0) > now) {
          releaseRequestGrant(preRequest)
          updateObservation(observation, 'suppressed')
          if (reportFailure) emit({ reason: 'retired' })
          return
        }
        if (retirement.uncertainUntil > now) {
          releaseRequestGrant(preRequest)
          updateObservation(observation, 'suppressed')
          if (reportFailure) emit({ reason: 'quarantine' })
          return
        }
      }

      const session = sessions.get(sessionID)
      if (session === undefined) {
        releaseRequestGrant(preRequest)
        if (reportFailure) emit({ reason: 'unmatched-missing' })
        return
      }
      const step = session.steps.get(assistantMessageID)
      if (step === undefined || step.terminal) {
        releaseRequestGrant(preRequest)
        if (reportFailure) emit({ reason: 'unmatched-missing' })
        return
      }

      const seedBase: RecoverySeedBase = seedBaseFor(step)

      // `ambiguous` is sticky for the lifetime of a session record, yet the
      // reason for it can drain: once the competing step is gone and the one
      // live step carries one live, bound request, the author of a quota
      // failure is unique again. Only then — quota or workspace-quota only,
      // and every check below mandatory — the flag is cleared so the ordinary
      // quota path runs instead of the suppression below, and `detachStep`
      // cannot turn the drained flag into a quarantine. A further live request
      // that no step claims does not block this: the ownership is named by
      // `step.request`, which is the only request that can be attributed, so
      // one stray request cannot shadow the exact owner. A bound `pending`
      // request clears the flag too, so the ordinary path can defer the quota
      // (see `storeDeferredQuota`) until the credential of that exact request
      // is observed. Every other classification and every imprecise live
      // shape keeps the unchanged ambiguous path. This is a local patch: with
      // the master switch off the sticky upstream suppression stays exactly
      // as it was.
      const preUnboundBinding =
        preRequest === undefined &&
        preSession !== undefined &&
        preStep !== undefined &&
        preSession === session &&
        preStep === step &&
        !preStep.terminal &&
        preStep.providerID === OPENAI &&
        preStep.observedEpoch === gate.epoch
      if (
        patchesEnabled() &&
        session.ambiguous &&
        classification.decision === 'eligible' &&
        (classification.cause === 'quota' ||
          classification.cause === 'workspace-quota') &&
        (strongPreBinding || preUnboundBinding) &&
        preSession === session &&
        preStep === step &&
        !duplicateEvent
      ) {
        const liveSteps = [...session.steps.values()].filter(
          (item) => !item.terminal,
        )
        const liveRequests = session.requests.filter((item) => !item.terminal)
        const boundRequest = step.request
        const freshStep =
          typeof step.observedAt === 'number' &&
          Number.isFinite(step.observedAt) &&
          now >= step.observedAt &&
          now - step.observedAt <= SNAPSHOT_TTL_MS
        const freshSession = now - session.updatedAt < SNAPSHOT_TTL_MS
        if (
          liveSteps.length === 1 &&
          liveSteps[0] === step &&
          freshStep &&
          freshSession
        ) {
          if (
            boundRequest !== undefined &&
            boundRequest === preRequest &&
            !boundRequest.terminal &&
            session.requests.includes(boundRequest) &&
            boundRequest.stepID === assistantMessageID &&
            sameCurrentEpoch(step, boundRequest)
          ) {
            if (boundRequest.credentialState === 'ready') {
              const observedID = acceptedOAuthID(
                boundRequest.observedCredentialID,
              )
              const acceptedStepID =
                step.credentialID === undefined
                  ? undefined
                  : acceptedOAuthID(step.credentialID)
              if (
                observedID !== undefined &&
                (step.credentialID === undefined ||
                  acceptedStepID === observedID)
              ) {
                session.ambiguous = false
              }
            } else if (
              boundRequest.credentialState === 'pending' &&
              liveRequests.length === 1 &&
              liveRequests[0] === boundRequest
            ) {
              session.ambiguous = false
            }
          } else if (preRequest === undefined) {
            // No request was bound to the step when it was observed: the host
            // repeated `model.request` without `assistantMessageID` during
            // retries and left several live requests behind. The step can be
            // attributed only when EVERY live request of the session is a
            // fresh, ready candidate matching the step and all of them agree
            // on one accepted credential, so a pending, unknown, stale,
            // foreign or conflicting live shape still fails closed.
            if (liveRequests.length > 0) {
              let commonID: string | undefined
              let consistent = true
              let chosen: RequestRecord | undefined
              for (const candidate of liveRequests) {
                const id = acceptedOAuthID(candidate.observedCredentialID)
                if (
                  id === undefined ||
                  candidate.credentialState !== 'ready' ||
                  (candidate.stepID !== undefined &&
                    candidate.stepID !== assistantMessageID) ||
                  candidate.sessionID !== sessionID ||
                  candidate.agent !== step.agent ||
                  candidate.providerID !== step.providerID ||
                  candidate.modelID !== step.modelID ||
                  !sameCurrentEpoch(step, candidate) ||
                  typeof candidate.observedAt !== 'number' ||
                  !Number.isFinite(candidate.observedAt) ||
                  now < candidate.observedAt ||
                  now - candidate.observedAt > SNAPSHOT_TTL_MS
                ) {
                  consistent = false
                  break
                }
                if (commonID === undefined) {
                  commonID = id
                } else if (commonID !== id) {
                  consistent = false
                  break
                }
                chosen = candidate
              }
              const stepAccepted =
                step.credentialID === undefined
                  ? undefined
                  : acceptedOAuthID(step.credentialID)
              if (
                consistent &&
                commonID !== undefined &&
                chosen !== undefined &&
                (step.credentialID === undefined ||
                  stepAccepted === commonID)
              ) {
                chosen.stepID = assistantMessageID
                step.request = chosen
                session.ambiguous = false
              }
            }
          }
        }
      }

      if (session.ambiguous) {
        releaseRequestGrant(preRequest ?? step.request)
        session.updatedAt = now
        step.consumed = true
        if (!duplicateEvent) {
          observeStepTerminal(sessionID, session, step, true, data.tokens, now)
        }
        if (fallbackRotationEnabled()) {
          const fallbackRequest = step.request
          // The credential is taken from the original records only. A step
          // that names its own credential must agree with the request it was
          // bound to: both sides accepted and exactly equal, otherwise the
          // pair is refused instead of one side being preferred. A missing or
          // rejected observed id fails closed the same way.
          const fallbackObservedID = acceptedOAuthID(
            fallbackRequest?.observedCredentialID,
          )
          const fallbackStepID =
            step.credentialID === undefined
              ? undefined
              : acceptedOAuthID(step.credentialID)
          const ambiguousID =
            fallbackRequest === undefined
              ? fallbackStepID
              : step.credentialID === undefined
                ? fallbackObservedID
                : fallbackObservedID !== undefined &&
                    fallbackObservedID === fallbackStepID
                  ? fallbackObservedID
                  : undefined
          // TEMPORARY diagnostics
          emit({
            reason: 'stale-detail',
            detail: suppressedDetail(session, 'ambiguous:', ambiguousID),
          })
          // Every fallback runs on evidence taken from the original records. A
          // bound request, when present, must still be live and ready and agree
          // with the step on session, agent, provider, model and ids; the step
          // must be the only live one, with no other live request and no
          // duplicate delivery. A foreign epoch, a terminal step or a request
          // that disagrees all fail closed instead of guessing.
          const requestAttributable =
            fallbackRequest === undefined ||
            (fallbackRequest.credentialState === 'ready' &&
              !fallbackRequest.terminal &&
              fallbackRequest.sessionID === sessionID &&
              fallbackRequest.agent === step.agent &&
              fallbackRequest.providerID === step.providerID &&
              fallbackRequest.modelID === step.modelID &&
              fallbackRequest.stepID === assistantMessageID &&
              fallbackRequest.observedEpoch === step.observedEpoch &&
              acceptedOAuthID(fallbackRequest.observedCredentialID) ===
                ambiguousID)
          if (
            seedBase !== undefined &&
            ambiguousID !== undefined &&
            !duplicateEvent &&
            fallbackRejectionSignal(classification, data.error) &&
            requestAttributable &&
            !step.terminal &&
            step.providerID === OPENAI &&
            step.observedEpoch === gate.epoch &&
            !session.requests.some((item) => !item.terminal) &&
            [...session.steps.values()].filter((item) => !item.terminal)
              .length === 1
          ) {
            void dispatchFallbackRotation(
              rawErrorType ?? '',
              seedBase,
              {
                credentialID: ambiguousID,
                observedAt:
                  fallbackRequest !== undefined
                    ? fallbackRequest.observedAt
                    : step.observedAt,
                observedEpoch:
                  fallbackRequest !== undefined
                    ? fallbackRequest.observedEpoch
                    : step.observedEpoch,
              },
              now,
            )
          }
        }
        detachStep(sessionID, session, assistantMessageID, now)
        const remaining = sessions.get(sessionID)
        if (remaining !== undefined) remaining.updatedAt = now
        updateObservation(observation, 'suppressed')
        if (reportFailure) emit({ reason: 'ambiguous' })
        return
      }

      const request = step.request
      const authorityControl = sharedRotationControl()
      const observationAuthority: ObservationAuthority =
        replay?.authority ?? {
          generation: authorityControl.generation,
          allowed: automaticTraversalAllowed(authorityControl),
        }
      if (request !== undefined) request.autoAuthority = observationAuthority
      const fallbackQuotaCredential =
        request === undefined &&
        classification.decision === 'eligible' &&
        (classification.cause === 'quota' ||
          classification.cause === 'workspace-quota') &&
        rawErrorType !== undefined &&
        step.providerID === OPENAI &&
        step.observedEpoch === gate.epoch &&
        !step.terminal &&
        !step.consumed &&
        typeof step.observedAt === 'number' &&
        Number.isFinite(step.observedAt) &&
        now >= step.observedAt &&
        now - step.observedAt <= SNAPSHOT_TTL_MS &&
        step.credentialID !== undefined &&
        acceptedOAuthID(step.credentialID) !== undefined &&
        !session.requests.some((item) => !item.terminal) &&
        [...session.steps.values()].filter((item) => !item.terminal)
          .length === 1
          ? acceptedOAuthID(step.credentialID as string)
          : undefined
      let suppression:
        | 'unmatched-no-request'
        | 'unmatched-mismatch'
        | 'unmatched-epoch'
        | undefined
      if (reportable) {
        if (request === undefined || request.terminal) {
          if (fallbackQuotaCredential === undefined) {
            suppression = 'unmatched-no-request'
          }
        } else if (
          step.providerID !== OPENAI ||
          request.sessionID !== sessionID ||
          request.agent !== step.agent ||
          request.providerID !== step.providerID ||
          request.modelID !== step.modelID ||
          request.stepID !== assistantMessageID
        ) {
          suppression = 'unmatched-mismatch'
        } else if (!sameCurrentEpoch(step, request)) {
          suppression = 'unmatched-epoch'
        } else if (request.credentialState === 'pending') {
          if (duplicateEvent) {
            const pendingClaim = deferredQuotas.get(
              deferredKey(sessionID, assistantMessageID),
            )
            if (
              pendingClaim !== undefined &&
              pendingClaim.requestID === request.id
            ) {
              releaseRequestGrant(request)
              return
            }
            session.updatedAt = now
            step.consumed = true
            detachStep(sessionID, session, assistantMessageID, now)
            const remaining = sessions.get(sessionID)
            if (remaining !== undefined) remaining.updatedAt = now
            updateObservation(observation, 'suppressed')
            return
          }
          storeDeferredQuota(
            {
              requestID: request.id,
              sessionID,
              assistantMessageID,
              errorType: rawErrorType ?? 'unknown',
              tokens: data.tokens,
              failureAt: now,
              expiresAt: now + SNAPSHOT_TTL_MS,
              classification,
              observation,
              authority: observationAuthority,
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
      if (!duplicateEvent) {
        observeStepTerminal(sessionID, session, step, true, data.tokens, now)
      }

      let failure: Failure | undefined
      if (
        reportable &&
        suppression === undefined &&
        rawErrorType !== undefined &&
        request !== undefined &&
        request.credentialState === 'ready' &&
        step.providerID === OPENAI
      ) {
        failure = {
          providerID: OPENAI,
          type: rawErrorType,
          observedCredentialID: request.observedCredentialID as string,
          observedEpoch: request.observedEpoch,
          observedAt: request.observedAt,
          ...(step.credentialID !== undefined
            ? { stepCredentialID: step.credentialID }
            : {}),
        }
      } else if (
        reportable &&
        suppression === undefined &&
        rawErrorType !== undefined &&
        request === undefined &&
        fallbackQuotaCredential !== undefined &&
        step.providerID === OPENAI
      ) {
        failure = {
          providerID: OPENAI,
          type: rawErrorType,
          observedCredentialID: fallbackQuotaCredential,
          observedEpoch: step.observedEpoch,
          observedAt: step.observedAt,
          stepCredentialID: fallbackQuotaCredential,
        }
      }
      const requestGrant = request?.traversalGrant
      const failureVariant =
        step.variant ??
        (isRecord(data.model) && typeof data.model.variant === 'string'
          ? data.model.variant
          : undefined)
      const grant = exactRequestGrant(
        request,
        assistantMessageID,
        failureVariant,
      )
      const authority = observationAuthority
      if (request !== undefined) request.autoAuthority = authority
      if (
        requestGrant !== undefined &&
        grant === undefined &&
        suppression === undefined
      ) {
        // TEMPORARY diagnostics for stale grants; remove after root cause is known.
        // Only fixed codes are collected: a step id or a variant string is a raw
        // identifier and must never be reported, so a mismatch is named by its
        // code alone (Invariant 8).
        const staleChecks: string[] = []
        if (request === undefined || requestGrant === undefined) {
          staleChecks.push('no-grant')
        } else {
          if (request.credentialState !== 'ready') staleChecks.push('not-ready')
          if (request.terminal) staleChecks.push('terminal')
          if (requestGrant.owner !== observerToken) staleChecks.push('owner')
          if (requestGrant.sessionID !== request.sessionID) {
            staleChecks.push('session')
          }
          if (requestGrant.activeRequestID !== request.id) {
            staleChecks.push('active-id')
          }
          if (
            typeof request.observedCredentialID !== 'string' ||
            request.observedCredentialID.length === 0 ||
            requestGrant.currentID !== request.observedCredentialID
          ) {
            staleChecks.push('observed-id')
          }
          if (disabled) staleChecks.push('live-disabled')
          if (sharedRotationControl().traversal !== requestGrant) {
            staleChecks.push('live-traversal')
          }
          if (requestGrant.generation !== sharedRotationControl().generation) {
            staleChecks.push('live-generation')
          }
          if (!(requestGrant.deadline > Date.now())) {
            staleChecks.push('live-deadline')
          }
          if (gate.epoch !== requestGrant.expectedEpoch) {
            staleChecks.push('live-epoch')
          }
          const staleExpectedStep = requestGrant.expectedStepID
          if (
            staleExpectedStep !== undefined &&
            assistantMessageID !== undefined &&
            assistantMessageID.length > 0 &&
            staleExpectedStep !== assistantMessageID
          ) {
            staleChecks.push('step-id')
          }
          const staleVariant = requestGrant.binding.model.variant
          if (
            staleVariant !== undefined &&
            failureVariant !== undefined &&
            failureVariant !== staleVariant
          ) {
            staleChecks.push('variant')
          }
        }
        emit({
          reason: 'stale-detail',
          detail: staleChecks.length === 0 ? 'none' : staleChecks.join(','),
        })
        // A stale grant means the request lost its traversal binding before the
        // failure landed. The fallback layer never retries the switch here: the
        // grant, the epoch or the target moved, so the event can no longer be
        // attributed to the profile it claims, and re-dispatching would guess.
        releaseTraversal(requestGrant)
        detachStep(sessionID, session, assistantMessageID, now)
        const remaining = sessions.get(sessionID)
        if (remaining !== undefined) remaining.updatedAt = now
        updateObservation(observation, 'suppressed')
        emitStaleDetail({ outcome: 'stale' })
        emit({ reason: 'quota', result: { outcome: 'stale' } })
        return
      }
      let confirmationClaim: TerminalConfirmationClaim | undefined
      if (
        classification.decision === 'confirm-account' &&
        strongPreBinding &&
        failure !== undefined &&
        request !== undefined &&
        typeof request.observedCredentialID === 'string' &&
        request.observedCredentialID.length > 0
      ) {
        const remainingRequests = session.requests.filter(
          (candidate) =>
            candidate.stepID !== assistantMessageID && candidate !== request,
        ).length
        const remainingSteps = Math.max(0, session.steps.size - 1)
        const claim: TerminalConfirmationClaim = {
          owner: observerToken,
          sessionID,
          assistantMessageID,
          agent: step.agent,
          providerID: step.providerID,
          modelID: step.modelID,
          ...(step.variant !== undefined ? { variant: step.variant } : {}),
          requestID: request.id,
          requestObservedEpoch: request.observedEpoch,
          requestObservedAt: request.observedAt,
          observedCredentialID: request.observedCredentialID,
          ...(step.credentialID !== undefined
            ? { stepCredentialID: step.credentialID }
            : {}),
          epoch: gate.epoch,
          failureAt: now,
          failureObservedAt: failure.observedAt,
          deadline: failure.observedAt + SNAPSHOT_TTL_MS,
          activityMark: seedBase.activityMark,
          session,
          request,
          sessionRetained: remainingRequests > 0 || remainingSteps > 0,
          retirementExpiry: now + SNAPSHOT_TTL_MS,
        }
        confirmationClaim = Object.freeze(claim)
      }
      // `detachStep` retires the request and deletes the step below, so the
      // stop-path fallback gate samples the live shape here, while the failure
      // is still attached: the request's terminal state, the step's liveness,
      // that this step is the only live one and that no other request is live.
      const requestWasTerminal = request?.terminal === true
      const stepWasLive = !step.terminal
      const stepIsOnlyLiveStep =
        stepWasLive &&
        ![...session.steps.values()].some(
          (item) => item !== step && !item.terminal,
        )
      const noOtherLiveRequest = !session.requests.some(
        (item) => item !== request && !item.terminal,
      )
      detachStep(sessionID, session, assistantMessageID, now)
      const remaining = sessions.get(sessionID)
      if (remaining !== undefined) {
        remaining.updatedAt = now
      }

      if (now < globalQuarantineUntil) {
        releaseRequestGrant(request)
        updateObservation(observation, 'suppressed')
        if (reportFailure) emit({ reason: 'quarantine' })
        return
      }
      if (!reportable) {
        // A `stop` classification alone never rotates: only an explicit
        // account-rejection signal unlocks the opt-in fallback, and only on a
        // live, uniquely attributed request for a single live step with the
        // original epoch, time and ids. The request is already retired by
        // `detachStep` above, so its live terminal state is the
        // `requestWasTerminal` sample, not the stale record.
        const fallbackObservedID =
          request === undefined
            ? undefined
            : acceptedOAuthID(request.observedCredentialID)
        const fallbackStepID =
          step.credentialID === undefined
            ? undefined
            : acceptedOAuthID(step.credentialID)
        // An accepted id is mandatory, and a step naming its own credential
        // must match the observed one exactly; a rejected or disagreeing pair
        // fails closed instead of one side being preferred.
        const fallbackCredentialID =
          fallbackObservedID === undefined
            ? undefined
            : step.credentialID === undefined ||
                fallbackObservedID === fallbackStepID
              ? fallbackObservedID
              : undefined
        if (
          fallbackRotationEnabled() &&
          fallbackRejectionSignal(classification, data.error) &&
          fallbackCredentialID !== undefined &&
          !duplicateEvent &&
          stepWasLive &&
          stepIsOnlyLiveStep &&
          noOtherLiveRequest &&
          request !== undefined &&
          !requestWasTerminal &&
          request.credentialState === 'ready' &&
          typeof request.observedAt === 'number' &&
          Number.isFinite(request.observedAt) &&
          step.providerID === OPENAI &&
          request.sessionID === sessionID &&
          request.agent === step.agent &&
          request.providerID === step.providerID &&
          request.modelID === step.modelID &&
          request.stepID === assistantMessageID &&
          sameCurrentEpoch(step, request)
        ) {
          void dispatchFallbackRotation(
            fallbackErrorType,
            seedBase,
            {
              credentialID: fallbackCredentialID,
              observedAt: request.observedAt,
              observedEpoch: request.observedEpoch,
            },
            now,
          )
        }
        releaseRequestGrant(request)
        return
      }
      if (recoverPoolScopeFailure(rawErrorType ?? '', data.error, seedBase, now))
        return
      if (suppression !== undefined) {
        releaseRequestGrant(request)
        updateObservation(observation, 'suppressed')
        if (reportFailure) emit({ reason: suppression })
        return
      }
      if (failure === undefined) {
        releaseRequestGrant(request)
        updateObservation(observation, 'suppressed')
        if (reportFailure) emit({ reason: 'unmatched-mismatch' })
        return
      }
      if (duplicateEvent) {
        releaseRequestGrant(request)
        return
      }
      if (
        strongPreBinding &&
        (classification.decision === 'eligible' ||
          classification.decision === 'confirm-account')
      ) {
        captureInterruption(seedBase, now, {
          failure,
          ...(classification.decision === 'eligible'
            ? { cause: classification.cause }
            : {}),
        })
      }
      if (classification.decision === 'confirm-account') {
        void confirmAccountAndDispatch(
          failure,
          classification,
          seedBase,
          now,
          observation,
          confirmationClaim,
          grant,
          authority,
        )
        return
      }
      if (classification.decision === 'eligible') {
        void dispatchQuota(
          failure,
          classification.cause,
          seedBase,
          now,
          observation,
          grant,
          authority,
        )
      } else if (grant !== undefined) {
        releaseTraversal(grant)
      }
      // No second dispatch after an `eligible` or `confirm-account` failure:
      // those paths already own the rotation attempt, and a fallback on top of
      // them would switch twice for one event.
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
        (retirement.uncertainUntil > now ||
          (retirement.stepExpiries.get(assistantMessageID) ?? 0) > now)
      ) {
        return
      }
      const session = sessions.get(sessionID)
      if (session === undefined) return
      const step = session.steps.get(assistantMessageID)
      if (step === undefined) return

      session.updatedAt = now
      const failed = data.finish === 'error'
      const request = step.request
      const observedCredentialID =
        request === undefined
          ? undefined
          : acceptedOAuthID(request.observedCredentialID)
      const stepCredentialID =
        step.credentialID === undefined
          ? undefined
          : acceptedOAuthID(step.credentialID)
      if (!failed && data.finish === 'stop') {
        const control = sharedRotationControl()
        const current = control.traversal
        const tagged = request?.traversalGrant
        const grant =
          tagged !== undefined && current === tagged ? tagged : current
        if (
          grant !== undefined &&
          control.traversal === grant &&
          grant.owner === observerToken &&
          grant.sessionID === sessionID &&
          ((tagged !== undefined && tagged === grant) ||
            (request !== undefined &&
              grant.activeRequestID === request.id) ||
            (grant.expectedStepID !== undefined &&
              grant.expectedStepID === assistantMessageID))
        ) {
          releaseTraversal(grant)
        }
      }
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
        sameCurrentEpoch(step, request) &&
        request.credentialState === 'ready' &&
        observedCredentialID !== undefined &&
        observedCredentialID === gate.lastActivatedID &&
        (step.credentialID === undefined ||
          stepCredentialID === observedCredentialID)
      ) {
        const pendingHistorical = gate.historicalCheck
        if (pendingHistorical === undefined) {
          resetChain(gate)
        } else if (
          pendingHistorical.epoch === gate.epoch &&
          pendingHistorical.target === observedCredentialID &&
          pendingHistorical.id !== observedCredentialID
        ) {
          pendingHistorical.resetOnSafe = true
        }
      }
      if (!failed && backoffEnabled() && typeof stepCredentialID === 'string') {
        gate.failureCounts?.delete(stepCredentialID)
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

    /**
     * Return to token sharing: while the synthetic pool is active and no session
     * is running, activate the first non-member OAuth profile that is neither
     * blocked nor excluded. Best-effort, silent and never throws.
     */
    const maybeReturnToTokenSharing = async (): Promise<void> => {
      if (!preferTokenSharingEnabled() || !codexPoolEnabled()) return
      if (disabled || gate.busy) return
      const now = Date.now()
      // Same spacing rule as the rotation path: cooldownUntil is the end of the
      // window opened by the previous switch, so a return may not shorten it.
      const sinceSwitch = now - (gate.cooldownUntil - SWITCH_COOLDOWN_MS)
      if (gate.cooldownUntil > now || sinceSwitch < SWITCH_COOLDOWN_MS) return
      try {
        const active = await port.active()
        if (asProfile(active)?.id !== CODEX_POOL_ID) return
        const connections = await port.connections()
        const members = codexPoolMembers()
        let target: string | undefined
        for (const connection of connections) {
          if (!isRecord(connection)) continue
          if (connection.method !== 'oauth') continue
          const id = text(connection.id).trim()
          if (id.length === 0 || id === CODEX_POOL_ID) continue
          const label = text(connection.label).trim().toLowerCase()
          if (members.has(id.toLowerCase())) continue
          if (label.length > 0 && members.has(label)) continue
          if ((gate.blockedUntil?.get(id) ?? 0) > now) continue
          if ((gate.excludedUntil.get(id) ?? 0) > now) continue
          target = id
          break
        }
        if (target === undefined) return
        if (disabled || gate.busy) return
        await port.activate(target)
        gate.lastActivatedID = target
      } catch {
        // Returning to token sharing is best-effort and never throws.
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
        retirement.uncertainUntil = 0
        if (!pruneRetirement(retirement, now)) retired.delete(sessionID)
      }
      triggerPending(sessionID)
      if (sessions.size === 0) void maybeReturnToTokenSharing()
    }

    const handleEvent = (event: unknown): void => {
      if (disabled || !isRecord(event)) return
      const data = event.data
      switch (event.type) {
        case 'credential.switched':
          handleCredentialSwitched(data, event)
          return
        case 'credential.updated':
          handleCredentialUpdated(data)
          return
        case 'session.step.started':
          handleStepStarted(data)
          return
        case 'session.step.failed':
          handleStepFailed(data, undefined, undefined, event)
          return
        case 'session.execution.failed':
          handleObservedFailure('execution', data, event)
          return
        case 'session.tool.failed':
          handleObservedFailure('tool', data, event)
          return
        case 'session.compaction.failed':
          handleObservedFailure('compaction', data, event)
          return
        case 'session.step.ended':
          handleStepEnded(data)
          return
        case 'session.retry.scheduled':
          handleObservedFailure('retry', data, event)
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
      const agent = text(event.agent)
      const modelValue = isRecord(event.model) ? event.model : undefined
      const modelID = modelValue === undefined ? '' : text(modelValue.id)
      const providerID =
        modelValue === undefined ? '' : text(modelValue.providerID)
      const assistantMessageID = text(event.assistantMessageID)
      const kindToken =
        event.kind === 'primary' ||
        event.kind === 'title' ||
        event.kind === 'compaction' ||
        event.kind === 'generate'
          ? event.kind
          : typeof event.kind === 'string'
            ? 'other'
            : 'unknown'
      const control = sharedRotationControl()
      const candidateGrant = control.traversal
      let admittedGrant: TraversalState | undefined
      const secondaryLiveGrant =
        candidateGrant !== undefined &&
        candidateGrant.owner === observerToken &&
        candidateGrant.sessionID === requestSessionID &&
        candidateGrant.activeRequestID !== undefined &&
        event.kind !== 'primary' &&
        requestSessionID.length > 0 &&
        agent.length > 0 &&
        modelID.length > 0 &&
        providerID === OPENAI &&
        traversalGrantLive(candidateGrant) &&
        candidateGrant.binding.agent === agent &&
        candidateGrant.binding.model.providerID === OPENAI &&
        candidateGrant.binding.model.id === modelID &&
        !(
          candidateGrant.binding.model.variant !== undefined &&
          modelValue !== undefined &&
          typeof modelValue.variant === 'string' &&
          modelValue.variant !== candidateGrant.binding.model.variant
        )
      if (
        candidateGrant !== undefined &&
        candidateGrant.owner === observerToken &&
        candidateGrant.sessionID === requestSessionID &&
        candidateGrant.phase === 'awaiting-result' &&
        candidateGrant.activeRequestID === undefined &&
        event.kind === 'primary' &&
        providerID === OPENAI &&
        requestSessionID.length > 0 &&
        agent.length > 0 &&
        modelID.length > 0 &&
        traversalGrantLive(candidateGrant, 'awaiting-result') &&
        candidateGrant.binding.agent === agent &&
        candidateGrant.binding.model.providerID === OPENAI &&
        candidateGrant.binding.model.id === modelID &&
        !(
          candidateGrant.binding.model.variant !== undefined &&
          modelValue !== undefined &&
          typeof modelValue.variant === 'string' &&
          modelValue.variant !== candidateGrant.binding.model.variant
        )
      ) {
        admittedGrant = candidateGrant
      } else if (
        candidateGrant !== undefined &&
        candidateGrant.owner === observerToken &&
        candidateGrant.sessionID === requestSessionID &&
        !secondaryLiveGrant &&
        (candidateGrant.activeRequestID !== undefined ||
          event.kind === 'primary' ||
          candidateGrant.phase !== 'awaiting-result')
      ) {
        releaseTraversal(candidateGrant)
      }
      if (admittedGrant === undefined) {
        if (!secondaryLiveGrant) bumpActivity(requestSessionID)
        if (event.kind !== 'primary') return
        if (modelValue === undefined || providerID !== OPENAI) return
      }
      const sessionID = requestSessionID
      if (
        sessionID.length === 0 ||
        agent.length === 0 ||
        modelID.length === 0
      ) {
        if (admittedGrant !== undefined) releaseTraversal(admittedGrant)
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
        assistantMessageID,
      )
      if (request === undefined) {
        if (admittedGrant !== undefined) releaseTraversal(admittedGrant)
        return
      }
      if (admittedGrant !== undefined) {
        request.traversalGrant = admittedGrant
        admittedGrant.activeRequestID = request.id
        if (assistantMessageID.length > 0) {
          admittedGrant.expectedStepID = assistantMessageID
        }
        admittedGrant.phase = 'dispatching'
      }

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

    const needsAuthConnection = (value: Record<string, unknown>): boolean => {
      const status = value.status
      if (status === 'needs_auth') return true
      return isRecord(status) && status.status === 'needs_auth'
    }

    const safeProfileLabel = (
      value: unknown,
      rawIDs: readonly string[],
    ): string | undefined => {
      if (typeof value !== 'string') return undefined
      let label = value.trim()
      if (label.length === 0) return undefined
      if (/[\u0000-\u001f\u007f]/.test(label)) return undefined
      if (label.includes('@')) return undefined
      if (/\b(?:bearer|token|secret|password|api[_-]?key)\b/i.test(label)) {
        return undefined
      }
      if (
        /(?:^|[^A-Za-z0-9])sk-/i.test(label) ||
        /eyJ/i.test(label) ||
        /[0-9a-f]{16,}/i.test(label) ||
        /[A-Za-z0-9_-]{32,}/.test(label)
      ) {
        return undefined
      }
      const lower = label.toLowerCase()
      for (const raw of rawIDs) {
        if (raw.length === 0) continue
        const rawLower = raw.toLowerCase()
        if (raw.length >= 2 && lower === rawLower) return undefined
        if (raw.length >= 4 && lower.includes(rawLower)) return undefined
      }
      if (label.length > MAX_PROFILE_LABEL_LENGTH) {
        label = label.slice(0, MAX_PROFILE_LABEL_LENGTH).trim()
      }
      return label.length === 0 ? undefined : label
    }

    const validDashboardNumbers = (
      value: unknown,
      length: number,
    ): value is readonly number[] => {
      if (!Array.isArray(value) || value.length !== length) return false
      const seen = new Set<number>()
      for (const item of value) {
        if (
          typeof item !== 'number' ||
          !Number.isSafeInteger(item) ||
          item <= 0 ||
          item > MAX_PROFILE_ORDINAL ||
          seen.has(item)
        ) {
          return false
        }
        seen.add(item)
      }
      return true
    }

    const profileNumbersFor = (
      ids: readonly string[],
    ): readonly (number | undefined)[] | undefined => {
      try {
        const value = usage?.profileNumbers?.(ids)
        return Array.isArray(value)
          ? (value as readonly (number | undefined)[])
          : undefined
      } catch {
        return undefined
      }
    }

    const readDashboardInventory = async (): Promise<
      DashboardInventory | undefined
    > => {
      let connections: readonly unknown[]
      try {
        connections = await port.connections()
      } catch {
        return undefined
      }
      if (!Array.isArray(connections)) return undefined
      const rawIDs = new Set<string>()
      const pending: Array<{
        id: string
        activatable: boolean
        labelSource?: string
      }> = []
      const seen = new Set<string>()
      for (const connection of connections) {
        if (isRecord(connection)) {
          if (typeof connection.id === 'string' && connection.id.length > 0) {
            rawIDs.add(connection.id)
          }
          if (
            typeof connection.credentialID === 'string' &&
            connection.credentialID.length > 0
          ) {
            rawIDs.add(connection.credentialID)
          }
        }
        let id: string | undefined
        let activatable = false
        const profile = asProfile(connection)
        if (profile !== undefined) {
          id = profile.id
          activatable = true
        } else if (
          isRecord(connection) &&
          connection.type === 'credential' &&
          connection.method === 'oauth' &&
          needsAuthConnection(connection)
        ) {
          const normalized = asProfile({
            type: 'credential',
            method: 'oauth',
            id: connection.id,
          })
          if (normalized !== undefined) {
            id = normalized.id
            activatable = false
          }
        }
        if (id === undefined) continue
        if (seen.has(id)) return undefined
        seen.add(id)
        const labelSource =
          isRecord(connection) && typeof connection.label === 'string'
            ? connection.label
            : undefined
        pending.push({
          id,
          activatable,
          ...(labelSource !== undefined ? { labelSource } : {}),
        })
      }
      let activeID: string | undefined
      try {
        const active = await port.active()
        const activeProfile = asProfile(active)
        if (activeProfile !== undefined) {
          activeID = activeProfile.id
        } else if (
          isRecord(active) &&
          active.type === 'credential' &&
          active.method === 'oauth' &&
          needsAuthConnection(active)
        ) {
          const normalized = asProfile({
            type: 'credential',
            method: 'oauth',
            id: active.id,
          })
          if (normalized !== undefined) activeID = normalized.id
        }
      } catch {
        return undefined
      }
      const ids = pending.map((item) => item.id)
      const observer = usage
      try {
        observer?.inventory?.(ids, activeID ?? null)
      } catch {
        // Usage registration is best-effort.
      }
      let numbers = profileNumbersFor(ids)
      if (!validDashboardNumbers(numbers, ids.length)) {
        if (observer !== undefined && typeof observer.flush === 'function') {
          try {
            await Promise.resolve(observer.flush())
          } catch {
            // Flush is best-effort.
          }
        }
        numbers = profileNumbersFor(ids)
      }
      if (!validDashboardNumbers(numbers, ids.length)) return undefined
      const rawIDList = [...rawIDs]
      const entries: DashboardInventoryEntry[] = []
      for (let index = 0; index < pending.length; index += 1) {
        const item = pending[index]
        const number = numbers[index]
        if (item === undefined || number === undefined) return undefined
        const label =
          item.labelSource !== undefined
            ? safeProfileLabel(item.labelSource, rawIDList)
            : undefined
        entries.push({
          id: item.id,
          number,
          activatable: item.activatable,
          ...(label !== undefined ? { label } : {}),
        })
      }
      entries.sort((left, right) => left.number - right.number)
      let activeNumber: number | undefined
      if (activeID !== undefined) {
        const activeEntry = entries.find((entry) => entry.id === activeID)
        if (activeEntry === undefined) {
          activeID = undefined
        } else {
          activeNumber = activeEntry.number
        }
      }
      const mapping = JSON.stringify(
        entries.map((entry) => [
          entry.number,
          entry.id,
          entry.activatable ? 1 : 0,
        ]),
      )
      return { entries, activeID, activeNumber, mapping }
    }

    const dashboardDataFor = (
      activeFallback: number | null,
      now: number,
    ): LiveView['data'] => {
      try {
        const value = usage?.snapshot?.()
        if (isRecord(value)) return value as unknown as LiveView['data']
      } catch {
        // Snapshot fallback below.
      }
      return {
        startedAt: now,
        updatedAt: now,
        active: activeFallback,
        profiles: [],
        switches: [],
        unattributed: 0,
      }
    }

    const dashboardHistoryFor = (): LiveView['history'] => {
      try {
        const value = usage?.history?.()
        if (!Array.isArray(value)) return []
        return value
          .filter((entry) => isRecord(entry))
          .slice(-100) as unknown as LiveView['history']
      } catch {
        return []
      }
    }

    const validDashboardInterruptionBinding = (
      value: unknown,
    ): value is DashboardInterruptionBinding => {
      if (!isRecord(value)) return false
      if (!validCapturedInterruption(value.entry)) return false
      if (
        typeof value.key !== 'string' ||
        typeof value.sessionID !== 'string' ||
        typeof value.assistantMessageID !== 'string' ||
        typeof value.agent !== 'string' ||
        !isRecord(value.model) ||
        typeof value.model.providerID !== 'string' ||
        typeof value.model.id !== 'string' ||
        (value.model.variant !== undefined &&
          typeof value.model.variant !== 'string') ||
        typeof value.failureAt !== 'number' ||
        !Number.isFinite(value.failureAt) ||
        typeof value.deadline !== 'number' ||
        !Number.isFinite(value.deadline) ||
        typeof value.activityMark !== 'number' ||
        !Number.isFinite(value.activityMark) ||
        (value.goalExpectedID !== undefined &&
          typeof value.goalExpectedID !== 'string') ||
        (value.goalOtherMark !== undefined &&
          (typeof value.goalOtherMark !== 'number' ||
            !Number.isFinite(value.goalOtherMark)))
      ) {
        return false
      }
      return true
    }

    const pruneDashboardRevisions = (
      revisions: Map<string, DashboardRevision>,
      now: number,
    ): void => {
      for (const [key, record] of revisions) {
        if (
          !isRecord(record) ||
          typeof record.owner !== 'object' ||
          record.owner === null ||
          typeof record.epoch !== 'number' ||
          !Number.isFinite(record.epoch) ||
          typeof record.activeNumber !== 'number' ||
          !Number.isSafeInteger(record.activeNumber) ||
          typeof record.activeID !== 'string' ||
          typeof record.mapping !== 'string' ||
          typeof record.issuedAt !== 'number' ||
          !Number.isFinite(record.issuedAt) ||
          typeof record.expiresAt !== 'number' ||
          !Number.isFinite(record.expiresAt) ||
          (record.interruption !== undefined &&
            !validDashboardInterruptionBinding(record.interruption)) ||
          record.expiresAt <= now ||
          record.issuedAt > now ||
          now - record.issuedAt > DASHBOARD_REVISION_TTL_MS
        ) {
          revisions.delete(key)
        }
      }
    }

    const interruptionActivityMatches = (
      entry: CapturedInterruption,
    ): boolean => {
      const current = activity.get(entry.sessionID)
      if (entry.owners.has(observerToken)) {
        const expected = entry.activityMarks.get(observerToken) ?? entry.activityMark
        return (current ?? 0) === expected
      }
      if (current === undefined) return true
      return current === entry.activityMark
    }

    const boundInterruption = (
      binding: DashboardInterruptionBinding,
      at: number,
    ): CapturedInterruption | undefined => {
      if (!validDashboardInterruptionBinding(binding)) return undefined
      const entry = binding.entry
      if (
        entry.key !== binding.key ||
        entry.sessionID !== binding.sessionID ||
        entry.assistantMessageID !== binding.assistantMessageID ||
        entry.agent !== binding.agent ||
        entry.model.providerID !== binding.model.providerID ||
        entry.model.id !== binding.model.id ||
        entry.model.variant !== binding.model.variant ||
        entry.failureAt !== binding.failureAt ||
        entry.deadline !== binding.deadline ||
        entry.activityMark !== binding.activityMark ||
        entry.goalExpectedID !== binding.goalExpectedID ||
        entry.goalOtherMark !== binding.goalOtherMark
      ) {
        return undefined
      }
      if (!(entry.deadline > at)) return undefined
      if (interruptionStore().entries.get(entry.key) !== entry) {
        return undefined
      }
      const entries = liveInterruptions(at)
      if (entries.length !== 1 || entries[0] !== entry) return undefined
      if (!interruptionActivityMatches(entry)) return undefined
      const goal = goals.get(entry.sessionID)
      if (entry.goalExpectedID !== undefined) {
        if (
          goal === undefined ||
          goal.id !== entry.goalExpectedID ||
          goal.status === 'complete'
        ) {
          removeInterruption(entry.sessionID, entry.assistantMessageID)
          return undefined
        }
      } else {
        if (
          (goalOtherEvents.get(entry.sessionID) ?? 0) !==
          (entry.goalOtherMark ?? 0)
        ) {
          removeInterruption(entry.sessionID, entry.assistantMessageID)
          return undefined
        }
        if (goal !== undefined && goal.status === 'complete') {
          removeInterruption(entry.sessionID, entry.assistantMessageID)
          return undefined
        }
      }
      return entry
    }

    const resumeCapturedInterruption = async (
      targetConnectionID: string,
      now: number,
      binding: DashboardInterruptionBinding,
    ): Promise<boolean> => {
      if (disabled) return false
      const entry = boundInterruption(binding, now)
      if (entry === undefined) return false
      if (!(entry.deadline > now)) return false
      if (!interruptionActivityMatches(entry)) return false
      let matched = false
      try {
        matched = await activeMatches(targetConnectionID)
      } catch {
        matched = false
      }
      const afterActive = Date.now()
      if (!matched || disabled) return false
      if (!(entry.deadline > afterActive)) return false
      if (!interruptionActivityMatches(entry)) return false
      if (boundInterruption(binding, afterActive) !== entry) return false
      const goal = goals.get(entry.sessionID)
      const seedBase: RecoverySeedBase = {
        sessionID: entry.sessionID,
        assistantMessageID: entry.assistantMessageID,
        agent: entry.agent,
        model: {
          providerID: entry.model.providerID,
          id: entry.model.id,
          ...(entry.model.variant !== undefined
            ? { variant: entry.model.variant }
            : {}),
        },
        ...(entry.goalExpectedID !== undefined
          ? { goalExpectedID: entry.goalExpectedID }
          : {}),
        ...(entry.goalOtherMark !== undefined
          ? { goalOtherMark: entry.goalOtherMark }
          : {}),
        activityMark: entry.activityMark,
      }
      const seed: RecoverySeed = {
        ...seedBase,
        targetConnectionID,
        failureAt: entry.failureAt,
        deadline: entry.deadline,
      }
      const pausedGoalResume =
        goal !== undefined &&
        goal.status === 'paused' &&
        goal.failureRelated &&
        goal.updatedAt >= entry.failureAt &&
        (entry.goalExpectedID !== undefined
          ? goal.id === entry.goalExpectedID
          : (entry.goalOtherMark ?? 0) ===
            (goalOtherEvents.get(entry.sessionID) ?? 0))
      if (pausedGoalResume) {
        let state:
          | {
              session: Record<string, unknown>
              idle: boolean
              timeValid: boolean
            }
          | undefined
        try {
          state = inspectSessionState(
            entry.sessionID,
            await ctx.session.get({ sessionID: entry.sessionID }),
          )
        } catch {
          state = undefined
        }
        const agent = state === undefined ? '' : text(state.session.agent)
        const model =
          state !== undefined && isRecord(state.session.model)
            ? modelIdentity(state.session.model)
            : undefined
        if (
          state === undefined ||
          !state.timeValid ||
          agent !== entry.agent ||
          model === undefined ||
          !sameModel(model, seedBase.model)
        ) {
          removeInterruption(entry.sessionID, entry.assistantMessageID)
          return false
        }
      } else {
        let inspection: Inspection | undefined
        try {
          inspection = await inspectRecovery(seed)
        } catch {
          inspection = undefined
        }
        if (disabled) return false
        if (inspection === undefined) {
          removeInterruption(entry.sessionID, entry.assistantMessageID)
          return false
        }
        let decision: ReturnType<typeof decideRecovery>
        try {
          decision = decideRecovery(
            inspection.candidate,
            inspection.snapshot,
            Date.now(),
          )
        } catch {
          removeInterruption(entry.sessionID, entry.assistantMessageID)
          return false
        }
        if (decision !== 'eligible' && decision !== 'not-idle') {
          removeInterruption(entry.sessionID, entry.assistantMessageID)
          return false
        }
      }
      const beforeSchedule = Date.now()
      if (!interruptionActivityMatches(entry)) {
        removeInterruption(entry.sessionID, entry.assistantMessageID)
        return false
      }
      if (beforeSchedule >= entry.deadline) {
        removeInterruption(entry.sessionID, entry.assistantMessageID)
        return false
      }
      if (boundInterruption(binding, beforeSchedule) !== entry) {
        return false
      }
      const scheduled = scheduleRecovery(
        seedBase,
        targetConnectionID,
        entry.failureAt,
        entry.deadline,
      )
      if (!scheduled) return false
      removeInterruption(entry.sessionID, entry.assistantMessageID)
      return true
    }

    let releaseDashboard: (() => Promise<void>) | undefined
    const dashboardStateForGate = (): SharedDashboardState | undefined => {
      const existing = Reflect.get(globalThis, DASHBOARD_STATE_KEY)
      if (
        isRecord(existing) &&
        existing.gate === gate &&
        existing.owners instanceof Map &&
        existing.revisions instanceof Map &&
        existing.controller instanceof AbortController &&
        typeof existing.closed === 'boolean' &&
        typeof existing.activeOwner === 'object' &&
        existing.activeOwner !== null
      ) {
        return existing as unknown as SharedDashboardState
      }
      return undefined
    }

    const retireStaleDashboardState = (raw: unknown): void => {
      if (!isRecord(raw)) return
      try {
        if (Reflect.get(globalThis, DASHBOARD_STATE_KEY) === raw) {
          Reflect.deleteProperty(globalThis, DASHBOARD_STATE_KEY)
        }
      } catch {
        // Best-effort.
      }
      try {
        raw.closed = true
      } catch {
        // Best-effort.
      }
      try {
        const controller = raw.controller
        if (controller instanceof AbortController) controller.abort()
      } catch {
        // Best-effort.
      }
      try {
        const handle = raw.handle
        if (isRecord(handle) && typeof handle.close === 'function') {
          void Promise.resolve(handle.close.call(handle)).catch(() => {})
        }
      } catch {
        // Best-effort.
      }
      try {
        const owners = raw.owners
        if (owners instanceof Map) {
          for (const owner of owners.values()) {
            if (!isRecord(owner)) continue
            const ownerUsage = owner.usage
            if (
              isRecord(ownerUsage) &&
              typeof ownerUsage.setLiveAvailable === 'function'
            ) {
              ownerUsage.setLiveAvailable(false)
            }
          }
          owners.clear()
        }
      } catch {
        // Best-effort.
      }
    }

    const startDashboardOwner = async (): Promise<void> => {
      if (disabled || !dashboardEnabled()) return
      let state: SharedDashboardState
      const existingRaw = Reflect.get(globalThis, DASHBOARD_STATE_KEY)
      const existing = dashboardStateForGate()
      if (existing !== undefined && !existing.closed) {
        state = existing
      } else {
        if (existingRaw !== undefined) retireStaleDashboardState(existingRaw)
        state = {
          gate,
          owners: new Map(),
          activeOwner: observerToken,
          controller: new AbortController(),
          closed: false,
          revisions: new Map(),
        }
        try {
          Reflect.set(globalThis, DASHBOARD_STATE_KEY, state)
        } catch {
          return
        }
      }

      const host: DashboardHost = {
        async view(): Promise<LiveView | undefined> {
          if (
            disabled ||
            state.closed ||
            !state.owners.has(observerToken) ||
            state.activeOwner !== observerToken
          ) {
            return undefined
          }
          try {
            const inventory = await readDashboardInventory()
            if (inventory === undefined || disabled || state.closed) {
              return undefined
            }
            const now = Date.now()
            pruneDashboardRevisions(state.revisions, now)
            let revision = ''
            do {
              revision = randomBytes(24).toString('base64url')
            } while (state.revisions.has(revision))
            if (state.revisions.size >= DASHBOARD_MAX_REVISIONS) {
              const oldest = state.revisions.keys().next().value
              if (oldest !== undefined) state.revisions.delete(oldest)
            }
            const activeNumber = inventory.activeNumber ?? 0
            const activeID = inventory.activeID ?? ''
            const live = liveInterruptions(now)
            const captured =
              live.length === 1 &&
              live[0] !== undefined &&
              validCapturedInterruption(live[0]) &&
              interruptionStore().entries.get(live[0].key) === live[0] &&
              live[0].deadline > now
                ? live[0]
                : undefined
            const interruption: DashboardInterruptionBinding | undefined =
              captured === undefined
                ? undefined
                : {
                    entry: captured,
                    key: captured.key,
                    sessionID: captured.sessionID,
                    assistantMessageID: captured.assistantMessageID,
                    agent: captured.agent,
                    model: {
                      providerID: captured.model.providerID,
                      id: captured.model.id,
                      ...(captured.model.variant !== undefined
                        ? { variant: captured.model.variant }
                        : {}),
                    },
                    failureAt: captured.failureAt,
                    deadline: captured.deadline,
                    activityMark: captured.activityMark,
                    ...(captured.goalExpectedID !== undefined
                      ? { goalExpectedID: captured.goalExpectedID }
                      : {}),
                    ...(captured.goalOtherMark !== undefined
                      ? { goalOtherMark: captured.goalOtherMark }
                      : {}),
                  }
            state.revisions.set(revision, {
              owner: observerToken,
              epoch: gate.epoch,
              activeNumber,
              activeID,
              mapping: inventory.mapping,
              issuedAt: now,
              expiresAt: now + DASHBOARD_REVISION_TTL_MS,
              ...(interruption !== undefined ? { interruption } : {}),
            })
            const profiles: LiveProfile[] = inventory.entries.map((entry) => ({
              number: entry.number,
              ...(entry.label !== undefined ? { label: entry.label } : {}),
              selectable:
                entry.activatable && entry.number !== inventory.activeNumber,
            }))
            return {
              data: dashboardDataFor(inventory.activeNumber ?? null, now),
              profiles,
              history: dashboardHistoryFor(),
              revision,
              recoverable: interruption !== undefined,
            }
          } catch {
            return undefined
          }
        },
        async switch(request: SwitchRequest): Promise<SwitchReply> {
          let resume = false
          if (isRecord(request) && request.resume === true) resume = true
          const rejected = (
            outcome: SwitchReply['outcome'],
          ): SwitchReply => ({
            outcome,
            recovery: resume ? 'ineligible' : 'not-requested',
          })
          if (!isRecord(request)) return rejected('stale')
          const target = request.target
          const revisionValue = request.revision
          if (
            typeof target !== 'number' ||
            !Number.isSafeInteger(target) ||
            target <= 0 ||
            target > MAX_PROFILE_ORDINAL ||
            typeof revisionValue !== 'string' ||
            revisionValue.length === 0 ||
            revisionValue.length > 256 ||
            typeof request.resume !== 'boolean'
          ) {
            return rejected('stale')
          }
          if (
            disabled ||
            state.closed ||
            !state.owners.has(observerToken) ||
            state.activeOwner !== observerToken
          ) {
            return rejected('unavailable')
          }
          const now = Date.now()
          pruneDashboardRevisions(state.revisions, now)
          const rawRecord = state.revisions.get(revisionValue)
          state.revisions.delete(revisionValue)
          if (
            !isRecord(rawRecord) ||
            rawRecord.owner !== observerToken ||
            rawRecord.epoch !== gate.epoch
          ) {
            return rejected('stale')
          }
          const record = rawRecord as unknown as DashboardRevision
          if (
            record.expiresAt <= now ||
            record.issuedAt > now ||
            now - record.issuedAt > DASHBOARD_REVISION_TTL_MS
          ) {
            return rejected('stale')
          }
          try {
            const fresh = await readDashboardInventory()
            if (disabled || state.closed) return rejected('unavailable')
            if (fresh === undefined) return rejected('unavailable')
            if (
              !state.owners.has(observerToken) ||
              state.activeOwner !== observerToken
            ) {
              return rejected('stale')
            }
            if (gate.epoch !== record.epoch) return rejected('stale')
            if (
              fresh.activeNumber === undefined ||
              fresh.activeID !== record.activeID ||
              fresh.activeNumber !== record.activeNumber ||
              fresh.mapping !== record.mapping
            ) {
              return rejected('stale')
            }
            const targetEntry = fresh.entries.find(
              (entry) => entry.number === target,
            )
            if (targetEntry === undefined) return rejected('stale')
            if (target === fresh.activeNumber) {
              return {
                outcome: 'already-active',
                recovery: resume ? 'ineligible' : 'not-requested',
              }
            }
            const expectedEpoch = record.epoch
            let resumeBinding: DashboardInterruptionBinding | undefined
            if (request.resume === true) {
              if (!validDashboardInterruptionBinding(record.interruption)) {
                return rejected('stale')
              }
              const entry = boundInterruption(
                record.interruption,
                Date.now(),
              )
              if (entry === undefined) return rejected('stale')
              const evidence = entry.evidence
              if (evidence === undefined || evidence.cause === undefined) {
                return rejected('unavailable')
              }
              resumeBinding = record.interruption
            }
            let manualMarker:
              | { id: string; expiresAt: number }
              | undefined
            const manualPort: ManualPort = {
              active: () => port.active(),
              connections: () => port.connections(),
              activate: (id) => {
                if (typeof id === 'string' && id.length > 0) {
                  const marker = {
                    id,
                    expiresAt: Date.now() + AUTO_SWITCH_TTL_MS,
                  }
                  gate.pendingAutoSwitch = marker
                  manualMarker = marker
                }
                return port.activate(id)
              },
              profileNumbers: (ids) => profileNumbersFor(ids),
              current: () =>
                !disabled &&
                !state.closed &&
                state.owners.has(observerToken) &&
                state.activeOwner === observerToken,
            }
            const result = await activateManual(
              {
                targetNumber: target,
                expectedActiveNumber: record.activeNumber,
                expectedEpoch,
              },
              manualPort,
              gate,
            ).finally(() => {
              if (
                manualMarker !== undefined &&
                gate.pendingAutoSwitch === manualMarker
              ) {
                delete gate.pendingAutoSwitch
              }
            })
            if (result.outcome === 'activated' && request.resume === true) {
              if (resumeBinding === undefined) {
                return {
                  outcome: result.outcome,
                  recovery: 'ineligible',
                }
              }
              const scheduled = await resumeCapturedInterruption(
                targetEntry.id,
                Date.now(),
                resumeBinding,
              )
              return {
                outcome: result.outcome,
                recovery: scheduled ? 'scheduled' : 'ineligible',
              }
            }
            return {
              outcome: result.outcome,
              recovery:
                request.resume === true ? 'ineligible' : 'not-requested',
            }
          } catch {
            return rejected('failed')
          }
        },
        async getPreferences(): Promise<Preferences | undefined> {
          if (disabled) return undefined
          return await readRotationPreferences(usage)
        },
        async updatePreferences(
          patch: PreferencePatch,
        ): Promise<Preferences | undefined> {
          if (disabled) return undefined
          return await updateRotationPreferences(usage, patch)
        },
        async next(request: NextRequest): Promise<NextReply> {
          const rejected = (
            outcome: Exclude<NextReply['outcome'], 'activated'>,
          ): NextReply => ({ outcome, recovery: 'not-requested' })
          if (!isRecord(request)) return rejected('stale')
          const revisionValue = request.revision
          if (
            typeof revisionValue !== 'string' ||
            revisionValue.length === 0 ||
            revisionValue.length > 256 ||
            typeof request.resume !== 'boolean'
          ) {
            return rejected('stale')
          }
          if (
            disabled ||
            state.closed ||
            !state.owners.has(observerToken) ||
            state.activeOwner !== observerToken
          ) {
            return rejected('unavailable')
          }
          const now = Date.now()
          pruneDashboardRevisions(state.revisions, now)
          const rawRecord = state.revisions.get(revisionValue)
          state.revisions.delete(revisionValue)
          if (
            !isRecord(rawRecord) ||
            rawRecord.owner !== observerToken ||
            rawRecord.epoch !== gate.epoch
          ) {
            return rejected('stale')
          }
          const record = rawRecord as unknown as DashboardRevision
          if (
            record.expiresAt <= now ||
            record.issuedAt > now ||
            now - record.issuedAt > DASHBOARD_REVISION_TTL_MS
          ) {
            return rejected('stale')
          }
          try {
            const fresh = await readDashboardInventory()
            if (disabled || state.closed) return rejected('unavailable')
            if (fresh === undefined) return rejected('unavailable')
            if (
              !state.owners.has(observerToken) ||
              state.activeOwner !== observerToken
            ) {
              return rejected('stale')
            }
            if (gate.epoch !== record.epoch) return rejected('stale')
            if (
              fresh.activeNumber === undefined ||
              fresh.activeID !== record.activeID ||
              fresh.activeNumber !== record.activeNumber ||
              fresh.mapping !== record.mapping
            ) {
              return rejected('stale')
            }
            if (request.resume === true) {
              const control = sharedRotationControl()
              if (
                control.preferences === undefined ||
                automaticTraversalAllowed(control)
              ) {
                return rejected('unavailable')
              }
              const binding = record.interruption
              if (!validDashboardInterruptionBinding(binding)) {
                return rejected('stale')
              }
              const entry = boundInterruption(binding, Date.now())
              if (entry === undefined) return rejected('stale')
              const evidence = entry.evidence
              if (evidence === undefined || evidence.cause === undefined) {
                return rejected('unavailable')
              }
              const original = evidence.failure
              const activeID = fresh.activeID
              if (
                activeID === undefined ||
                original.providerID !== OPENAI ||
                original.observedCredentialID !== activeID ||
                original.observedEpoch !== record.epoch ||
                gate.epoch !== record.epoch
              ) {
                return rejected('stale')
              }
              const memberSet = new Set<string>([activeID])
              let hasAlternative = false
              for (const item of fresh.entries) {
                if (item.id === activeID) continue
                if (!item.activatable) continue
                memberSet.add(item.id)
                hasAlternative = true
              }
              const currentPresent = fresh.entries.some(
                (item) => item.id === activeID,
              )
              if (!currentPresent || !hasAlternative) {
                return rejected('unavailable')
              }
              const members = Object.freeze(
                memberSet,
              ) as unknown as ReadonlySet<string>
              const existingTraversal = control.traversal
              if (existingTraversal !== undefined) {
                const stale =
                  !(existingTraversal.deadline > Date.now()) ||
                  existingTraversal.owner !== observerToken ||
                  existingTraversal.generation !== control.generation ||
                  gate.epoch !== existingTraversal.expectedEpoch
                if (!stale) return rejected('unavailable')
                delete control.traversal
              }
              const seedBase: RecoverySeedBase = {
                sessionID: entry.sessionID,
                assistantMessageID: entry.assistantMessageID,
                agent: entry.agent,
                model: {
                  providerID: entry.model.providerID,
                  id: entry.model.id,
                  ...(entry.model.variant !== undefined
                    ? { variant: entry.model.variant }
                    : {}),
                },
                ...(entry.goalExpectedID !== undefined
                  ? { goalExpectedID: entry.goalExpectedID }
                  : {}),
                ...(entry.goalOtherMark !== undefined
                  ? { goalOtherMark: entry.goalOtherMark }
                  : {}),
                activityMark: entry.activityMark,
              }
              const failure: Failure = {
                providerID: original.providerID,
                type: original.type,
                observedCredentialID: original.observedCredentialID,
                observedEpoch: original.observedEpoch,
                observedAt: original.observedAt,
                ...(original.stepCredentialID !== undefined
                  ? { stepCredentialID: original.stepCredentialID }
                  : {}),
              }
              const traversal: TraversalState = {
                owner: observerToken,
                generation: control.generation,
                binding,
                sessionID: entry.sessionID,
                deadline: entry.deadline,
                expectedEpoch: record.epoch,
                currentID: activeID,
                members,
                visited: new Set<string>([activeID]),
                phase: 'dispatching',
                request: {
                  failure,
                  cause: evidence.cause,
                  seedBase,
                  failureAt: entry.failureAt,
                },
              }
              control.traversal = traversal
              const result = await dispatchQuota(
                failure,
                evidence.cause,
                seedBase,
                entry.failureAt,
                undefined,
                traversal,
              )
              if (result === undefined) return rejected('failed')
              if (result.outcome === 'activated') {
                return {
                  outcome: 'activated',
                  recovery: pendingRecoveries.has(entry.sessionID)
                    ? 'scheduled'
                    : 'ineligible',
                }
              }
              if (result.outcome === 'failed') return rejected('failed')
              if (
                result.outcome === 'unavailable' ||
                result.outcome === 'cooldown'
              ) {
                return rejected('unavailable')
              }
              return rejected('stale')
            }
            let manualMarker:
              | { id: string; expiresAt: number }
              | undefined
            const manualPort: ManualPort = {
              active: () => port.active(),
              connections: () => port.connections(),
              activate: (id) => {
                if (typeof id === 'string' && id.length > 0) {
                  const marker = {
                    id,
                    expiresAt: Date.now() + AUTO_SWITCH_TTL_MS,
                  }
                  gate.pendingAutoSwitch = marker
                  manualMarker = marker
                }
                return port.activate(id)
              },
              profileNumbers: (ids) => profileNumbersFor(ids),
              current: () =>
                !disabled &&
                !state.closed &&
                state.owners.has(observerToken) &&
                state.activeOwner === observerToken,
            }
            const result = await activateNext(
              {
                expectedActiveNumber: record.activeNumber,
                expectedEpoch: gate.epoch,
              },
              manualPort,
              gate,
            ).finally(() => {
              if (
                manualMarker !== undefined &&
                gate.pendingAutoSwitch === manualMarker
              ) {
                delete gate.pendingAutoSwitch
              }
            })
            if (result.outcome === 'activated') {
              return { outcome: 'activated', recovery: 'not-requested' }
            }
            if (
              result.outcome === 'stale' ||
              result.outcome === 'already-active' ||
              result.outcome === 'busy'
            ) {
              return rejected('stale')
            }
            if (result.outcome === 'failed') return rejected('failed')
            if (result.outcome === 'unavailable') {
              return rejected('unavailable')
            }
            return rejected('no-candidate')
          } catch {
            return rejected('failed')
          }
        },
      }

      state.owners.set(observerToken, { host, usage })
      if (!state.owners.has(state.activeOwner)) {
        state.activeOwner = observerToken
      }
      const sharedHost: DashboardHost = {
        async view(): Promise<LiveView | undefined> {
          const owner = state.owners.get(state.activeOwner)
          if (state.closed || owner === undefined) return undefined
          return await owner.host.view()
        },
        async switch(request: SwitchRequest): Promise<SwitchReply> {
          const owner = state.owners.get(state.activeOwner)
          if (state.closed || owner === undefined) {
            return { outcome: 'unavailable', recovery: 'not-requested' }
          }
          const control = sharedRotationControl()
          if (
            control.traversal !== undefined &&
            control.traversal.owner === observerToken
          ) {
            delete control.traversal
          }
          return await owner.host.switch(request)
        },
        async getPreferences(): Promise<Preferences | undefined> {
          const owner = state.owners.get(state.activeOwner)
          if (state.closed || owner === undefined) return undefined
          const read = owner.host.getPreferences
          if (typeof read !== 'function') return undefined
          return await read.call(owner.host)
        },
        async updatePreferences(
          patch: PreferencePatch,
        ): Promise<Preferences | undefined> {
          const owner = state.owners.get(state.activeOwner)
          if (state.closed || owner === undefined) return undefined
          const update = owner.host.updatePreferences
          if (typeof update !== 'function') return undefined
          return await update.call(owner.host, patch)
        },
        async next(request: NextRequest): Promise<NextReply> {
          const owner = state.owners.get(state.activeOwner)
          if (state.closed || owner === undefined) {
            return { outcome: 'unavailable', recovery: 'not-requested' }
          }
          const next = owner.host.next
          if (typeof next !== 'function') {
            return { outcome: 'unavailable', recovery: 'not-requested' }
          }
          return await next.call(owner.host, request)
        },
        onClose(): void {
          const ownsSlot =
            Reflect.get(globalThis, DASHBOARD_STATE_KEY) === state
          state.closed = true
          state.handle = undefined
          try {
            state.revisions.clear()
          } catch {
            // Best-effort.
          }
          if (!ownsSlot) return
          try {
            state.controller.abort()
          } catch {
            // Best-effort.
          }
          try {
            Reflect.deleteProperty(globalThis, DASHBOARD_STATE_KEY)
          } catch {
            // Best-effort.
          }
          for (const owner of state.owners.values()) {
            try {
              owner.usage?.setLiveAvailable?.(false)
            } catch {
              // Best-effort.
            }
          }
        },
      }
      const releaseOwner = async (): Promise<void> => {
        if (state.closed) {
          if (state.closing !== undefined) {
            try {
              await state.closing
            } catch {
              // Best-effort.
            }
          }
          state.owners.delete(observerToken)
          return
        }
        const stopped = state.owners.get(observerToken)
        if (stopped === undefined) return
        state.owners.delete(observerToken)
        for (const [key, record] of state.revisions) {
          if (!isRecord(record) || record.owner === observerToken) {
            state.revisions.delete(key)
          }
        }
        if (state.owners.size > 0) {
          if (state.activeOwner === observerToken) {
            const nextOwner = state.owners.keys().next().value
            if (nextOwner !== undefined) state.activeOwner = nextOwner
          }
          return
        }
        state.closed = true
        state.revisions.clear()
        try {
          state.controller.abort()
        } catch {
          // Best-effort.
        }
        const handle = state.handle
        state.handle = undefined
        if (Reflect.get(globalThis, DASHBOARD_STATE_KEY) === state) {
          try {
            Reflect.deleteProperty(globalThis, DASHBOARD_STATE_KEY)
          } catch {
            // Best-effort.
          }
        }
        if (state.closing === undefined) {
          state.closing = (async () => {
            try {
              if (handle !== undefined && typeof handle.close === 'function') {
                await handle.close()
              }
            } catch {
              // Best-effort.
            }
            try {
              stopped.usage?.setLiveAvailable?.(false)
            } catch {
              // Best-effort.
            }
          })()
        }
        await state.closing
      }
      releaseDashboard = async () => {
        await releaseOwner()
      }
      if (state.handle === undefined && state.starting === undefined) {
        const starting = (async () => {
          try {
            const directory = dataDirectory()
            if (directory.length === 0) throw new Error('Unavailable')
            const handle = await startDashboard(
              sharedHost,
              directory,
              state.controller.signal,
            )
            if (
              disabled ||
              state.closed ||
              state.owners.size === 0 ||
              Reflect.get(globalThis, DASHBOARD_STATE_KEY) !== state
            ) {
              try {
                await handle.close()
              } catch {
                // Best-effort.
              }
              return
            }
            state.handle = handle
            for (const owner of state.owners.values()) {
              try {
                owner.usage?.setLiveAvailable?.(true)
              } catch {
                // Best-effort.
              }
            }
          } catch {
            state.closed = true
            try {
              state.controller.abort()
            } catch {
              // Best-effort.
            }
            const owners = [...state.owners.values()]
            state.owners.clear()
            if (Reflect.get(globalThis, DASHBOARD_STATE_KEY) === state) {
              try {
                Reflect.deleteProperty(globalThis, DASHBOARD_STATE_KEY)
              } catch {
                // Best-effort.
              }
            }
            for (const owner of owners) {
              try {
                owner.usage?.setLiveAvailable?.(false)
              } catch {
                // Best-effort.
              }
            }
          }
        })()
        state.starting = starting
        try {
          await starting
        } finally {
          if (state.starting === starting) state.starting = undefined
        }
      } else if (state.starting !== undefined) {
        try {
          await state.starting
        } catch {
          // Best-effort.
        }
      }
      if (!state.closed && state.handle !== undefined) {
        try {
          usage?.setLiveAvailable?.(true)
        } catch {
          // Best-effort.
        }
      }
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
        const stopControl = sharedRotationControl()
        if (
          stopControl.traversal !== undefined &&
          stopControl.traversal.owner === observerToken
        ) {
          delete stopControl.traversal
        }
        releaseInterruptionsForOwner()
        if (releaseDashboard !== undefined) {
          try {
            const pendingRelease = releaseDashboard()
            if (isThenable(pendingRelease)) {
              void Promise.resolve(pendingRelease).catch(() => {})
            }
          } catch {
            // Best-effort.
          }
        }
        invalidate(gate)
        const pendingHistorical: HistoricalBarrier | undefined =
          gate.historicalCheck
        if (
          pendingHistorical !== undefined &&
          pendingHistorical[HISTORICAL_CONTROL]?.owner === observerToken
        ) {
          if (gate.historicalCheck === pendingHistorical) {
            delete gate.historicalCheck
          }
          settleHistoricalBarrier(pendingHistorical, false)
        }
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
          'session.execution.failed' as any,
          'session.tool.failed' as any,
          'session.compaction.failed' as any,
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
    } else if (dashboardEnabled()) {
      try {
        await startDashboardOwner()
      } catch {
        // Dashboard start is best-effort.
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
      if (releaseDashboard !== undefined) {
        try {
          await releaseDashboard()
        } catch {
          // Cleanup is best-effort.
        }
      }
    }
  },
})
