/**
 * Failure and exhaustion history for the local dashboard.
 *
 * The sidecar document is reduced to numbers and closed enum values: it never
 * carries profile names, raw credential ids, messages or provider payloads.
 * Parsing is strict — exact keys, known enum members, bounded numbers — so a
 * corrupt file is rejected instead of repaired.
 */
import type { FailureCause, FailureSource } from './failure.ts'

export type ErrorDisposition =
  | 'observed'
  | 'stopped'
  | 'suppressed'
  | 'switched'
  | 'activation-failed'

export type ErrorEntry = {
  kind: 'error'
  at: number
  profile: number | null
  cause: FailureCause
  sources: readonly FailureSource[]
  disposition: ErrorDisposition
}

export type ExhaustionEntry = {
  kind: 'exhausted'
  at: number
  profiles: number
  reason: 'quota' | 'account' | 'mixed'
}

export type HistoryEntry = ErrorEntry | ExhaustionEntry

export type DashboardHistory = {
  version: 1
  entries: readonly HistoryEntry[]
}

export const HISTORY_VERSION = 1
export const MAX_HISTORY_ENTRIES = 100

const MAX_PROFILE_ORDINAL = 1_000_000
const MAX_TIMESTAMP = 8_640_000_000_000_000
const MAX_SOURCES = 5

const HISTORY_KEYS = ['version', 'entries'] as const
const ERROR_KEYS = [
  'kind',
  'at',
  'profile',
  'cause',
  'sources',
  'disposition',
] as const
const EXHAUSTION_KEYS = ['kind', 'at', 'profiles', 'reason'] as const

// Keys are a Record so a new union member fails to compile here instead of
// silently dropping out of validation.
const CAUSE_NAMES: Readonly<Record<FailureCause, true>> = {
  quota: true,
  'workspace-quota': true,
  'account-needs-auth': true,
  'account-invalid-user': true,
  'account-invalid-context': true,
  'region-restricted': true,
  forbidden: true,
  transport: true,
  timeout: true,
  'rate-limit': true,
  'provider-error': true,
  'auth-unconfirmed': true,
  'invalid-error': true,
  unknown: true,
}

const SOURCE_NAMES: Readonly<Record<FailureSource, true>> = {
  step: true,
  execution: true,
  tool: true,
  compaction: true,
  retry: true,
}

const DISPOSITION_NAMES: Readonly<Record<ErrorDisposition, true>> = {
  observed: true,
  stopped: true,
  suppressed: true,
  switched: true,
  'activation-failed': true,
}

const EXHAUSTION_REASON_NAMES: Readonly<
  Record<ExhaustionEntry['reason'], true>
> = {
  quota: true,
  account: true,
  mixed: true,
}

const CAUSES: ReadonlySet<string> = new Set(Object.keys(CAUSE_NAMES))
const SOURCES: ReadonlySet<string> = new Set(Object.keys(SOURCE_NAMES))
const DISPOSITIONS: ReadonlySet<string> = new Set(
  Object.keys(DISPOSITION_NAMES),
)
const EXHAUSTION_REASONS: ReadonlySet<string> = new Set(
  Object.keys(EXHAUSTION_REASON_NAMES),
)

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

function isTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_TIMESTAMP
  )
}

function isProfileOrdinal(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_PROFILE_ORDINAL
  )
}

function parseSources(value: unknown): readonly FailureSource[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  if (value.length > MAX_SOURCES) return undefined
  const seen = new Set<string>()
  const sources: FailureSource[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !SOURCES.has(item)) return undefined
    if (seen.has(item)) return undefined
    seen.add(item)
    sources.push(item as FailureSource)
  }
  return sources
}

function parseErrorEntry(
  value: Record<string, unknown>,
): ErrorEntry | undefined {
  if (!hasExactKeys(value, ERROR_KEYS)) return undefined
  const at = value.at
  if (!isTimestamp(at)) return undefined
  const profile = value.profile
  if (profile !== null && !isProfileOrdinal(profile)) return undefined
  const cause = value.cause
  if (typeof cause !== 'string' || !CAUSES.has(cause)) return undefined
  const sources = parseSources(value.sources)
  if (sources === undefined) return undefined
  const disposition = value.disposition
  if (typeof disposition !== 'string' || !DISPOSITIONS.has(disposition)) {
    return undefined
  }
  return {
    kind: 'error',
    at,
    profile,
    cause: cause as FailureCause,
    sources,
    disposition: disposition as ErrorDisposition,
  }
}

function parseExhaustionEntry(
  value: Record<string, unknown>,
): ExhaustionEntry | undefined {
  if (!hasExactKeys(value, EXHAUSTION_KEYS)) return undefined
  const at = value.at
  if (!isTimestamp(at)) return undefined
  const profiles = value.profiles
  if (!isProfileOrdinal(profiles)) return undefined
  const reason = value.reason
  if (typeof reason !== 'string' || !EXHAUSTION_REASONS.has(reason)) {
    return undefined
  }
  return {
    kind: 'exhausted',
    at,
    profiles,
    reason: reason as ExhaustionEntry['reason'],
  }
}

function parseEntry(value: unknown): HistoryEntry | undefined {
  if (!isRecord(value)) return undefined
  const kind = value.kind
  if (kind === 'error') return parseErrorEntry(value)
  if (kind === 'exhausted') return parseExhaustionEntry(value)
  return undefined
}

export function parseDashboardHistory(
  value: unknown,
): DashboardHistory | undefined {
  if (!isRecord(value) || !hasExactKeys(value, HISTORY_KEYS)) return undefined
  if (value.version !== HISTORY_VERSION) return undefined
  const rawEntries = value.entries
  if (!Array.isArray(rawEntries)) return undefined
  if (rawEntries.length > MAX_HISTORY_ENTRIES) return undefined
  const entries: HistoryEntry[] = []
  for (const rawEntry of rawEntries) {
    const entry = parseEntry(rawEntry)
    if (entry === undefined) return undefined
    entries.push(entry)
  }
  return { version: HISTORY_VERSION, entries }
}

export function appendDashboardHistory(
  history: DashboardHistory,
  entry: HistoryEntry,
): DashboardHistory {
  const current: readonly HistoryEntry[] = Array.isArray(history.entries)
    ? history.entries
    : []
  // The appended entry keeps its identity so callers can track it by handle;
  // entries are never rewritten here, only added and capped.
  const next =
    current.length >= MAX_HISTORY_ENTRIES
      ? [
          ...current.slice(current.length - MAX_HISTORY_ENTRIES + 1),
          entry,
        ]
      : [...current, entry]
  return { version: HISTORY_VERSION, entries: next }
}