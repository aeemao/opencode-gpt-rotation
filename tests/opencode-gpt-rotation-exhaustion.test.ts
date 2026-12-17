/**
 * Shared verified-lap tests for quota and account exhaustion.
 *
 * Contract under test (`plugins/opencode-gpt-rotation/policy.ts`):
 *
 * - `rotateConfirmed({ failure, cause }, port, gate, now)` runs one rotation
 *   lap for both failure families. `cause` is the already confirmed
 *   classification token; the failure type it arrives on is still checked:
 *   `quota` must ride `provider.chatgpt-limit`, `workspace-quota` must ride
 *   `provider.chatgpt-workspace-limit`, and the three account causes must ride
 *   an exact `provider.auth`. Any other pairing is ignored without side
 *   effects, and so is a cause that does not justify rotation at all
 *   (`auth-unconfirmed`, `forbidden`, `region-restricted`, `rate-limit`,
 *   `unknown`, an absent or malformed cause).
 * - The result reports the shared outcome vocabulary of this module:
 *   `ignored` | `stale` | `unavailable` | `cooldown` | `activated` | `failed`.
 * - `Port.onExhausted({ profiles, reason })` is called exactly once per
 *   exhausted cycle, with `profiles` the number of eligible profiles in the
 *   walked inventory and `reason` in `quota` | `account` | `mixed` aggregated
 *   over the causes that failed in that cycle. It is never called for a
 *   rejected, ignored or unreadable lap, and never once per profile.
 * - A profile that failed in the cycle is never revisited while the cycle is
 *   live, a `needs_auth` entry is never a candidate, a manual `resetChain`
 *   starts a fresh cycle that reports its own exhaustion, and a failed or
 *   unverified activation is terminal: no second profile is attempted and the
 *   reserved cooldown stays in place.
 * - A current connection carrying `status: { status: 'needs_auth' }` whose id
 *   exactly matches the observed credential is the confirmed source of an
 *   `account-needs-auth` cause, so the lap may leave it — but it is never an
 *   activation target, before or after that status change. A member counts as
 *   proven only by failing in the cycle: a member that is merely unavailable
 *   (for example `needs_auth`) without a recorded failure suppresses the
 *   full-cycle alert instead of producing a false one, while a previously
 *   proven member that later turns `needs_auth` stays excluded and still
 *   completes the cycle. A member that leaves the inventory without a recorded
 *   failure is not proven either: the live round cannot claim a full circle
 *   over a shrunken inventory.
 * - The post-activation verification read is only trusted for the epoch it was
 *   taken in: an epoch change while that read resolves leaves the lap
 *   unverified and never records a stale `lastActivatedID`. A failed activation
 *   after prior departures keeps the live round's departed and attempted
 *   members excluded until the round's own TTL ends, across the cooldown.
 *
 * All tests are pure and deterministic: injected clock, in-memory port, no I/O,
 * no network. Payload assertions keep raw credential ids out of the reporting
 * surface (Invariant 8).
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";

import {
  CHAIN_TTL_MS,
  EXCLUSION_MS,
  SWITCH_COOLDOWN_MS,
  resetChain,
  rotateConfirmed,
} from "../plugins/opencode-gpt-rotation/policy.ts";
import type {
  Failure,
  Gate,
  Port,
} from "../plugins/opencode-gpt-rotation/policy.ts";

/** The five causes that reach a rotation lap. */
type RotatingCause =
  | "quota"
  | "workspace-quota"
  | "account-needs-auth"
  | "account-invalid-user"
  | "account-invalid-context";

type Cause = RotatingCause;

/** Exhaustion payload as reported to `Port.onExhausted`. */
type Exhaustion = {
  profiles: number;
  reason: "quota" | "account" | "mixed";
};

/** The rotation port plus the optional exhaustion sink of the shared lap. */
type RotationPort = Port & {
  onExhausted?(entry: Exhaustion): void;
};

const START = 1_700_000_000_000;

const QUOTA_TYPE = "provider.chatgpt-limit";
const WORKSPACE_QUOTA_TYPE = "provider.chatgpt-workspace-limit";
const AUTH_TYPE = "provider.auth";

