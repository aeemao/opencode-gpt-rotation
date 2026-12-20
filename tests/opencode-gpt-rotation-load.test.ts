import test, { describe } from "node:test";
import assert from "node:assert/strict";

import {
  rotateConfirmed,
  rotateDetailed,
} from "../plugins/opencode-gpt-rotation/policy.ts";
import type {
  ConfirmedFailure,
  Failure,
  Gate,
  Port,
} from "../plugins/opencode-gpt-rotation/policy.ts";
import { rotationExclusionBaseMS } from "../plugins/opencode-gpt-rotation/flags.ts";

// Minimal fixtures, copied locally so this file never loads the large policy
// suite (or the plugin SDK it stubs).

function makeGate(): Gate {
  return {
    busy: false,
    epoch: 0,
    cooldownUntil: 0,
    excludedUntil: new Map(),
    blockedUntil: new Map(),
    failureCounts: new Map(),
  };
}

/** One confirmed quota event on the active profile `a`, observed at `t`. */
function confirmedAt(
  t: number,
  overrides: Partial<Failure> = {},
): ConfirmedFailure {
  return {
    failure: {
      providerID: "openai",
      type: "provider.chatgpt-limit",
      observedCredentialID: "a",
      observedEpoch: 0,
      observedAt: t,
      ...overrides,
    },
    cause: "quota",
  };
}

type Deferred = Readonly<{ promise: Promise<void>; resolve: () => void }>;

/** One externally resolved signal, used to hold the single owner in flight. */
function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Counters = { active: number; connections: number; activate: number };

/**
 * A fake port with the counter of every host read it served and an optional
 * hold inside `activate`, so the owner can be frozen mid-activation. The
 * counters are snapshotted at the instant the held activation begins.
 */
function makePort(
  ids: readonly string[],
  initialActive: string,
  hold?: Deferred,
) {
  const listing = ids.map((id) => ({
    type: "credential",
    id,
    label: id.toUpperCase(),
    method: "oauth",
  }));
  const activated: string[] = [];
  const counters: Counters = { active: 0, connections: 0, activate: 0 };
  let atHold: Counters | undefined;
  let activeID = initialActive;
  const port: Port = {
    async active() {
      counters.active += 1;
      return listing.find((entry) => entry.id === activeID);
    },
    async connections() {
      counters.connections += 1;
      return listing;
    },
    async activate(credentialID: string) {
      counters.activate += 1;
      activated.push(credentialID);
      atHold = { ...counters };
      if (hold !== undefined) await hold.promise;
      activeID = credentialID;
    },
  };
  return { port, activated, counters, held: () => atHold };
}

/** Prefix every flag variable shares. */
const ENV_PREFIX = "OPENAI_OAUTH_";

/**
 * Run a body with an exact environment: every ambient `OPENAI_OAUTH_*` value
 * is cleared before the body's own values are applied, and all of them are
 * restored afterwards, so a key the caller's shell sets cannot leak in.
 */
