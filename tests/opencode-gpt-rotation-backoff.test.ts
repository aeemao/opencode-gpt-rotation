import test, { describe } from "node:test";
import assert from "node:assert/strict";

import {
  CHAIN_TTL_MS,
  EXCLUSION_MS,
  SNAPSHOT_TTL_MS,
  SWITCH_COOLDOWN_MS,
  rotateDetailed,
} from "../plugins/opencode-gpt-rotation/policy.ts";
import type {
  Failure,
  Gate,
  Port,
} from "../plugins/opencode-gpt-rotation/policy.ts";

// Adapted from the filtered expiry regression. This build keeps the upstream
// fixed exclusion window: the master switch alone changes nothing, an earlier
// expiry is never extended, the backoff and long-exclusion overrides stay
// inert, and a rejected rotation leaves the gate untouched.

// Minimal fixtures, copied locally so this file never loads the large policy
// suite (or the plugin SDK it stubs).

function makeGate(): Gate {
  return {
    busy: false,
    epoch: 0,
    cooldownUntil: 0,
    excludedUntil: new Map(),
  };
}

function failureAt(t: number): Failure {
  return {
    providerID: "openai",
    type: "provider.chatgpt-limit",
    observedCredentialID: "a",
    observedEpoch: 0,
    observedAt: t,
  };
}

function failureOn(credentialID: string, t: number): Failure {
  return {
    ...failureAt(t),
    observedCredentialID: credentialID,
  };
}

function connectionFor(id: string): unknown {
  return { type: "credential", id, label: id.toUpperCase(), method: "oauth" };
}

function makePort(ids: readonly string[], initialActive: string) {
  const listing = ids.map((id) => connectionFor(id));
  const activated: string[] = [];
  let activeID = initialActive;
  const port: Port = {
    async active() {
      return listing.find(
        (entry) => (entry as { id: string }).id === activeID,
      );
    },
    async connections() {
      return listing;
    },
    async activate(credentialID: string) {
      activated.push(credentialID);
      activeID = credentialID;
    },
  };
  return { port, activated };
}

/** Run a body with an exact environment, restoring every key afterwards. */
async function withEnv<T>(
  values: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const saved = Object.keys(values).map(
    (key) => [key, process.env[key]] as const,
  );
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Every observable gate field a rejected rotation must leave untouched. */
function snapshot(gate: Gate) {
  return {
    busy: gate.busy,
    epoch: gate.epoch,
    cooldownUntil: gate.cooldownUntil,
    excluded: [...gate.excludedUntil.entries()].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
    lastActivatedID: gate.lastActivatedID,
    chainExpiresAt: gate.chainExpiresAt,
  };
}

/** Only the master switch on: no backoff, no long-exclusion override. */
const MASTER_ONLY = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_BACKOFF: undefined,
  OPENAI_OAUTH_ROTATION_EXCLUSION_MS: undefined,
} as const;

