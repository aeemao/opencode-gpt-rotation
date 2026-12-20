/**
 * Allowlist regression for the temporary stale diagnostics in `rotation.log`.
 *
 * The `stale-detail` line exists only to attribute a suppressed rotation, so it
 * may carry fixed codes and integer counters and nothing else. These tests pin
 * that contract through the public formatter and reporter: every code the
 * plugin really emits must pass, while a raw id, an id fragment, a free-text
 * word, an unknown code or an injected newline must be refused. All data is
 * fake and in memory; no profile, log directory or real file is touched.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";

import {
  createReporter,
  formatEvidence,
} from "../plugins/opencode-gpt-rotation/reporting.ts";

const FIXED_AT = 1_700_000_000_000;
const STAMP = "2023-11-14T22:13:20.000Z";

/** Every `stale()` code in `policy.ts`, duplicated manually on purpose. */
const POLICY_CODES: readonly string[] = [
  "id",
  "fresh",
  "epoch-missing",
  "epoch-moved",
  "fresh-locked",
  "epoch-locked",
  "active-moved",
  "fresh-preliminary",
  "epoch-preliminary",
  "recheck-fresh",
  "recheck-epoch",
  "recheck-active",
  "exhausted-fresh",
  "exhausted-epoch",
  "final-fresh",
  "final-epoch",
  "confirm-active",
  "activation-fresh",
  "activation-epoch",
  "chain-dropped",
  "post-activate-epoch",
  "post-read-epoch",
  "selection",
  "selection-expected",
  "selection-target",
  "expected-epoch",
  "historical",
  "expected-entry",
  "owner-moved",
  "owner-moved-final",
  "expected-epoch-final",
  "historical-final",
  "active-moved-final",
  "owner-unauthorized",
  "selection-invalid",
  "target-missing",
];

/** The traversal-grant checks in `index.ts`. */
const GRANT_CODES: readonly string[] = [
  "no-grant",
  "not-ready",
  "terminal",
  "owner",
  "session",
  "active-id",
  "observed-id",
  "live-disabled",
  "live-traversal",
  "live-generation",
  "live-deadline",
  "live-epoch",
  "step-id",
  "variant",
];

const ALL_CODES: readonly string[] = [...POLICY_CODES, ...GRANT_CODES];

function detailLine(detail: string): string {
  return formatEvidence({ reason: "stale-detail", detail }, FIXED_AT);
}

describe("stale-detail allowlist", () => {
  test("renders dispatch-stale with every real policy code", () => {
    for (const code of POLICY_CODES) {
      assert.equal(
        detailLine(`dispatch-stale:${code}`),
        `${STAMP} quota stale detail=dispatch-stale:${code}`,
      );
    }
  });

  test("renders dispatch-stale with every traversal-grant code", () => {
    for (const code of GRANT_CODES) {
      assert.equal(
        detailLine(`dispatch-stale:${code}`),
        `${STAMP} quota stale detail=dispatch-stale:${code}`,
      );
    }
  });

  test("renders dispatch-stale:unknown for an unattributable check name", () => {
    assert.equal(
      detailLine("dispatch-stale:unknown"),
      `${STAMP} quota stale detail=dispatch-stale:unknown`,
    );
  });

  test("renders single, comma-joined and all-code grant checks", () => {
    for (const code of ALL_CODES) {
      assert.equal(
        detailLine(code),
        `${STAMP} quota stale detail=${code}`,
      );
    }
    assert.equal(
      detailLine("step-id,variant,live-epoch"),
      `${STAMP} quota stale detail=step-id,variant,live-epoch`,
    );
    const joined = GRANT_CODES.join(",");
    assert.equal(detailLine(joined), `${STAMP} quota stale detail=${joined}`);
    const mixed = "no-grant,not-ready,terminal,owner,session,active-id,observed-id,live-disabled,live-traversal,live-generation,live-deadline,live-epoch,step-id,variant";
    assert.equal(detailLine(mixed), `${STAMP} quota stale detail=${mixed}`);
  });

  test("renders the fixed none marker", () => {
    assert.equal(detailLine("none"), `${STAMP} quota stale detail=none`);
  });

  test("renders ambiguous counters as integers and known as yes|none", () => {
    const valid = [
      "ambiguous:requests=0,steps=0,known=none",
      "ambiguous:requests=1,steps=0,known=yes",
      "ambiguous:requests=12,steps=7,known=yes",
      "ambiguous:requests=1234567890,steps=9999999999,known=none",
    ];
    for (const detail of valid) {
      assert.equal(
        detailLine(detail),
        `${STAMP} quota stale detail=${detail}`,
      );
    }
  });
});

