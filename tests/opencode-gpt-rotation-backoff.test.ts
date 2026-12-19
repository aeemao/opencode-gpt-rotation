import test, { describe } from "node:test";
import assert from "node:assert/strict";

import {
  BACKOFF_CAP_MS,
  EXCLUSION_MS,
  exclusionWindow,
  liveBlocked,
  resetChain,
  rotate,
  rotateDetailed,
} from "../plugins/opencode-gpt-rotation/policy.ts";
import type {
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

function failureAt(t: number, overrides: Partial<Failure> = {}): Failure {
  return {
    providerID: "openai",
    type: "provider.chatgpt-limit",
    observedCredentialID: "a",
    observedEpoch: 0,
    observedAt: t,
    ...overrides,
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

/**
 * The backoff jitter documented on `exclusionWindow`: at most 15% of the
 * window, so every expected value below is derived from it.
 */
const JITTER_RATIO = 0.15;

/** Largest jitter a window of `size` ms can carry. */
function jitterBound(size: number): number {
  return Math.floor(size * JITTER_RATIO);
}

// `OPENAI_OAUTH_BACKOFF` defaults to on, so it must be `'0'` to be off. Every
// block lists all env keys the test depends on, so an ambient value from the
// caller's shell cannot leak in.
const PATCHES_OFF = {
  OPENAI_OAUTH_PATCHES: "0",
  OPENAI_OAUTH_BACKOFF: "0",
  OPENAI_OAUTH_WIN32_STORAGE: "0",
} as const;
const PATCHES_ON = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_BACKOFF: "0",
  OPENAI_OAUTH_WIN32_STORAGE: "0",
  OPENAI_OAUTH_ROTATION_EXCLUSION_MS: undefined,
} as const;
const BACKOFF_ON = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_BACKOFF: "1",
  OPENAI_OAUTH_WIN32_STORAGE: "0",
  OPENAI_OAUTH_ROTATION_EXCLUSION_MS: undefined,
} as const;

describe("exclusion window backoff", () => {
  test("writes the base window first and never extends an earlier expiry", async () => {
    await withEnv(PATCHES_ON, async () => {
      const t = 10_000;
      // Derive the expectation from the configured base, not a copy of it.
      const base = rotationExclusionBaseMS();
      const gate = makeGate();
      const { port, activated } = makePort(["a", "b", "c"], "a");
      assert.deepEqual(
        await rotateDetailed(failureAt(t), port, gate, () => t),
        { outcome: "activated", from: 1, to: 2, verified: 2 },
      );
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.excludedUntil.get("a"), t + base);

      // A second commit for the same id keeps the earliest expiry.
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

      // The override is wired: a zero base excludes nothing at all.
      await withEnv(
        { ...PATCHES_ON, OPENAI_OAUTH_ROTATION_EXCLUSION_MS: "0" },
        async () => {
          const zero = makeGate();
          const zeroPort = makePort(["a", "b", "c"], "a");
          assert.deepEqual(
            await rotateDetailed(failureAt(t), zeroPort.port, zero, () => t),
            { outcome: "activated", from: 1, to: 2, verified: 2 },
          );
          const committed = zero.excludedUntil.get("a");
          assert.equal(committed === undefined || committed <= t, true);
        },
      );
    });
  });

  test("doubles the window per failure and caps it at the backoff ceiling", async () => {
    await withEnv(BACKOFF_ON, () => {
      const gate = makeGate();
      const first = exclusionWindow(gate, "a", EXCLUSION_MS);
      const second = exclusionWindow(gate, "a", EXCLUSION_MS);
      const third = exclusionWindow(gate, "a", EXCLUSION_MS);
      const fourth = exclusionWindow(gate, "a", EXCLUSION_MS);

      const windows = [
        [first, EXCLUSION_MS],
        [second, 2 * EXCLUSION_MS],
        [third, 4 * EXCLUSION_MS],
        [fourth, 4 * EXCLUSION_MS],
      ] as const;
      for (const [value, window] of windows) {
        assert.ok(value >= window && value <= window + jitterBound(window));
      }
      assert.equal(gate.failureCounts?.get("a"), 4);

      // The production base never reaches the ceiling on its own: the cap is
      // proven with a larger base, where the uncapped 4x would overshoot.
      assert.equal(4 * EXCLUSION_MS < BACKOFF_CAP_MS, true);
      const bigBase = BACKOFF_CAP_MS / 3;
      assert.equal(4 * bigBase > BACKOFF_CAP_MS, true);
      exclusionWindow(gate, "cap", bigBase);
      exclusionWindow(gate, "cap", bigBase);
      // Third failure doubles to 4x, which overshoots the ceiling, so both this
      // window and the next one must be clamped to BACKOFF_CAP_MS.
      const atCap = exclusionWindow(gate, "cap", bigBase);
      const beyond = exclusionWindow(gate, "cap", bigBase);
      const capBound = jitterBound(BACKOFF_CAP_MS);
      for (const value of [atCap, beyond]) {
        assert.ok(value >= BACKOFF_CAP_MS && value <= BACKOFF_CAP_MS + capBound);
      }
    });
  });

  test("keeps the jitter deterministic and within 15% of the window", async () => {
    await withEnv(BACKOFF_ON, async () => {
      const left = exclusionWindow(makeGate(), "a", EXCLUSION_MS);
      const right = exclusionWindow(makeGate(), "a", EXCLUSION_MS);
      assert.equal(left, right);
      assert.equal(left - EXCLUSION_MS <= jitterBound(EXCLUSION_MS), true);
      assert.equal(left - EXCLUSION_MS >= 0, true);

      // A commit through the rotation path uses the same computation.
      const t = 10_000;
      const base = rotationExclusionBaseMS();
      const gate = makeGate();
      const { port } = makePort(["a", "b", "c"], "a");
      await rotateDetailed(failureAt(t), port, gate, () => t);
      const expiry = gate.excludedUntil.get("a");
      assert.ok(expiry !== undefined);
      assert.equal(expiry >= t + base, true);
      assert.equal(expiry <= t + base + jitterBound(base), true);
    });
  });

  test("keeps the plain base window while the backoff patch is off", async () => {
    await withEnv(PATCHES_ON, () => {
      const gate = makeGate();
      assert.equal(exclusionWindow(gate, "a", EXCLUSION_MS), EXCLUSION_MS);
      assert.equal(exclusionWindow(gate, "a", EXCLUSION_MS), EXCLUSION_MS);
      assert.equal(gate.failureCounts?.size, 0);
    });
    await withEnv(
      { ...PATCHES_OFF, OPENAI_OAUTH_BACKOFF: "1" },
      () => {
        assert.equal(exclusionWindow(makeGate(), "a", EXCLUSION_MS), EXCLUSION_MS);
      },
    );
  });
});

