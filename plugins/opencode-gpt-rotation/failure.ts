/**
 * Pure failure classification for OpenAI OAuth rotation.
 *
 * No I/O, clocks, network, SDK access or account actions: the module only maps
 * a V2 error value to an allowlisted decision. Network, geo, timeout, rate,
 * server and unknown failures always stop. Only exact quota types, exact
 * account-invalid auth codes, or a confirmed `needs-auth` result may qualify.
 * Never classify from message text or HTTP status alone, and never return raw
 * error content.
 */

export type FailureSource =
  | 'step'
  | 'execution'
  | 'tool'
  | 'compaction'
  | 'retry'

export type RotationCause =
  | 'quota'
  | 'workspace-quota'
  | 'account-needs-auth'
  | 'account-invalid-user'
  | 'account-invalid-context'

export type FailureCause =
  | RotationCause
  | 'region-restricted'
  | 'forbidden'
  | 'transport'
  | 'timeout'
  | 'rate-limit'
  | 'provider-error'
  | 'auth-unconfirmed'
  | 'invalid-error'
  | 'unknown'

export type Classification = Readonly<
  | { decision: 'stop'; cause: FailureCause }
  | { decision: 'confirm-account'; cause: 'auth-unconfirmed' }
  | { decision: 'eligible'; cause: RotationCause }
>

export type AccountConfirmation =
  | 'needs-auth'
  | 'other'
  | 'unavailable'
  | 'ambiguous'

/** Maximum allowed UTF-8 byte length of an error message or response body. */
const MAX_TEXT_BYTES = 16 * 1024

const ERROR_KEYS: ReadonlySet<string> = new Set([
  'providerID',
  'type',
  'message',
  'status',
  'response',
  'retryAfterMs',
])
const RESPONSE_KEYS: ReadonlySet<string> = new Set(['body', 'status'])

const ROTATION_CAUSE_VALUES: readonly RotationCause[] = [
  'quota',
  'workspace-quota',
  'account-needs-auth',
  'account-invalid-user',
  'account-invalid-context',
]
const ROTATION_CAUSES: ReadonlySet<string> = new Set<string>(
  ROTATION_CAUSE_VALUES,
)

const STOP_CAUSE_VALUES: readonly FailureCause[] = [
  ...ROTATION_CAUSE_VALUES,
  'region-restricted',
  'forbidden',
  'transport',
  'timeout',
  'rate-limit',
  'provider-error',
  'auth-unconfirmed',
  'invalid-error',
  'unknown',
]
const STOP_CAUSES: ReadonlySet<string> = new Set<string>(STOP_CAUSE_VALUES)

const TRANSPORT_TYPES: ReadonlySet<string> = new Set([
  'provider.transport',
  'provider.network',
  'transport',
  'network',
  'network_error',
  'network-error',
])

const TIMEOUT_TYPES: ReadonlySet<string> = new Set([
  'provider.timeout',
  'timeout',
  'timeout_error',
  'timeout-error',
])

const RATE_LIMIT_TYPES: ReadonlySet<string> = new Set([
  'provider.rate-limit',
  'rate-limit',
  'rate_limit',
  'rate_limit_exceeded',
  'rate-limit-exceeded',
])

const PROVIDER_ERROR_TYPES: ReadonlySet<string> = new Set([
  'provider.internal',
  'provider.error',
])

const GEO_TYPES: ReadonlySet<string> = new Set([
  'provider.region-restricted',
  'provider.geo-restricted',
  'provider.geo-blocked',
  'provider.country-restricted',
  'provider.country-blocked',
  'region-restricted',
  'geo-restricted',
  'geo-blocked',
  'country-restricted',
])

const GEO_CODES: ReadonlySet<string> = new Set([
  'unsupported_country_region_territory',
  'unsupported_country',
  'unsupported_region',
  'unsupported_territory',
  'country_not_supported',
  'region_not_supported',
  'territory_not_supported',
  'country_region_territory_unsupported',
  'country_region_not_supported',
  'region_restricted',
  'geo_restricted',
  'geo_blocked',
])