async function withEnv<T>(
  values: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const keys = new Set([
    ...Object.keys(process.env).filter((key) => key.startsWith(ENV_PREFIX)),
    ...Object.keys(values),
  ]);
  const saved = [...keys].map((key) => [key, process.env[key]] as const);
  try {
    for (const key of keys) delete process.env[key];
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// Every patch layer is off, so the behaviour is the documented upstream one:
// one fixed exclusion base, no backoff multiplier, no pool and no fallback.
const FLAGS_OFF = {
  OPENAI_OAUTH_PATCHES: "0",
  OPENAI_OAUTH_DASHBOARD: "0",
  OPENAI_OAUTH_BACKOFF: "0",
  OPENAI_OAUTH_CODEX_POOL: "0",
  OPENAI_OAUTH_FALLBACK_ROTATION: "0",
  OPENAI_OAUTH_WIN32_STORAGE: "0",
  OPENAI_OAUTH_ROTATION_EXCLUSION_MS: undefined,
} as const;

/** How many simultaneous replays of the one confirmed event the test bursts. */
const REPLAYS = 1000;

describe("load: one confirmed event replayed a thousand times", () => {
  test("a single activation for 1000 simultaneous replays, then a stale replay stays inert", async (t) => {
    await withEnv(FLAGS_OFF, async () => {
      // No real delays anywhere: one fixed clock instant keeps the snapshot
      // fresh and every window deterministic.
      const at = 10_000;
      const clock = () => at;

      const gate = makeGate();
      const hold = deferred();
      const owner = makePort(["a", "b", "c"], "a", hold);
      const event = confirmedAt(at);

      let settled = 0;
      const startedAt = Date.now();
      const calls = Array.from({ length: REPLAYS }, () =>
        rotateConfirmed(event, owner.port, gate, clock).then((result) => {
          settled += 1;
          return result;
        }),
      );

      // One macrotask checkpoint: every duplicate has already returned by now,
      // because the lock is claimed synchronously and the owner is still held.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const frozen = owner.held();
      assert.ok(frozen !== undefined, "the owner must be inside its activation");
      assert.deepEqual(owner.activated, ["b"], "the owner activates one successor");
      assert.equal(settled, REPLAYS - 1, "every duplicate must have returned");
      assert.equal(gate.busy, true, "the owner still holds the lock");
      assert.equal(gate.epoch, 1, "the owner commits one invalidation");
      assert.deepEqual(
        owner.counters,
        frozen,
        "no duplicate touches the port while the owner is held",
      );

      hold.resolve();
      const results = await Promise.all(calls);
      const outcomes = results.map((result) => result.outcome);

      // Exactly one success, everything else refused as busy.
      assert.equal(
        outcomes.filter((outcome) => outcome === "activated").length,
        1,
        "at most one activation for the whole burst",
      );
      assert.equal(
        outcomes.filter((outcome) => outcome === "busy").length,
        REPLAYS - 1,
        "every duplicate is refused as busy",
      );
      assert.deepEqual(owner.activated, ["b"], "still exactly one activation");
      assert.equal(owner.counters.activate, 1, "the host activated once");
      assert.equal(gate.busy, false, "the busy lock must be released");
      assert.equal(gate.epoch, 1, "no duplicate commits a second invalidation");
      assert.equal(
        owner.counters.connections,
        frozen.connections,
        "no duplicate ever read the inventory",
      );
      // One commit, so one fixed exclusion window anchored on the clock instant.
      assert.equal(
        gate.excludedUntil.get("a"),
        at + rotationExclusionBaseMS(),
        "the single owner writes the one exclusion window",
      );

      // Wall time is measured as a diagnostic value only, never asserted.
      const elapsedMS = Date.now() - startedAt;
      assert.equal(Number.isFinite(elapsedMS) && elapsedMS >= 0, true);
      t.diagnostic(
        `${REPLAYS} simultaneous replays settled in ${elapsedMS} ms (diagnostic only)`,
      );

      // The same event is now stale: the epoch moved when the owner committed.
      // Re-selecting the old profile (`a` is active again) must change nothing.
      const replay = makePort(["a", "b", "c"], "a");
      const excludedBefore = [...gate.excludedUntil];
      const staleConfirmed = await rotateConfirmed(
        event,
        replay.port,
        gate,
        clock,
      );
      assert.equal(
        staleConfirmed.outcome,
        "stale",
        "a pre-epoch event may not rotate the new epoch",
      );
      const staleDetailed = await rotateDetailed(
        event.failure,
        replay.port,
        gate,
        clock,
      );
      assert.equal(staleDetailed.outcome, "stale", "both entry points agree");
      assert.deepEqual(replay.activated, [], "a stale replay activates nothing");
      assert.equal(replay.counters.activate, 0, "the host is never asked twice");
      assert.equal(
        replay.counters.connections,
        0,
        "a stale replay reads no inventory",
      );
      assert.deepEqual(
        [...gate.excludedUntil],
        excludedBefore,
        "a stale replay mutates no exclusion",
      );
      assert.equal(gate.epoch, 1, "a stale replay invents no epoch");
      assert.equal(gate.busy, false, "a stale replay leaves the lock free");
    });
  });
});