const ACCOUNT_CAUSES: readonly RotatingCause[] = [
  "account-needs-auth",
  "account-invalid-user",
  "account-invalid-context",
];

function connectionFor(id: string): unknown {
  return { type: "credential", id, label: id.toUpperCase(), method: "oauth" };
}

function connectionsFor(ids: readonly string[]): unknown[] {
  return ids.map(connectionFor);
}

/** A `needs_auth` entry in the shape the inventory reports it. */
function needsAuthFor(id: string, nested = false): unknown {
  const status = nested
    ? { status: "needs_auth", message: "Sign in again" }
    : "needs_auth";
  return {
    type: "credential",
    id,
    label: id.toUpperCase(),
    method: "oauth",
    status,
  };
}

function makeGate(): Gate {
  return {
    busy: false,
    epoch: 0,
    cooldownUntil: 0,
    excludedUntil: new Map(),
  };
}

function makePort(
  entries: readonly unknown[],
  initialActive: string | undefined,
  options: {
    failActivate?: (credentialID: string) => boolean;
    mismatchActive?: boolean;
    activeFails?: boolean;
  } = {},
) {
  const activated: string[] = [];
  const exhaustion: Exhaustion[] = [];
  const idOf = (value: unknown): unknown =>
    (value as { id?: unknown } | null)?.id;
  let activeID = initialActive;
  let listing: readonly unknown[] = [...entries];

  const port: RotationPort = {
    async active() {
      if (options.activeFails === true) throw new Error("active unavailable");
      return listing.find((entry) => idOf(entry) === activeID);
    },
    async connections() {
      return listing;
    },
    async activate(credentialID: string) {
      activated.push(credentialID);
      if (options.failActivate?.(credentialID) === true) {
        throw new Error("activate failed");
      }
      // The provider accepts the switch but still reports another credential,
      // so the post-activation read cannot verify the target.
      activeID =
        options.mismatchActive === true ? "not-in-inventory" : credentialID;
    },
    onExhausted(entry: Exhaustion) {
      exhaustion.push(entry);
    },
  };

  return {
    port,
    activated,
    exhaustion,
    /** Replace the provider inventory between laps, keeping the active id. */
    setConnections: (next: readonly unknown[]) => {
      listing = [...next];
    },
  };
}

function failureFor(
  id: string,
  at: number,
  gate: Gate,
  overrides: Partial<Failure> = {},
): Failure {
  return {
    providerID: "openai",
    type: QUOTA_TYPE,
    observedCredentialID: id,
    observedEpoch: gate.epoch,
    observedAt: at,
    ...overrides,
  };
}

function lap(
  failure: Failure,
  cause: Cause,
  port: RotationPort,
  gate: Gate,
  clock: () => number,
) {
  return rotateConfirmed({ failure, cause }, port, gate, clock);
}

/**
 * Drive a hostile classification through the same entry point. The cast is the
 * point of the test: the runtime must reject a cause it does not own instead of
 * trusting the caller.
 */
function lapUnchecked(
  failure: Failure,
  cause: unknown,
  port: RotationPort,
  gate: Gate,
  clock: () => number,
) {
  return rotateConfirmed({ failure, cause } as never, port, gate, clock);
}

/** Assert the payload carries only numbers and a closed reason, never an id. */
function assertSanitized(entry: Exhaustion, ids: readonly string[]): void {
  assert.equal(
    typeof entry.profiles,
    "number",
    "profiles must be an ordinal count, not a list of ids",
  );
  assert.ok(
    Number.isSafeInteger(entry.profiles) && entry.profiles > 0,
    `profiles must be a positive ordinal, got ${String(entry.profiles)}`,
  );
  assert.ok(
    ["quota", "account", "mixed"].includes(entry.reason),
    `unexpected exhaustion reason ${String(entry.reason)}`,
  );
  const serialized = JSON.stringify(entry);
  for (const id of ids) {
    assert.ok(
      !serialized.includes(`"${id}"`),
      "exhaustion payload must not carry a raw credential id",
    );
  }
}

