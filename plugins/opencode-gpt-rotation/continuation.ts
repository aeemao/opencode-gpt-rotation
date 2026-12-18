/**
 * Pure conservative continuation policy for interrupted OpenAI OAuth turns.
 *
 * No I/O, clock access, network or secrets: every result is deterministic over
 * the supplied candidate, snapshot and timestamp. Recovery is admitted only
 * when the snapshot still matches the candidate's session, idle root, agent
 * and model selection, and its final turn ends with the candidate's terminal
 * error assistant message after an optional chain of assistant steps starting
 * at the candidate's user message, whether or not it is marked as a recovery
 * origin. Partial answers already produced are allowed; anything malformed or
 * unexpected fails closed. The history is inspected only from the end and
 * never searched past the first non-assistant message before the terminal
 * assistant.
 */
import { createHash } from 'node:crypto'
import { patchesEnabled } from './flags.ts'
import { DEFAULT_LANGUAGE, languageOrDefault } from './preferences.ts'
import type { Language, Localized } from './preferences.ts'

/** Recovery prompt in the default language. */
export const RECOVERY_TEXT =
  'Continue the unfinished response within the scope of the original request. Do not repeat actions already completed.'

/** Recovery prompt in Russian, unchanged from the original single-language text. */
export const RECOVERY_TEXT_RU =
  'Продолжи незавершённый ответ в рамках исходного запроса. Не повторяй уже выполненные действия.'

/** Every recovery prompt, keyed by language. */
export const RECOVERY_TEXTS: Localized<string> = Object.freeze({
  en: RECOVERY_TEXT,
  ru: RECOVERY_TEXT_RU,
})

/**
 * Exact membership check for a recovery prompt: the value must equal the
 * English or the Russian text byte for byte. No trimming, no prefix, suffix or
 * substring match, and no other value qualifies.
 */
export function isRecoveryText(value: unknown): boolean {
  return value === RECOVERY_TEXT || value === RECOVERY_TEXT_RU
}

/** Opt-in override of the recovery deadline: positive integer milliseconds. */
const RECOVERY_TIMEOUT_ENV = 'OPENAI_OAUTH_RECOVERY_TIMEOUT_MS'

/** Desktop deadline, used unless the opt-in override asks for more. */
const DEFAULT_RECOVERY_TIMEOUT_MS = 5_000

/** Upper bound of the opt-in override; anything above it is clamped. */
const MAX_RECOVERY_TIMEOUT_MS = 30_000

function readRecoveryTimeoutMS(): number {
  if (!patchesEnabled()) return DEFAULT_RECOVERY_TIMEOUT_MS
  try {
    const runtime = Reflect.get(globalThis, 'process') as
      | { env?: Record<string, string | undefined> }
      | undefined
    const raw = runtime?.env?.[RECOVERY_TIMEOUT_ENV]
    if (typeof raw !== 'string') return DEFAULT_RECOVERY_TIMEOUT_MS
    const trimmed = raw.trim()
    if (trimmed.length === 0) return DEFAULT_RECOVERY_TIMEOUT_MS
    const value = Number(trimmed)
    if (!Number.isInteger(value) || value <= 0) {
      return DEFAULT_RECOVERY_TIMEOUT_MS
    }
    return Math.min(value, MAX_RECOVERY_TIMEOUT_MS)
  } catch {
    return DEFAULT_RECOVERY_TIMEOUT_MS
  }
}

/**
 * How long a continuation candidate stays valid after the observed failure:
 * the Desktop 5000 ms by default, or a bounded opt-in deadline of at most
 * 30000 ms through `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` once the master switch
 * `OPENAI_OAUTH_PATCHES` is set explicitly.
 */
export const RECOVERY_TIMEOUT_MS = readRecoveryTimeoutMS()

export const GOAL_SETTLE_MS = 500

export type ModelIdentity = {
  providerID: string
  id: string
  variant?: string
}

export type RecoveryCandidate = {
  sessionID: string
  userMessageID: string
  assistantMessageID: string
  agent: string
  model: ModelIdentity
  targetConnectionID: string
  deadline: number
}

export type RecoveryMessage =
  | { type: 'user'; id: string; recoveryOrigin: boolean }
  | {
      type: 'assistant'
      id: string
      agent: string
      model: ModelIdentity
      contentLength: number
      finish: string
    }
  | { type: 'idle' }
  | { type: 'other' }

export type RecoverySnapshot = {
  sessionID: string
  eligibleRoot: boolean
  idle: boolean
  agent: string
  model: ModelIdentity
  messages: readonly RecoveryMessage[]
}