const QUOTA_BODY_CODES: ReadonlySet<string> = new Set([
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_workspace_limit_exceeded',
  'subscription_sharing_workspace_usage_limit_exceeded',
  'subscription_sharing_workspace_usage_limit_reached',
  'workspace_usage_limit_exceeded',
  'workspace_limit_exceeded',
  'chatgpt_usage_limit_exceeded',
  'chatgpt_workspace_limit_exceeded',
])

const GEO_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:unsupported|restricted|blocked)\s+(?:country|region|territory|geo)\b/i,
  /\b(?:country|region|territory|location|ip)\b[^.\n]{0,60}\b(?:not supported|unsupported|restricted|blocked|denied|not available|not allowed)\b/i,
  /\bnot available in\s+(?:your\s+)?(?:country|region|territory|location)\b/i,
  /\bgeo(?:graphic|graphical)?[- ]?(?:block(?:ed|ing)?|restrict(?:ed|ion|ions)?)\b/i,
  /\bblocked\s+(?:for|from|in|by|due to|based on)\s+(?:your\s+)?(?:ip(?:\s+(?:address|location))?|location|country|region|territory|geo(?:graphy|graphical)?)\b/i,
  /\b(?:ip(?:\s+(?:address|location))?|location)\b[^.\n]{0,40}\b(?:blocked|restricted|denied|not supported|unsupported|not available|not allowed)\b/i,
]

type NormalizedError = Readonly<{
  type: string
  message?: string
  status?: number
  responseBody?: string
}>

type BodyInspection = Readonly<{
  malformedCodes: boolean
  code?: string
  geo: boolean
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index)
    if (unit < 0x80) {
      bytes += 1
    } else if (unit < 0x800) {
      bytes += 2
    } else if (
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      index + 1 < value.length
    ) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function withinTextCap(value: string): boolean {
  return utf8ByteLength(value) <= MAX_TEXT_BYTES
}

function isGeoCode(code: string): boolean {
  if (GEO_CODES.has(code)) return true
  const lowered = code.toLowerCase()
  const hasPlace = /country|region|territory|geo/.test(lowered)
  const hasDenial =
    /unsupported|not_supported|not-supported|restricted|blocked|not_available|not-available/.test(
      lowered,
    )
  return hasPlace && hasDenial
}

function isGeoText(value: string): boolean {
  return GEO_TEXT_PATTERNS.some((pattern) => pattern.test(value))
}

function isQuotaBodyCode(code: string): boolean {
  if (QUOTA_BODY_CODES.has(code)) return true
  return /^(?:subscription_sharing_|chatgpt_)?(?:workspace_)?(?:usage_)?limit_(?:exceeded|reached)$/.test(
    code,
  )
}

function isHttpStatus(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  )
}

function normalizeError(error: unknown): NormalizedError | undefined {
  if (!isPlainRecord(error)) return undefined
  for (const key of Object.keys(error)) {
    if (!ERROR_KEYS.has(key)) return undefined
  }
  if (!hasOwn(error, 'type')) return undefined
  const type = error.type
  if (typeof type !== 'string' || type.length === 0) return undefined

  if (hasOwn(error, 'providerID') && error.providerID !== undefined) {
    if (error.providerID !== 'openai') return undefined
  }

  let message: string | undefined
  if (hasOwn(error, 'message') && error.message !== undefined) {
    if (typeof error.message !== 'string') return undefined
    if (!withinTextCap(error.message)) return undefined
    message = error.message
  }

  let status: number | undefined
  if (hasOwn(error, 'status') && error.status !== undefined) {
    if (!isHttpStatus(error.status)) return undefined
    status = error.status
  }

  if (hasOwn(error, 'retryAfterMs') && error.retryAfterMs !== undefined) {
    if (
      typeof error.retryAfterMs !== 'number' ||
      !Number.isFinite(error.retryAfterMs) ||
      error.retryAfterMs < 0
    ) {
      return undefined
    }
  }

  let responseBody: string | undefined
  let responseStatus: number | undefined
  if (hasOwn(error, 'response') && error.response !== undefined) {
    const response = error.response
    if (!isPlainRecord(response)) return undefined
    for (const key of Object.keys(response)) {
      if (!RESPONSE_KEYS.has(key)) return undefined
    }
    const hasResponseBody =
      hasOwn(response, 'body') && response.body !== undefined
    const hasResponseStatus =
      hasOwn(response, 'status') && response.status !== undefined
    if (!hasResponseBody && !hasResponseStatus) return undefined
    if (hasOwn(response, 'body')) {
      if (typeof response.body !== 'string') return undefined
      if (!withinTextCap(response.body)) return undefined
      responseBody = response.body
    }
    if (hasOwn(response, 'status') && response.status !== undefined) {
      if (!isHttpStatus(response.status)) return undefined
      responseStatus = response.status
    }
  }

  if (
    status !== undefined &&
    responseStatus !== undefined &&
    status !== responseStatus
  ) {
    return undefined
  }
  const effectiveStatus = status ?? responseStatus

  return {
    type,
    ...(message !== undefined ? { message } : {}),
    ...(effectiveStatus !== undefined ? { status: effectiveStatus } : {}),
    ...(responseBody !== undefined ? { responseBody } : {}),
  }
}