describe("rotateConfirmed qualification", () => {
  test("rotates once for each original quota type and its own cause", async () => {
    const variants: ReadonlyArray<{
      cause: Cause;
      type: string;
    }> = [
      { cause: "quota", type: QUOTA_TYPE },
      { cause: "workspace-quota", type: WORKSPACE_QUOTA_TYPE },
    ];

    for (const variant of variants) {
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");

      const result = await lap(
        failureFor("a", START, gate, { type: variant.type }),
        variant.cause,
        port,
        gate,
        () => START,
      );

      assert.equal(
        result.outcome,
        "activated",
        `expected ${variant.cause} on ${variant.type} to rotate`,
      );
      assert.deepEqual(activated, ["b"]);
    }
  });

  test("rotates on provider.auth for each confirmed account cause", async () => {
    for (const cause of ACCOUNT_CAUSES) {
      const gate = makeGate();
      const clock = () => START;
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");

      const result = await lap(
        failureFor("a", START, gate, { type: AUTH_TYPE }),
        cause,
        port,
        gate,
        clock,
      );

      assert.equal(
        result.outcome,
        "activated",
        `expected ${cause} on ${AUTH_TYPE} to rotate`,
      );
      assert.deepEqual(activated, ["b"], `activation for cause ${cause}`);
    }
  });

  test("ignores a cause carried by a failure type it does not own", async () => {
    const mismatches: ReadonlyArray<{
      cause: Cause;
      type: string;
      label: string;
    }> = [
      {
        cause: "quota",
        type: WORKSPACE_QUOTA_TYPE,
        label: "quota cause on the workspace type",
      },
      {
        cause: "workspace-quota",
        type: QUOTA_TYPE,
        label: "workspace cause on the plain quota type",
      },
      {
        cause: "quota",
        type: AUTH_TYPE,
        label: "quota cause on provider.auth",
      },
      {
        cause: "account-needs-auth",
        type: QUOTA_TYPE,
        label: "account cause on a quota type",
      },
      {
        cause: "account-invalid-user",
        type: WORKSPACE_QUOTA_TYPE,
        label: "account cause on the workspace quota type",
      },
    ];

    for (const mismatch of mismatches) {
      const gate = makeGate();
      const { port, activated, exhaustion } = makePort(
        connectionsFor(["a", "b"]),
        "a",
      );

      const result = await lap(
        failureFor("a", START, gate, { type: mismatch.type }),
        mismatch.cause,
        port,
        gate,
        () => START,
      );

      assert.equal(
        result.outcome,
        "ignored",
        `expected ${mismatch.label} to be ignored`,
      );
      assert.deepEqual(activated, [], `no activation for ${mismatch.label}`);
      assert.deepEqual(exhaustion, [], `no exhaustion for ${mismatch.label}`);
    }
  });

  test("ignores a cause that does not justify rotation", async () => {
    const blocked = [
      { cause: "auth-unconfirmed", type: AUTH_TYPE },
      { cause: "forbidden", type: AUTH_TYPE },
      { cause: "region-restricted", type: QUOTA_TYPE },
      { cause: "rate-limit", type: QUOTA_TYPE },
      { cause: "transport", type: AUTH_TYPE },
      { cause: "timeout", type: QUOTA_TYPE },
      { cause: "provider-error", type: QUOTA_TYPE },
      { cause: "unknown", type: AUTH_TYPE },
      { cause: "", type: QUOTA_TYPE },
      { cause: "QUOTA", type: QUOTA_TYPE },
      { cause: " quota", type: QUOTA_TYPE },
      { cause: undefined, type: QUOTA_TYPE },
      { cause: null, type: AUTH_TYPE },
      { cause: 7, type: QUOTA_TYPE },
      { cause: ["quota"], type: QUOTA_TYPE },
    ];

    for (const entry of blocked) {
      const gate = makeGate();
      const { port, activated, exhaustion } = makePort(
        connectionsFor(["a", "b"]),
        "a",
      );

      const result = await lapUnchecked(
        failureFor("a", START, gate, { type: entry.type }),
        entry.cause,
        port,
        gate,
        () => START,
      );

      assert.equal(
        result.outcome,
        "ignored",
        `cause ${JSON.stringify(entry.cause)} must not rotate`,
      );
      assert.deepEqual(activated, []);
      assert.deepEqual(exhaustion, []);
    }
  });

  test("ignores provider.auth spellings that are not the exact type", async () => {
    const inexact = [
      "provider.auth-revoked",
      "prefix.provider.auth",
      "provider.auth ",
      "Provider.auth",
      "",
    ];

    for (const type of inexact) {
      const gate = makeGate();
      const { port, activated, exhaustion } = makePort(
        connectionsFor(["a", "b"]),
        "a",
      );

      const result = await lap(
        failureFor("a", START, gate, { type }),
        "account-needs-auth",
        port,
        gate,
        () => START,
      );

      assert.equal(
        result.outcome,
        "ignored",
        `type ${JSON.stringify(type)} must not rotate`,
      );
      assert.deepEqual(activated, []);
      assert.deepEqual(exhaustion, []);
    }
  });
});