describe("hard blocks", () => {
  test("reports a blocked id before expiry and prunes it afterwards", () => {
    const gate = makeGate();
    gate.blockedUntil = new Map([
      ["a", 1_000],
      ["b", 500],
    ]);
    assert.deepEqual([...liveBlocked(gate, 500)], ["a"]);
    assert.equal(gate.blockedUntil.has("b"), false);
    assert.equal(gate.blockedUntil.has("a"), true);

    assert.equal(liveBlocked(gate, 1_000).size, 0);
    assert.equal(gate.blockedUntil.size, 0);
  });

  test("skips a blocked credential while choosing a successor", async () => {
    await withEnv(PATCHES_ON, async () => {
      const t = 10_000;
      const gate = makeGate();
      gate.blockedUntil = new Map([["b", t + 60_000]]);
      const { port, activated } = makePort(["a", "b", "c"], "a");
      assert.equal(await rotate(failureAt(t), port, gate, () => t), "activated");
      assert.deepEqual(activated, ["c"]);
      assert.equal(gate.blockedUntil.get("b"), t + 60_000);
    });
  });

  test("keeps the exclusions, the blocks and the counters across a chain reset", () => {
    const gate = makeGate();
    gate.excludedUntil.set("a", 1_000);
    gate.blockedUntil = new Map([["a", 2_000]]);
    gate.failureCounts = new Map([["a", 3]]);
    resetChain(gate);
    assert.equal(gate.excludedUntil.get("a"), 1_000);
    assert.equal(gate.blockedUntil.get("a"), 2_000);
    assert.equal(gate.failureCounts.get("a"), 3);
  });
});