function inspectBody(body: string | undefined): BodyInspection {
  if (body === undefined) return { malformedCodes: false, geo: false }
  const rawGeo = isGeoText(body)

  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return { malformedCodes: false, geo: rawGeo }
  }
  if (Array.isArray(parsed)) {
    return { malformedCodes: true, geo: false }
  }
  if (!isPlainRecord(parsed)) {
    return { malformedCodes: false, geo: rawGeo }
  }

  let malformedCodes = false
  const codes: string[] = []
  const collectCode = (container: Record<string, unknown>): void => {
    if (hasOwn(container, 'code')) {
      const value = container.code
      if (typeof value === 'string') {
        codes.push(value)
      } else {
        malformedCodes = true
      }
    }
    if (hasOwn(container, 'codes') && Array.isArray(container.codes)) {
      malformedCodes = true
    }
  }

  collectCode(parsed)
  if (hasOwn(parsed, 'error')) {
    const nested = parsed.error
    if (Array.isArray(nested)) {
      malformedCodes = true
    } else if (isPlainRecord(nested)) {
      collectCode(nested)
    }
  }

  let code: string | undefined
  if (codes.length > 0) {
    const first = codes[0]
    if (
      first === undefined ||
      codes.some((candidate) => candidate !== first)
    ) {
      malformedCodes = true
    } else {
      code = first
    }
  }
  if (malformedCodes) {
    return { malformedCodes: true, geo: false }
  }

  let geo = rawGeo || (code !== undefined && isGeoCode(code))
  if (!geo) {
    if (typeof parsed.message === 'string' && isGeoText(parsed.message)) {
      geo = true
    }
    if (hasOwn(parsed, 'error')) {
      const nested = parsed.error
      if (
        isPlainRecord(nested) &&
        typeof nested.message === 'string' &&
        isGeoText(nested.message)
      ) {
        geo = true
      }
    }
  }

  return {
    malformedCodes: false,
    ...(code !== undefined ? { code } : {}),
    geo,
  }
}

function stop(cause: FailureCause): Classification {
  const classification: Classification = { decision: 'stop', cause }
  return Object.freeze(classification)
}

function confirmAccount(): Classification {
  const classification: Classification = {
    decision: 'confirm-account',
    cause: 'auth-unconfirmed',
  }
  return Object.freeze(classification)
}

function eligible(cause: RotationCause): Classification {
  const classification: Classification = { decision: 'eligible', cause }
  return Object.freeze(classification)
}

/** True only for the five exact causes that permit rotation. */
export function isRotationCause(value: unknown): value is RotationCause {
  return typeof value === 'string' && ROTATION_CAUSES.has(value)
}

function isFailureCause(value: unknown): value is FailureCause {
  return typeof value === 'string' && STOP_CAUSES.has(value)
}

function isClassification(value: unknown): value is Classification {
  if (!isPlainRecord(value)) return false
  const keys = Object.keys(value)
  if (
    keys.length !== 2 ||
    !hasOwn(value, 'decision') ||
    !hasOwn(value, 'cause')
  ) {
    return false
  }
  const decision = value.decision
  const cause = value.cause
  if (decision === 'stop') return isFailureCause(cause)
  if (decision === 'eligible') return isRotationCause(cause)
  if (decision === 'confirm-account') return cause === 'auth-unconfirmed'
  return false
}