describe("rotateConfirmed exhaustion", () => {
  test("reports a mixed exhaustion once, in either failure order", async () => {
    const orders: ReadonlyArray<{
      label: string;
      steps: ReadonlyArray<{ id: string; cause: Cause; type: string }>;
    }> = [
      {
        label: "quota, account, quota",
        steps: [
          { id: "a", cause: "quota", type: QUOTA_TYPE },
          { id: "b", cause: "account-needs-auth", type: AUTH_TYPE },
          { id: "c", cause: "quota", type: QUOTA_TYPE },
        ],
      },
      {
        label: "account, quota, workspace-quota",
        steps: [
          { id: "a", cause: "account-invalid-context", type: AUTH_TYPE },
          { id: "b", cause: "quota", type: QUOTA_TYPE },
          { id: "c", cause: "workspace-quota", type: WORKSPACE_QUOTA_TYPE },
        ],
      },
    ];

    for (const order of orders) {
      const gate = makeGate();
      const { port, activated, exhaustion } = makePort(
        connectionsFor(["a", "b", "c"]),
        "a",
      );

      for (let index = 0; index < order.steps.length; index += 1) {
        const step = order.steps[index];
        assert.ok(step !== undefined, "missing step");
        const at = START + index;
        await lap(
          failureFor(step.id, at, gate, { type: step.type }),
          step.cause,
          port,
          gate,
          () => at,
        );
      }

      assert.equal(
        exhaustion.length,
        1,
        `${order.label} must report exhaustion exactly once`,
      );
      const report = exhaustion[0];
      assert.ok(report !== undefined, "missing exhaustion payload");
      assert.equal(report.reason, "mixed", `reason for ${order.label}`);
      assert.equal(report.profiles, 3, "one entry per eligible profile");
      assertSanitized(report, ["a", "b", "c"]);
      assert.deepEqual(activated, ["b", "c"], `activations for ${order.label}`);
    }
  });

  test("reports an account-only exhaustion once", async () => {
    const gate = makeGate();
    const steps: ReadonlyArray<{ id: string; cause: Cause }> = [
      { id: "a", cause: "account-needs-auth" },
      { id: "b", cause: "account-invalid-user" },
      { id: "c", cause: "account-invalid-context" },
    ];
    const { port, activated, exhaustion } = makePort(
      connectionsFor(["a", "b", "c"]),
      "a",
    );

    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      assert.ok(step !== undefined, "missing step");
      const at = START + index;
      await lap(
        failureFor(step.id, at, gate, { type: AUTH_TYPE }),
        step.cause,
        port,
        gate,
        () => at,
      );
    }

    assert.deepEqual(activated, ["b", "c"]);
    assert.equal(exhaustion.length, 1, "account pool reports exhaustion once");
    const report = exhaustion[0];
    assert.ok(report !== undefined, "missing exhaustion payload");
    assert.equal(report.reason, "account");
    assert.equal(report.profiles, 3);
    assertSanitized(report, ["a", "b", "c"]);
  });

  test("reports a quota-only exhaustion once and leaves the gate uncommitted", async () => {
    const gate = makeGate();
    const types = [QUOTA_TYPE, WORKSPACE_QUOTA_TYPE, QUOTA_TYPE];
    const ids = ["a", "b", "c"];
    const causes: readonly Cause[] = ["quota", "workspace-quota", "quota"];
    const { port, exhaustion } = makePort(connectionsFor(ids), "a");

    for (let index = 0; index < ids.length; index += 1) {
      const at = START + index;
      await lap(
        failureFor(ids[index] ?? "a", at, gate, { type: types[index] }),
        causes[index] ?? "quota",
        port,
        gate,
        () => at,
      );
    }

    assert.equal(exhaustion.length, 1);
    const report = exhaustion[0];
    assert.ok(report !== undefined, "missing exhaustion payload");
    assert.equal(report.reason, "quota");
    assert.equal(report.profiles, 3);
    // No activation was committed for the final observed credential, so the
    // rejected lap must not have written an exclusion for it.
    assert.equal(
      gate.excludedUntil.has("c"),
      false,
      "an exhausted lap must not exclude the observed credential",
    );
    // The last verified activation was the hop onto c, which stays recorded.
    assert.equal(gate.lastActivatedID, "c");
  });

  test("does not report exhaustion twice for a repeated observation", async () => {
    const gate = makeGate();
    const { port, activated, exhaustion } = makePort(
      connectionsFor(["a", "b"]),
      "a",
    );

    const first = await lap(
      failureFor("a", START, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => START,
    );
    assert.equal(first.outcome, "activated");

    const second = await lap(
      failureFor("b", START + 1, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => START + 1,
    );
    assert.notEqual(second.outcome, "activated");
    assert.equal(exhaustion.length, 1, "one report for the exhausted cycle");

    const repeat = await lap(
      failureFor("b", START + 2, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => START + 2,
    );
    assert.notEqual(
      repeat.outcome,
      "activated",
      "an exhausted pool must not activate again",
    );
    assert.equal(exhaustion.length, 1, "a repeated observation adds no report");
    assert.deepEqual(activated, ["b"], "no further activation after exhaustion");
  });

  test("never revisits a profile that already failed in the cycle", async () => {
    const gate = makeGate();
    const ids = ["a", "b", "c", "d"];
    const { port, activated, exhaustion } = makePort(connectionsFor(ids), "a");

    for (let index = 0; index < ids.length; index += 1) {
      const at = START + index;
      await lap(
        failureFor(ids[index] ?? "a", at, gate, { type: QUOTA_TYPE }),
        "quota",
        port,
        gate,
        () => at,
      );
    }

    assert.deepEqual(activated, ["b", "c", "d"], "each hop is strictly forward");
    assert.equal(
      new Set(activated).size,
      activated.length,
      "no credential is activated twice in one cycle",
    );
    assert.equal(exhaustion.length, 1, "one report per cycle");
    const report = exhaustion[0];
    assert.ok(report !== undefined, "missing exhaustion payload");
    assert.equal(report.profiles, 4, "four eligible profiles were walked");
  });

  test("uses a needs_auth observed credential as the account source, never as its target", async () => {
    const gate = makeGate();
    const entries = [
      needsAuthFor("a", true),
      connectionFor("b"),
      connectionFor("c"),
    ];
    const { port, activated, exhaustion } = makePort(entries, "a");

    const result = await lap(
      failureFor("a", START, gate, { type: AUTH_TYPE }),
      "account-needs-auth",
      port,
      gate,
      () => START,
    );

    assert.equal(
      result.outcome,
      "activated",
      "a matching needs_auth status confirms the source and the lap may leave it",
    );
    assert.deepEqual(activated, ["b"], "the source credential is not a target");
    assert.equal(
      activated.includes("a"),
      false,
      "the needs_auth source must never be activated",
    );
    assert.deepEqual(exhaustion, [], "a resolved lap is not an exhaustion");
  });

  test("never activates a needs_auth member and reports only the eligible profile", async () => {
    const gate = makeGate();
    const entries = [
      connectionFor("a"),
      needsAuthFor("b"),
      needsAuthFor("c", true),
    ];
    const { port, activated, exhaustion } = makePort(entries, "a");

    const result = await lap(
      failureFor("a", START, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => START,
    );

    assert.equal(result.outcome, "unavailable");
    assert.deepEqual(activated, [], "a needs_auth entry is never a candidate");
    assert.deepEqual(
      exhaustion,
      [{ profiles: 1, reason: "quota" }],
      "only the participating eligible profile is counted; unavailable needs_auth members are excluded",
    );
  });

  test("keeps a previously failed member excluded after it turns needs_auth", async () => {
    const gate = makeGate();
    const { port, activated, exhaustion, setConnections } = makePort(
      connectionsFor(["a", "b", "c"]),
      "a",
    );

    const first = await lap(
      failureFor("a", START, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => START,
    );
    assert.equal(first.outcome, "activated");
    assert.deepEqual(activated, ["b"]);

    // The proven member is now reported as needing re-authentication. The new
    // status must neither re-admit it as a successor nor erase its failure.
    setConnections([
      needsAuthFor("a", true),
      connectionFor("b"),
      connectionFor("c"),
    ]);

    const secondAt = START + 1;
    const second = await lap(
      failureFor("b", secondAt, gate, { type: AUTH_TYPE }),
      "account-invalid-user",
      port,
      gate,
      () => secondAt,
    );
    assert.equal(second.outcome, "activated");
    assert.deepEqual(activated, ["b", "c"], "the excluded member is skipped");

    const thirdAt = START + 2;
    await lap(
      failureFor("c", thirdAt, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => thirdAt,
    );

    assert.equal(
      exhaustion.length,
      1,
      "a cycle of proven failures still reports once",
    );
    const report = exhaustion[0];
    assert.ok(report !== undefined, "missing exhaustion payload");
    assert.equal(report.reason, "mixed");
    assert.equal(
      activated.includes("a"),
      false,
      "the needs_auth member was never activated",
    );
    assertSanitized(report, ["a", "b", "c"]);
  });

  test("reports the eligible full cycle without including an unrelated unavailable member", async () => {
    const gate = makeGate();
    const { port, activated, exhaustion } = makePort(
      [connectionFor("a"), connectionFor("b"), needsAuthFor("d", true)],
      "a",
    );

    const first = await lap(
      failureFor("a", START, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => START,
    );
    assert.equal(first.outcome, "activated");
    assert.deepEqual(activated, ["b"]);
    assert.deepEqual(exhaustion, [], "an incomplete eligible cycle is not an alert");

    const secondAt = START + 1;
    const second = await lap(
      failureFor("b", secondAt, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => secondAt,
    );
    assert.equal(second.outcome, "unavailable");
    assert.deepEqual(
      exhaustion,
      [{ profiles: 2, reason: "quota" }],
      "the full cycle counts both proven eligible members and excludes the unrelated unavailable member",
    );
    assert.deepEqual(activated, ["b"]);
  });

  test("does not close the full circle when an untried member disappears", async () => {
    const gate = makeGate();
    const { port, activated, exhaustion, setConnections } = makePort(
      connectionsFor(["a", "b", "c", "d"]),
      "a",
    );

    await lap(
      failureFor("a", START, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => START,
    );
    const secondAt = START + 1;
    await lap(
      failureFor("b", secondAt, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => secondAt,
    );
    assert.deepEqual(activated, ["b", "c"], "the walk reaches the third member");
    assert.deepEqual(exhaustion, [], "two of four members are not a full lap");

    // `d` never failed and now disappears from the inventory. The remaining
    // members are all proven departures, but the round that started with four
    // members cannot be closed by silently dropping the untried one.
    setConnections(connectionsFor(["a", "b", "c"]));

    const thirdAt = START + 2;
    const third = await lap(
      failureFor("c", thirdAt, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => thirdAt,
    );

    assert.notEqual(
      third.outcome,
      "activated",
      "an emptied successor pool is not an activation",
    );
    assert.deepEqual(
      activated,
      ["b", "c"],
      "the vanished member is not replaced by revisiting a proven one",
    );
    assert.deepEqual(
      exhaustion,
      [],
      "a member that left untried must not complete the full circle",
    );
  });

  test("does not report exhaustion when the rotation state cannot be read", async () => {
    const unreadable = makePort(connectionsFor(["a", "b"]), "a", {
      activeFails: true,
    });
    const unreadableGate = makeGate();
    const unreadableResult = await lap(
      failureFor("a", START, unreadableGate, { type: QUOTA_TYPE }),
      "quota",
      unreadable.port,
      unreadableGate,
      () => START,
    );

    assert.equal(unreadableResult.outcome, "unavailable");
    assert.deepEqual(unreadable.activated, []);
    assert.deepEqual(
      unreadable.exhaustion,
      [],
      "an unreadable state is not exhaustion",
    );

    const duplicated = makePort(connectionsFor(["a", "a", "b"]), "a");
    const duplicatedGate = makeGate();
    const duplicatedResult = await lap(
      failureFor("a", START, duplicatedGate, { type: QUOTA_TYPE }),
      "quota",
      duplicated.port,
      duplicatedGate,
      () => START,
    );

    assert.equal(duplicatedResult.outcome, "unavailable");
    assert.deepEqual(duplicated.activated, []);
    assert.deepEqual(
      duplicated.exhaustion,
      [],
      "an ambiguous inventory is not exhaustion",
    );
  });
});

describe("rotateConfirmed manual reset", () => {
  test("starts a fresh cycle after a manual reset and reports the next exhaustion once", async () => {
    const gate = makeGate();
    const ids = ["a", "b", "c"];
    const { port, activated, exhaustion } = makePort(connectionsFor(ids), "a");

    let clockNow = START;
    const clock = () => clockNow;

    for (const id of ids) {
      clockNow = START + ids.indexOf(id);
      await lap(
        failureFor(id, clockNow, gate, { type: QUOTA_TYPE }),
        "quota",
        port,
        gate,
        clock,
      );
    }
    assert.equal(exhaustion.length, 1, "first cycle exhausts");
    assert.deepEqual(activated, ["b", "c"]);

    resetChain(gate);
    assert.equal(exhaustion.length, 1, "a manual reset reports nothing itself");

    // A manual reset forgets the round, not the profiles' own thirty-minute
    // exclusions: before they expire no successor is selectable.
    clockNow = START + EXCLUSION_MS - 1;
    const stillExcluded = await lap(
      failureFor("c", clockNow, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      clock,
    );
    assert.equal(
      stillExcluded.outcome,
      "unavailable",
      "surviving exclusions keep the reset cycle from activating early",
    );
    assert.equal(exhaustion.length, 1, "the premature lap reports no new cycle");
    assert.deepEqual(activated, ["b", "c"]);

    // Once every surviving exclusion has closed, the same fresh-cycle
    // semantics resume.
    const fresh = START + EXCLUSION_MS + 2;
    clockNow = fresh;
    const restarted = await lap(
      failureFor("c", fresh, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      clock,
    );
    assert.equal(restarted.outcome, "activated");
    assert.deepEqual(activated, ["b", "c", "a"], "the reset profile is eligible");

    const secondAt = fresh + 1;
    clockNow = secondAt;
    await lap(
      failureFor("a", secondAt, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      clock,
    );
    const thirdAt = fresh + 2;
    clockNow = thirdAt;
    await lap(
      failureFor("b", thirdAt, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      clock,
    );

    assert.equal(exhaustion.length, 2, "the second cycle reports its own exhaustion");
    const report = exhaustion[1];
    assert.ok(report !== undefined, "missing second exhaustion payload");
    assert.equal(report.reason, "quota");
    assert.equal(report.profiles, 3);
  });
});

describe("rotateConfirmed activation failure", () => {
  test("stops after one failed activation and never retries", async () => {
    const gate = makeGate();
    const { port, activated, exhaustion } = makePort(
      connectionsFor(["a", "b", "c"]),
      "a",
      { failActivate: (id) => id === "b" },
    );

    const result = await lap(
      failureFor("a", START, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => START,
    );

    assert.equal(result.outcome, "failed");
    assert.deepEqual(activated, ["b"], "no second profile is attempted");
    assert.deepEqual(exhaustion, [], "an activation failure is not exhaustion");
    assert.equal(gate.lastActivatedID, undefined, "nothing was verified");
    assert.ok(
      gate.cooldownUntil > START,
      "the reserved cooldown stays in place",
    );

    const retry = await lap(
      failureFor("a", START + 1, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => START + 1,
    );
    assert.equal(retry.outcome, "cooldown", "a failed lap is not retried");
    assert.deepEqual(activated, ["b"]);
  });

  test("reports failed without retrying when the post-activation read disagrees", async () => {
    const gate = makeGate();
    const { port, activated, exhaustion } = makePort(
      connectionsFor(["a", "b", "c"]),
      "a",
      { mismatchActive: true },
    );

    const result = await lap(
      failureFor("a", START, gate, { type: AUTH_TYPE }),
      "account-needs-auth",
      port,
      gate,
      () => START,
    );

    assert.equal(result.outcome, "failed");
    assert.deepEqual(activated, ["b"], "an unverified switch is not retried");
    assert.deepEqual(exhaustion, []);
    assert.equal(
      gate.lastActivatedID,
      undefined,
      "an unverified switch must not count as activated",
    );

    const retry = await lap(
      failureFor("a", START + 1, gate, { type: AUTH_TYPE }),
      "account-needs-auth",
      port,
      gate,
      () => START + 1,
    );
    assert.equal(retry.outcome, "cooldown");
    assert.deepEqual(activated, ["b"]);
  });

  test("treats an epoch change during the verification read as unverified", async () => {
    const gate = makeGate();
    const base = makePort(connectionsFor(["a", "b", "c"]), "a");

    // Only the post-activation read reports the requested credential, so the
    // epoch changes exactly while that verification read is resolving.
    const port: RotationPort = {
      ...base.port,
      async active() {
        const value = await base.port.active();
        if ((value as { id?: unknown } | null)?.id === "b") gate.epoch += 1;
        return value;
      },
    };

    const result = await lap(
      failureFor("a", START, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      () => START,
    );

    assert.notEqual(
      result.outcome,
      "activated",
      "a verification read taken in a stale epoch cannot confirm a switch",
    );
    assert.equal(
      gate.lastActivatedID,
      undefined,
      "a stale verification must not be stored as the last activation",
    );
    assert.deepEqual(
      base.activated,
      ["b"],
      "the unverified switch is not retried",
    );
  });

  test("keeps the live round closed after a failed activation", async () => {
    const gate = makeGate();
    const { port, activated, exhaustion } = makePort(
      connectionsFor(["a", "b", "c", "d"]),
      "a",
      { failActivate: (id) => id === "d" },
    );

    let clockNow = START;
    const clock = () => clockNow;

    await lap(
      failureFor("a", clockNow, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      clock,
    );
    clockNow = START + 1;
    await lap(
      failureFor("b", clockNow, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      clock,
    );
    assert.deepEqual(activated, ["b", "c"], "two hops precede the failure");

    const failedAt = START + 2;
    clockNow = failedAt;
    const failed = await lap(
      failureFor("c", failedAt, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      clock,
    );
    assert.equal(failed.outcome, "failed", "the activation of d fails");
    assert.deepEqual(activated, ["b", "c", "d"]);

    const cooledAt = failedAt + 1;
    clockNow = cooledAt;
    const cooled = await lap(
      failureFor("c", cooledAt, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      clock,
    );
    assert.equal(cooled.outcome, "cooldown", "the reserved cooldown holds");
    assert.deepEqual(activated, ["b", "c", "d"], "no attempt inside cooldown");

    // The cooldown has run out but the failed lap's round is still live: the
    // departed members (`a`, `b`, `c`) and the attempted `d` stay out of the
    // successor pool instead of starting a fresh chain early.
    clockNow = failedAt + SWITCH_COOLDOWN_MS + 1;
    assert.ok(
      gate.chainExpiresAt !== undefined &&
        gate.chainExpiresAt > clockNow &&
        clockNow < failedAt + CHAIN_TTL_MS,
      "the round is still live after the cooldown",
    );

    const afterCooldown = await lap(
      failureFor("c", clockNow, gate, { type: QUOTA_TYPE }),
      "quota",
      port,
      gate,
      clock,
    );

    assert.notEqual(
      afterCooldown.outcome,
      "activated",
      "no member is left to switch to inside the live round",
    );
    assert.deepEqual(
      activated,
      ["b", "c", "d"],
      "departed and attempted members are never revisited after the cooldown",
    );
    assert.deepEqual(
      exhaustion,
      [],
      "a failed activation is never a proven full lap",
    );
  });
});