export type RecoveryAdmission = {
  sessionID: string
  id: string
  text: string
  metadata: { openaiOAuthRecovery: 1 }
  delivery: 'queue'
}

export type RecoveryDecision =
  | 'eligible'
  | 'expired'
  | 'session-mismatch'
  | 'not-idle'
  | 'selection-changed'
  | 'turn-changed'
  // Retained for compatibility; no longer returned.
  | 'recovery-origin'
  | 'nonempty-turn'
  | 'not-terminal-error'

const MODEL_REQUIRED_KEYS = ['providerID', 'id'] as const
const MODEL_OPTIONAL_KEYS = ['variant'] as const

const CANDIDATE_KEYS = [
  'sessionID',
  'userMessageID',
  'assistantMessageID',
  'agent',
  'model',
  'targetConnectionID',
  'deadline',
] as const

const SNAPSHOT_KEYS = [
  'sessionID',
  'eligibleRoot',
  'idle',
  'agent',
  'model',
  'messages',
] as const

const USER_MESSAGE_KEYS = ['type', 'id', 'recoveryOrigin'] as const
const ASSISTANT_MESSAGE_KEYS = [
  'type',
  'id',
  'agent',
  'model',
  'contentLength',
  'finish',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactShape(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) return false
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false
  }
  return true
}

function isNonEmptyString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim().length > 0 &&
    !value.includes('\0')
  )
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeNumber(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0
  )
}

function isModelIdentity(value: unknown): value is ModelIdentity {
  if (!isRecord(value)) return false
  if (!hasExactShape(value, MODEL_REQUIRED_KEYS, MODEL_OPTIONAL_KEYS)) {
    return false
  }
  if (!isNonEmptyString(value.providerID)) return false
  if (!isNonEmptyString(value.id)) return false
  if (value.variant !== undefined && typeof value.variant !== 'string') {
    return false
  }
  return true
}

function isRecoveryCandidate(value: unknown): value is RecoveryCandidate {
  if (!isRecord(value)) return false
  if (!hasExactShape(value, CANDIDATE_KEYS)) return false
  return (
    isNonEmptyString(value.sessionID) &&
    isNonEmptyString(value.userMessageID) &&
    isNonEmptyString(value.assistantMessageID) &&
    isNonEmptyString(value.agent) &&
    isModelIdentity(value.model) &&
    isNonEmptyString(value.targetConnectionID) &&
    isFiniteNumber(value.deadline)
  )
}

function isRecoveryMessage(value: unknown): value is RecoveryMessage {
  if (!isRecord(value)) return false

  switch (value.type) {
    case 'user':
      return (
        hasExactShape(value, USER_MESSAGE_KEYS) &&
        isNonEmptyString(value.id) &&
        typeof value.recoveryOrigin === 'boolean'
      )
    case 'assistant':
      return (
        hasExactShape(value, ASSISTANT_MESSAGE_KEYS) &&
        isNonEmptyString(value.id) &&
        isNonEmptyString(value.agent) &&
        isModelIdentity(value.model) &&
        isNonNegativeNumber(value.contentLength) &&
        typeof value.finish === 'string'
      )
    case 'idle':
    case 'other':
      return hasExactShape(value, ['type'])
    default:
      return false
  }
}

function isRecoverySnapshot(value: unknown): value is RecoverySnapshot {
  if (!isRecord(value)) return false
  if (!hasExactShape(value, SNAPSHOT_KEYS)) return false
  if (!isNonEmptyString(value.sessionID)) return false
  if (typeof value.eligibleRoot !== 'boolean') return false
  if (typeof value.idle !== 'boolean') return false
  if (!isNonEmptyString(value.agent)) return false
  if (!isModelIdentity(value.model)) return false
  if (!Array.isArray(value.messages)) return false
  for (const message of value.messages) {
    if (!isRecoveryMessage(message)) return false
  }
  return true
}

/**
 * Strict model identity equality: provider, model id and variant must all
 * match, with an absent variant equivalent to `undefined`.
 */
export function sameModel(a: ModelIdentity, b: ModelIdentity): boolean {
  if (!isModelIdentity(a) || !isModelIdentity(b)) return false
  return (
    a.providerID === b.providerID &&
    a.id === b.id &&
    a.variant === b.variant
  )
}

function recoveryTuple(candidate: RecoveryCandidate): readonly string[] {
  return [
    'openai-oauth-recovery-v1',
    candidate.sessionID,
    candidate.userMessageID,
    candidate.assistantMessageID,
  ]
}

function sha256Hex(candidate: RecoveryCandidate): string {
  return createHash('sha256')
    .update(JSON.stringify(recoveryTuple(candidate)))
    .digest('hex')
}