describe("stale-detail refusal", () => {
  test("refuses a raw credential id or step id as the reason code", () => {
    const invalid = [
      "dispatch-stale:cred-alpha-diagnostics-111",
      "dispatch-stale:ses_abc123",
      "cred-alpha-diagnostics-111",
      "step-id(expected=msg_abc,got=msg_def)",
      "variant(expected=high,got=low)",
      "step-id,variant(expected=high,got=low)",
      "live-epoch,no-grant,cred-alpha-diagnostics-111",
    ];
    for (const detail of invalid) {
      assert.throws(
        () => detailLine(detail),
        TypeError,
        `accepted ${detail}`,
      );
    }
  });

  test("refuses free text, unknown codes and malformed dispatch shapes", () => {
    const invalid = [
      "",
      " ",
      "fresh ",
      " fresh",
      "fresh,,variant",
      "fresh;variant",
      "unknown",
      "dispatch-stale:",
      "dispatch-stale:unknown-code",
      "dispatch-stale:Fresh",
      "dispatch-stale:fresh extra",
      "dispatch-stale: fresh",
      "dispatch-stale:unknown,fresh",
      "none,fresh",
    ];
    for (const detail of invalid) {
      assert.throws(
        () => detailLine(detail),
        TypeError,
        `accepted ${detail}`,
      );
    }
  });

  test("refuses non-integer and out-of-shape counters", () => {
    const invalid = [
      "ambiguous:requests=1,steps=2",
      "ambiguous:requests=1,steps=2,known=maybe",
      "ambiguous:requests=1,steps=2,known=YES",
      "ambiguous:requests=1.5,steps=2,known=yes",
      "ambiguous:requests=-1,steps=2,known=yes",
      "ambiguous:requests=one,steps=2,known=yes",
      "ambiguous:requests=01,steps=2,known=yes",
      "ambiguous:requests=1,steps=2,known=yes,extra=1",
      "ambiguous:requests=1,steps=2x,known=yes",
      "ambiguous:requests=1,steps=,known=yes",
      "ambiguous:requests=1,steps=2,known=",
      "ambiguous:requests=1,steps=2,known=none,",
      "ambiguous:requests=1,steps=2,known=none\n",
      "ambiguous:requests=,steps=,known=",
    ];
    for (const detail of invalid) {
      assert.throws(
        () => detailLine(detail),
        TypeError,
        `accepted ${detail}`,
      );
    }
  });

  test("refuses a newline injection anywhere in the detail", () => {
    const invalid = [
      "fresh\nquota activated from=#1 to=#2 verified=#2",
      "fresh\r",
      "\nfresh",
      "dispatch-stale:fresh\nquota activated from=#1 to=#2 verified=#2",
      "dispatch-stale:fresh\r\nquota suppressed reason=retired",
      "ambiguous:requests=1,steps=2,known=yes\nquota suppressed reason=retired",
      "none\n",
      "step-id,variant\nquota stale detail=fresh",
    ];
    for (const detail of invalid) {
      assert.throws(
        () => detailLine(detail),
        TypeError,
        `accepted ${JSON.stringify(detail)}`,
      );
    }
  });

  test("refuses non-string details", () => {
    const invalid: unknown[] = [
      undefined,
      null,
      0,
      42,
      true,
      ["fresh"],
      { toString: () => "fresh" },
    ];
    for (const detail of invalid) {
      assert.throws(
        () =>
          formatEvidence(
            { reason: "stale-detail", detail } as never,
            FIXED_AT,
          ),
        TypeError,
      );
    }
  });
});

describe("reporter isolation", () => {
  function reporter() {
    return createReporter({
      directory: "",
      platform: "linux",
      now: () => FIXED_AT,
      execute: async () => {},
    });
  }

  test("resolves for every valid and every refused detail", async () => {
    const report = reporter();
    const events: readonly string[] = [
      "dispatch-stale:live-generation",
      "dispatch-stale:unknown",
      "step-id,variant,live-epoch",
      "ambiguous:requests=2,steps=1,known=yes",
      "none",
      "dispatch-stale:cred-alpha-diagnostics-111",
      "step-id(expected=msg_abc,got=msg_def)",
      "fresh\nquota activated from=#1 to=#2 verified=#2",
    ];
    for (const detail of events) {
      await report({ reason: "stale-detail", detail });
    }
  });
});