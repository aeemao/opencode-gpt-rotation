/**
 * TEMPORARY diagnostics for stale grants: the only detail tokens that may be
 * written to `rotation.log`; remove after the root cause is known.
 *
 * The static codes are the `stale()` verdicts of `policy.ts`; the traversal
 * grant checks in `index.ts` add the remaining fixed tokens. Nothing else is
 * accepted, so a raw credential id, a step id, a variant string, free text or
 * an injected newline can never reach a report (Invariant 8). A counter is a
 * plain integer and `known` is `yes` or `none`.
 *
 * This is a leaf module on purpose: both `index.ts` and `reporting.ts` import
 * it, so the list exists once and neither has to re-export it.
 */

/** Every fixed reason code the plugin itself can emit. */
const STALE_REASON_NAMES: Readonly<Record<string, true>> = {
  // policy.ts: rotateDetailed / activateManual / activateNext verdicts.
  id: true,
  fresh: true,
  'epoch-missing': true,
  'epoch-moved': true,
  'fresh-locked': true,
  'epoch-locked': true,
  'active-moved': true,
  'fresh-preliminary': true,
  'epoch-preliminary': true,
  'recheck-fresh': true,
  'recheck-epoch': true,
  'recheck-active': true,
  'exhausted-fresh': true,
  'exhausted-epoch': true,
  'final-fresh': true,
  'final-epoch': true,
  'confirm-active': true,
  'activation-fresh': true,
  'activation-epoch': true,
  'chain-dropped': true,
  'post-activate-epoch': true,
  'post-read-epoch': true,
  selection: true,
  'selection-expected': true,
  'selection-target': true,
  'expected-epoch': true,
  historical: true,
  'expected-entry': true,
  'owner-moved': true,
  'owner-moved-final': true,
  'expected-epoch-final': true,
  'historical-final': true,
  'active-moved-final': true,
  'owner-unauthorized': true,
  'selection-invalid': true,
  'target-missing': true,
  // policy.ts: rotateCore `unavailable` verdicts (TEMPORARY diagnostics).
  'unavailable-active': true,
  'unavailable-recheck-active': true,
  'unavailable-connections': true,
  'unavailable-entries': true,
  'unavailable-observed': true,
  'unavailable-candidates': true,
  'unavailable-confirm-active': true,
  'unavailable-entry': true,
  'unavailable-unauthorized': true,
  'unavailable-proof-unauthorized': true,
  // index.ts: traversal-grant checks.
  'no-grant': true,
  'not-ready': true,
  terminal: true,
  owner: true,
  session: true,
  'active-id': true,
  'observed-id': true,
  'live-disabled': true,
  'live-traversal': true,
  'live-generation': true,
  'live-deadline': true,
  'live-epoch': true,
  'step-id': true,
  variant: true,
}

const STALE_CODES: ReadonlySet<string> = new Set(
  Object.keys(STALE_REASON_NAMES),
)
const STALE_CODE = /^[a-z][a-z0-9-]{0,63}$/
const STALE_COUNT = /^(?:0|[1-9][0-9]{0,9})$/
const STALE_DISPATCH = /^dispatch-stale:([a-z][a-z0-9-]{0,63})$/
const STALE_SUPPRESSED =
  /^ambiguous:requests=([0-9]{1,10}),steps=([0-9]{1,10}),known=(yes|none)$/
const STALE_UNKNOWN = 'unknown'
const MAX_STALE_DETAIL = 512

/**
 * True only for one fixed stale code. A raw credential id, a step id or any
 * other free text never matches (Invariant 8).
 */
export function isStaleReason(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    STALE_CODE.test(value) &&
    STALE_CODES.has(value)
  )
}

/**
 * Accept exactly the fixed stale-detail shapes and nothing else:
 * `dispatch-stale:<code>`, `ambiguous:requests=N,steps=M,known=yes|none`,
 * `none`, or a comma-joined list of fixed codes.
 */
export function isStaleDetail(detail: unknown): detail is string {
  if (typeof detail !== 'string') return false
  if (detail.length === 0 || detail.length > MAX_STALE_DETAIL) return false
  if (detail.includes('\n') || detail.includes('\r')) return false
  if (detail === 'none') return true
  const dispatch = STALE_DISPATCH.exec(detail)
  if (dispatch !== null) {
    const code = dispatch[1]
    return code === STALE_UNKNOWN || isStaleReason(code)
  }
  const suppressed = STALE_SUPPRESSED.exec(detail)
  if (suppressed !== null) {
    const requests = suppressed[1]
    const steps = suppressed[2]
    return (
      requests !== undefined &&
      steps !== undefined &&
      STALE_COUNT.test(requests) &&
      STALE_COUNT.test(steps)
    )
  }
  const checks = detail.split(',')
  return checks.length > 0 && checks.every((check) => isStaleReason(check))
}