describe("exclusion window under the master switch", () => {
  test("keeps the fixed 30 minute window with only the master switch on", async () => {
    await withEnv(MASTER_ONLY, async () => {
      const t = 10_000;
      // The committed base is the fixed 30 minutes, not a configurable window.
      assert.equal(EXCLUSION_MS, 30 * 60 * 1000);
      const gate = makeGate();
      const { port, activated } = makePort(["a", "b", "c"], "a");
      assert.deepEqual(
        await rotateDetailed(failureAt(t), port, gate, () => t),
        { outcome: "activated", from: 1, to: 2, verified: 2 },
      );
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.excludedUntil.get("a"), t + EXCLUSION_MS);
      assert.equal(gate.cooldownUntil, t + SWITCH_COOLDOWN_MS);
    });
  });

  test("never extends an earlier expiry and pulls a later one back", async () => {
    await withEnv(MASTER_ONLY, async () => {
      const t = 10_000;

      // An earlier open window survives a repeated failure untouched.
      const second = makeGate();
      const earliest = t + 1_000;
      second.excludedUntil.set("a", earliest);
      const again = makePort(["a", "b", "c"], "a");
      assert.deepEqual(
        await rotateDetailed(failureAt(t), again.port, second, () => t),
        { outcome: "activated", from: 1, to: 2, verified: 2 },
      );
      assert.deepEqual(again.activated, ["b"]);
      assert.equal(second.excludedUntil.get("a"), earliest);

      // A later open window is pulled back to the fresh fixed base window.
      const third = makeGate();
      third.excludedUntil.set("a", t + 10 * EXCLUSION_MS);
      const latest = makePort(["a", "b", "c"], "a");
      assert.deepEqual(
        await rotateDetailed(failureAt(t), latest.port, third, () => t),
        { outcome: "activated", from: 1, to: 2, verified: 2 },
      );
      assert.deepEqual(latest.activated, ["b"]);
      assert.equal(third.excludedUntil.get("a"), t + EXCLUSION_MS);

      // An already closed window is pruned and replaced by the fresh one.
      const fourth = makeGate();
      fourth.excludedUntil.set("a", t - 1);
      const expired = makePort(["a", "b", "c"], "a");
      assert.deepEqual(
        await rotateDetailed(failureAt(t), expired.port, fourth, () => t),
        { outcome: "activated", from: 1, to: 2, verified: 2 },
      );
      assert.equal(fourth.excludedUntil.get("a"), t + EXCLUSION_MS);
    });
  });

  test("keeps the window inert to the backoff and exclusion overrides", async () => {
    const t = 10_000;
    const overrides = [
      {
        OPENAI_OAUTH_PATCHES: "1",
        OPENAI_OAUTH_BACKOFF: "1",
        OPENAI_OAUTH_ROTATION_EXCLUSION_MS: undefined,
      },
      {
        OPENAI_OAUTH_PATCHES: "1",
        OPENAI_OAUTH_BACKOFF: "0",
        OPENAI_OAUTH_ROTATION_EXCLUSION_MS: "0",
      },
      {
        OPENAI_OAUTH_PATCHES: "0",
        OPENAI_OAUTH_BACKOFF: "1",
        OPENAI_OAUTH_ROTATION_EXCLUSION_MS: "0",
      },
      {
        OPENAI_OAUTH_PATCHES: undefined,
        OPENAI_OAUTH_BACKOFF: "1",
        OPENAI_OAUTH_ROTATION_EXCLUSION_MS: "1",
      },
    ] as const;

    for (const values of overrides) {
      await withEnv(values, async () => {
        const gate = makeGate();
        const { port, activated } = makePort(["a", "b", "c"], "a");
        assert.deepEqual(
          await rotateDetailed(failureAt(t), port, gate, () => t),
          { outcome: "activated", from: 1, to: 2, verified: 2 },
        );
        assert.deepEqual(activated, ["b"]);
        // No multiplier, no jitter and no configured window: the base stays.
        assert.equal(gate.excludedUntil.get("a"), t + EXCLUSION_MS);
      });
    }
  });

  test("leaves the gate unchanged when the rotation is rejected", async () => {
    await withEnv(MASTER_ONLY, async () => {
      const t = 10_000;

      // An active cooldown rejects the rotation before any commit.
      const cooling = makeGate();
      cooling.cooldownUntil = t + SWITCH_COOLDOWN_MS;
      const coolingBefore = snapshot(cooling);
      const coolingPort = makePort(["a", "b", "c"], "a");
      assert.deepEqual(
        await rotateDetailed(failureAt(t), coolingPort.port, cooling, () => t),
        { outcome: "cooldown" },
      );
      assert.deepEqual(snapshot(cooling), coolingBefore);
      assert.deepEqual(coolingPort.activated, []);

      // An expired failure snapshot is rejected without recording anything.
      const stale = makeGate();
      const staleBefore = snapshot(stale);
      const stalePort = makePort(["a", "b", "c"], "a");
      assert.deepEqual(
        await rotateDetailed(
          failureAt(t - SNAPSHOT_TTL_MS - 1),
          stalePort.port,
          stale,
          () => t,
        ),
        { outcome: "stale" },
      );
      assert.deepEqual(snapshot(stale), staleBefore);
      assert.deepEqual(stalePort.activated, []);

      // With every successor excluded the rotation has no candidate, and the
      // open windows are preserved for the next attempt.
      const blocked = makeGate();
      blocked.excludedUntil.set("b", t + 1_000);
      blocked.excludedUntil.set("c", t + 1_000);
      const blockedBefore = snapshot(blocked);
      const blockedPort = makePort(["a", "b", "c"], "a");
      assert.deepEqual(
        await rotateDetailed(failureAt(t), blockedPort.port, blocked, () => t),
        { outcome: "unavailable", from: 1 },
      );
      assert.deepEqual(snapshot(blocked), blockedBefore);
      assert.deepEqual(blockedPort.activated, []);
    });
  });

  test("keeps a live chain's earlier expiries and gives each newly failed profile its own fixed window", async () => {
    await withEnv(MASTER_ONLY, async () => {
      const t = 10_000;

      // A live consecutive chain reported from the observed credential: the
      // walk skips both open windows. The short chain deadline no longer caps
      // any expiry, so both earlier windows survive untouched, and the freshly
      // activated successor is not recorded as failed.
      const chained = makeGate();
      chained.chainExpiresAt = t + CHAIN_TTL_MS;
      chained.lastActivatedID = "a";
      const earlierA = t + 1_000;
      const earlierB = t + 2_000;
      chained.excludedUntil.set("a", earlierA);
      chained.excludedUntil.set("b", earlierB);
      const chainPort = makePort(["a", "b", "c"], "a");
      assert.deepEqual(
        await rotateDetailed(failureAt(t), chainPort.port, chained, () => t),
        { outcome: "activated", from: 1, to: 3, verified: 3 },
      );
      assert.deepEqual(chainPort.activated, ["c"]);
      assert.deepEqual(
        [...chained.excludedUntil.entries()],
        [
          ["a", earlierA],
          ["b", earlierB],
        ],
      );
      assert.equal(chained.excludedUntil.size, 2);
      assert.equal(chained.excludedUntil.get("c"), undefined);
      assert.equal(chained.chainExpiresAt, t + CHAIN_TTL_MS);

      // A profile that newly fails inside a live chain gets the whole fixed 30
      // minute window from its own failure instant, not the short chain
      // deadline; the earlier windows are still neither extended nor shortened.
      const fresh = makeGate();
      fresh.chainExpiresAt = t + CHAIN_TTL_MS;
      fresh.lastActivatedID = "c";
      fresh.excludedUntil.set("a", earlierA);
      fresh.excludedUntil.set("b", earlierB);
      const freshPort = makePort(["a", "b", "c", "d"], "c");
      assert.deepEqual(
        await rotateDetailed(failureOn("c", t), freshPort.port, fresh, () => t),
        { outcome: "activated", from: 3, to: 4, verified: 4 },
      );
      assert.deepEqual(freshPort.activated, ["d"]);
      assert.deepEqual(
        [...fresh.excludedUntil.entries()],
        [
          ["a", earlierA],
          ["b", earlierB],
          ["c", t + EXCLUSION_MS],
        ],
      );
      assert.equal(fresh.excludedUntil.size, 3);
      assert.equal(fresh.chainExpiresAt, t + CHAIN_TTL_MS);

      // Without chain metadata only the observed credential is recorded, with
      // the same fixed 30 minute window.
      const ordinary = makeGate();
      const ordinaryPort = makePort(["a", "b", "c"], "a");
      assert.deepEqual(
        await rotateDetailed(failureAt(t), ordinaryPort.port, ordinary, () => t),
        { outcome: "activated", from: 1, to: 2, verified: 2 },
      );
      assert.deepEqual(ordinaryPort.activated, ["b"]);
      assert.deepEqual(
        [...ordinary.excludedUntil.entries()],
        [["a", t + EXCLUSION_MS]],
      );
    });
  });
});