/**
 * Classify one untrusted V2 error value without side effects or raw output.
 *
 * Precedence: strict shape and size caps; malformed/conflicting code arrays;
 * 403 denial; geo/country; transport/timeout; generic 5xx (always stopping,
 * even for explicit quota); quota code contradiction; rate-limit types, body
 * rate-limit codes and 429 denial (except exact quota types on 429, which the
 * contract keeps eligible); exact quota types; provider.auth exact codes or
 * unresolved confirmation; provider errors; unknown. Conflicting codes and
 * non-account denials stop before auth confirmation, so `needs-auth` can never
 * promote them.
 */
export function classifyFailure(error: unknown): Classification {
  try {
    const normalized = normalizeError(error)
    if (normalized === undefined) return stop('invalid-error')

    const body = inspectBody(normalized.responseBody)
    if (body.malformedCodes) return stop('invalid-error')

    // Explicit denial wins over auth codes, quota types and other markers.
    if (normalized.status === 403) return stop('forbidden')

    if (
      normalized.status === 451 ||
      GEO_TYPES.has(normalized.type) ||
      body.geo ||
      (normalized.message !== undefined && isGeoText(normalized.message))
    ) {
      return stop('region-restricted')
    }

    if (TRANSPORT_TYPES.has(normalized.type)) return stop('transport')
    if (
      TIMEOUT_TYPES.has(normalized.type) ||
      normalized.status === 408
    ) {
      return stop('timeout')
    }

    // Any 5xx stops as a provider error, including explicit quota types.
    if (normalized.status !== undefined && normalized.status >= 500) {
      return stop('provider-error')
    }

    // A quota type with any contradictory provider code fails closed. Bodies
    // without a code or with a quota-compatible V2 code remain legitimate.
    const isQuotaType =
      normalized.type === 'provider.chatgpt-limit' ||
      normalized.type === 'provider.chatgpt-workspace-limit'
    if (
      isQuotaType &&
      body.code !== undefined &&
      !isQuotaBodyCode(body.code)
    ) {
      return stop('invalid-error')
    }

    // Rate-limit markers in the outer type or parsed body code deny before
    // auth confirmation, so `needs-auth` can never promote them.
    const isRateLimit =
      normalized.status === 429 ||
      RATE_LIMIT_TYPES.has(normalized.type) ||
      (body.code !== undefined && RATE_LIMIT_TYPES.has(body.code))

    // The contract keeps exact quota types eligible on a 429; every other
    // rate-limit marker stops before exact quota qualification.
    if (isQuotaType && normalized.status === 429) {
      return normalized.type === 'provider.chatgpt-limit'
        ? eligible('quota')
        : eligible('workspace-quota')
    }
    if (isRateLimit) return stop('rate-limit')

    if (normalized.type === 'provider.chatgpt-limit') return eligible('quota')
    if (normalized.type === 'provider.chatgpt-workspace-limit') {
      return eligible('workspace-quota')
    }

    if (normalized.type === 'provider.auth') {
      if (body.code === 'subscription_sharing_invalid_user') {
        return eligible('account-invalid-user')
      }
      if (body.code === 'chatpass_v2_invalid_authorization_context') {
        return eligible('account-invalid-context')
      }
      return confirmAccount()
    }

    if (PROVIDER_ERROR_TYPES.has(normalized.type)) {
      return stop('provider-error')
    }

    return stop('unknown')
  } catch {
    return stop('invalid-error')
  }
}

/**
 * Resolve an unresolved auth classification using an explicit account check.
 * Only `needs-auth` promotes; every other result fails closed.
 */
export function confirmAccountFailure(
  classification: Classification,
  confirmation: AccountConfirmation,
): Classification {
  try {
    if (!isClassification(classification)) return stop('invalid-error')
    if (classification.decision !== 'confirm-account') return classification
    if (confirmation === 'needs-auth') return eligible('account-needs-auth')
    return stop('auth-unconfirmed')
  } catch {
    return stop('invalid-error')
  }
}