/**
 * Stable SHA-256 hex identity of one recovery candidate. Only the versioned
 * tuple is hashed; no message content or metadata is included.
 */
export function recoveryKey(candidate: RecoveryCandidate): string {
  if (!isRecoveryCandidate(candidate)) {
    throw new TypeError('Invalid recovery candidate')
  }
  return sha256Hex(candidate)
}

/**
 * Stable SHA-256 hex identity of one paused goal recovery attempt.
 */
export function goalRecoveryKey(
  sessionID: string,
  goalID: string,
  pausedUpdatedAt: number,
): string {
  if (
    typeof sessionID !== 'string' ||
    sessionID.length === 0 ||
    sessionID.includes('\0')
  ) {
    throw new TypeError('Invalid goal recovery session id')
  }
  if (
    typeof goalID !== 'string' ||
    goalID.length === 0 ||
    goalID.includes('\0')
  ) {
    throw new TypeError('Invalid goal recovery goal id')
  }
  if (
    typeof pausedUpdatedAt !== 'number' ||
    !Number.isFinite(pausedUpdatedAt)
  ) {
    throw new TypeError('Invalid goal recovery timestamp')
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        'openai-oauth-goal-recovery-v1',
        sessionID,
        goalID,
        String(pausedUpdatedAt),
      ]),
    )
    .digest('hex')
}

/**
 * Decide whether the candidate may be admitted into the snapshot's session.
 *
 * The message check copies the history, removes at most one trailing idle
 * marker, requires the last message to be the candidate's failed assistant,
 * and scans backwards past assistant steps only. The first non-assistant
 * message before that assistant must be the candidate's user message,
 * whether or not it is marked as a recovery origin; any other message or a
 * missing user fails closed. Partial text, reasoning or tool steps with any
 * nonnegative content length are allowed.
 */
export function decideRecovery(
  candidate: RecoveryCandidate,
  snapshot: RecoverySnapshot,
  now: number,
): RecoveryDecision {
  if (!isRecoveryCandidate(candidate)) {
    throw new TypeError('Invalid recovery candidate')
  }
  if (!isRecoverySnapshot(snapshot)) {
    throw new TypeError('Invalid recovery snapshot')
  }
  if (!isFiniteNumber(now)) {
    throw new TypeError('Invalid recovery clock')
  }

  if (now >= candidate.deadline) return 'expired'
  if (candidate.sessionID !== snapshot.sessionID) return 'session-mismatch'
  if (!snapshot.eligibleRoot || !snapshot.idle) return 'not-idle'
  if (
    snapshot.agent !== candidate.agent ||
    !sameModel(snapshot.model, candidate.model)
  ) {
    return 'selection-changed'
  }

  const messages = [...snapshot.messages]
  const trailing = messages[messages.length - 1]
  if (trailing !== undefined && trailing.type === 'idle') messages.pop()

  const assistant = messages[messages.length - 1]
  if (
    assistant === undefined ||
    assistant.type !== 'assistant' ||
    assistant.id !== candidate.assistantMessageID
  ) {
    return 'turn-changed'
  }

  let foundUser = false
  let index = messages.length - 2
  while (index >= 0) {
    const message = messages[index]
    if (message === undefined) break
    if (message.type === 'assistant') {
      index -= 1
      continue
    }
    if (message.type !== 'user' || message.id !== candidate.userMessageID) {
      return 'turn-changed'
    }
    foundUser = true
    break
  }
  if (!foundUser) return 'turn-changed'

  if (
    assistant.agent !== candidate.agent ||
    !sameModel(assistant.model, candidate.model)
  ) {
    return 'selection-changed'
  }
  if (assistant.finish !== 'error') return 'not-terminal-error'

  return 'eligible'
}

/**
 * Build the fixed queue admission for a recovery candidate. The message id is
 * derived from the same canonical tuple as the recovery key; no message
 * content, raw message ids or extra metadata are copied into the admission.
 * Only the prompt text follows the requested language: an unrecognised
 * language falls back to English, while id, metadata and delivery stay
 * identical for the same candidate.
 */
export function buildRecoveryAdmission(
  candidate: RecoveryCandidate,
  language: Language = DEFAULT_LANGUAGE,
): RecoveryAdmission {
  if (!isRecoveryCandidate(candidate)) {
    throw new TypeError('Invalid recovery candidate')
  }
  return {
    sessionID: candidate.sessionID,
    id: `msg_${sha256Hex(candidate)}`,
    text: RECOVERY_TEXTS[languageOrDefault(language)],
    metadata: { openaiOAuthRecovery: 1 },
    delivery: 'queue',
  }
}
