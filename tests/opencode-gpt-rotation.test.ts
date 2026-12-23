import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import {
  CHAIN_TTL_MS,
  CODEX_POOL_ID,
  EXCLUSION_MS,
  SNAPSHOT_TTL_MS,
  SWITCH_COOLDOWN_MS,
  asProfile,
  invalidate,
  isExplicitQuota,
  resetChain,
  rotate,
  rotateDetailed,
  selectNext,
} from "../plugins/opencode-gpt-rotation/policy.ts";
import type {
  Failure,
  Gate,
  Port,
} from "../plugins/opencode-gpt-rotation/policy.ts";
import {
  GOAL_SETTLE_MS,
  RECOVERY_TEXT,
  RECOVERY_TIMEOUT_MS,
  buildRecoveryAdmission,
  recoveryKey,
} from "../plugins/opencode-gpt-rotation/continuation.ts";
import type { RecoveryCandidate } from "../plugins/opencode-gpt-rotation/continuation.ts";
import {
  patchesEnabled,
  syntheticUserEnabled,
} from "../plugins/opencode-gpt-rotation/flags.ts";
import { dataDirectory } from "../plugins/opencode-gpt-rotation/paths.ts";
import { classifyFailure } from "../plugins/opencode-gpt-rotation/failure.ts";

// The adapter (index.ts) imports the OpenCode 2 plugin SDK, which is not
// installed in this offline workspace. Stub only that specifier so the
// adapter's own setup(ctx) logic can be exercised with a fake host.
const STUB_URL = "stub:opencode-plugin";
const STUB_SOURCE = `
const generic = new Proxy(function () {}, {
  get: () => generic,
  apply: () => generic,
});
export const Plugin = { define: (plugin) => plugin };
export const Connection = generic;
export const Credential = generic;
export const Integration = generic;
export const Model = generic;
export const Provider = generic;
export const Agent = generic;
export const Command = generic;
export const Location = generic;
export const Mcp = generic;
export const PersistentPty = generic;
export const Reference = generic;
export const Rpc = generic;
export const Skill = generic;
export const Vcs = generic;
export const WebSearch = generic;
export const Worktree = generic;
export default { define: (plugin) => plugin };
`;

// Stub the adapter's ./reporting.ts side channel so the tests never touch the
// filesystem, notifications or real credentials, and can inject collector
// behaviour (including rejections) through a global hook.
const REPORTING_STUB_URL = "stub:reporting";
const REPORTING_STUB_SOURCE = `
const LOADED_KEY = Symbol.for("opencode-gpt-rotation.test.loaded");
const loaded = globalThis[LOADED_KEY] || (globalThis[LOADED_KEY] = []);
loaded.push("reporting");
const COLLECTOR_KEY = Symbol.for("opencode-gpt-rotation.test.collect");
async function deliver(event) {
  const collect = globalThis[COLLECTOR_KEY];
  if (typeof collect === "function") await collect(event);
}
export function formatEvidence() { return ""; }
export function createReporter() { return async (event) => deliver(event); }
export function localReporter() { return async (event) => deliver(event); }
export default { formatEvidence, createReporter, localReporter };
`;
// Stub the adapter's ./usage.ts observer so adapter tests never touch the
// filesystem and can inject collector behaviour through a global hook. With
// no collector installed every method is a no-op.
const USAGE_STUB_URL = "stub:usage";
const USAGE_STUB_SOURCE = `
const LOADED_KEY = Symbol.for("opencode-gpt-rotation.test.loaded");
const loaded = globalThis[LOADED_KEY] || (globalThis[LOADED_KEY] = []);
loaded.push("usage");
const COLLECTOR_KEY = Symbol.for("opencode-gpt-rotation.test.usage");
const NUMBERS_KEY = Symbol.for("opencode-gpt-rotation.test.numbers");
function report(method, args) {
  const collect = globalThis[COLLECTOR_KEY];
  if (typeof collect === "function") collect({ method, args });
}
function makeUsage() {
  let attempts = 0;
  return {
    inventory(ids, active) {
      report("inventory", [Array.isArray(ids) ? [...ids] : ids, active]);
    },
    profileNumbers(ids) {
      report("profileNumbers", [Array.isArray(ids) ? [...ids] : ids]);
      const lookup = globalThis[NUMBERS_KEY];
      if (typeof lookup !== "function") return undefined;
      return lookup(ids);
    },
    terminal(sessionID, assistantMessageID, credentialID, failed, tokens) {
      report("terminal", [sessionID, assistantMessageID, credentialID, failed, tokens]);
    },
    switched(credentialID) {
      report("switched", [credentialID]);
    },
    beginAuto(from, to) {
      attempts += 1;
      report("beginAuto", [from, to]);
      return attempts;
    },
    finishAuto(attempt, verified) {
      report("finishAuto", [attempt, verified]);
    },
    async flush() {
      report("flush", []);
    },
  };
}
export function createUsage() { return makeUsage(); }
export function localUsage() { return makeUsage(); }
export function createUsageObserver() { return makeUsage(); }
export function localUsageObserver() { return makeUsage(); }
export default Object.assign(() => makeUsage(), {
  createUsage,
  localUsage,
  createUsageObserver,
  localUsageObserver,
});
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "@opencode/plugin" ||
      specifier === "@opencode-ai/plugin" ||
      specifier.startsWith("@opencode/plugin/") ||
      specifier.startsWith("@opencode-ai/plugin/v2/promise")
    ) {
      return { url: STUB_URL, shortCircuit: true };
    }
    // The adapter may be loaded more than once in this realm with a distinct
    // instance query string, so the side-channel stubs are matched on the path
    // alone and keep covering every instance.
    if (
      specifier === "./reporting.ts" &&
      typeof context.parentURL === "string" &&
      context.parentURL
        .split("?")[0]
        .endsWith("/plugins/opencode-gpt-rotation/index.ts")
    ) {
      return { url: REPORTING_STUB_URL, shortCircuit: true };
    }
    if (
      specifier === "./usage.ts" &&
      typeof context.parentURL === "string" &&
      context.parentURL
        .split("?")[0]
        .endsWith("/plugins/opencode-gpt-rotation/index.ts")
    ) {
      return { url: USAGE_STUB_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === STUB_URL) {
      return { format: "module", source: STUB_SOURCE, shortCircuit: true };
    }
    if (url === REPORTING_STUB_URL) {
      return {
        format: "module",
        source: REPORTING_STUB_SOURCE,
        shortCircuit: true,
      };
    }
    if (url === USAGE_STUB_URL) {
      return { format: "module", source: USAGE_STUB_SOURCE, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const OAUTH_IDS = ["a", "b", "c", "d", "e", "f"] as const;

const connectionFor = (id: string) => ({
  type: "credential",
  id,
  label: id.toUpperCase(),
  method: "oauth",
});

const connectionsFor = (ids: readonly string[] = OAUTH_IDS): unknown[] =>
  ids.map((id) => connectionFor(id));

// Ten synthetic OAuth credentials. The usage observer keeps one stable number
// per credential id, so `PROFILE_NUMBERS` is deliberately the reverse of
// credential id order: a lexical walk and a numbered walk must disagree, or the
// fixtures below would not prove which order the rotation actually used.
const NUMBERED_IDS = [
  "cred-ia",
  "cred-hb",
  "cred-gc",
  "cred-fd",
  "cred-ee",
  "cred-df",
  "cred-cg",
  "cred-bh",
  "cred-ai",
  "cred-0j",
] as const;

const PROFILE_NUMBERS: ReadonlyMap<string, number> = new Map(
  NUMBERED_IDS.map((id, index) => [id, index + 1]),
);

function idForNumber(number: number): string {
  const id = NUMBERED_IDS[number - 1];
  assert.ok(id !== undefined, `expected a credential for profile #${number}`);
  return id;
}

// The provider lists connections with the activated credential first, so the
// API order is a rotation of the number order: here profile #7 is active and
// the naive inventory-order walk trades #7 with #10 forever.
const API_ORDER_NUMBERS = [7, 10, 1, 2, 3, 4, 5, 6, 8, 9] as const;

const apiOrderIDs = (): string[] => API_ORDER_NUMBERS.map(idForNumber);

const apiOrderConnections = (): unknown[] =>
  apiOrderIDs().map((id) => connectionFor(id));

const stableNumbers = (
  ids: readonly string[],
): readonly (number | undefined)[] => ids.map((id) => PROFILE_NUMBERS.get(id));

const makeGate = (): Gate => ({
  busy: false,
  epoch: 0,
  cooldownUntil: 0,
  excludedUntil: new Map(),
});

// Run a test body with an exact set of environment variables, restoring every
// touched key afterwards. Tests that opt into a patch must opt back out so a
// later case still sees the Desktop defaults.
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

function makePort(
  connections: readonly unknown[],
  initialActive: string | undefined,
  options: {
    failActivate?: boolean;
    profileNumbers?: Port["profileNumbers"];
    moveActivatedToFront?: boolean;
  } = {},
) {
  const activated: string[] = [];
  const numbersCalls: Array<readonly string[]> = [];
  const idOf = (value: unknown): unknown =>
    (value as { id?: unknown } | null)?.id;
  let activeID = initialActive;
  let listing: unknown[] = [...connections];
  const port: Port = {
    async active() {
      return listing.find((c) => idOf(c) === activeID);
    },
    async connections() {
      return listing;
    },
    async activate(credentialID: string) {
      activated.push(credentialID);
      if (options.failActivate) throw new Error("activate failed");
      activeID = credentialID;
      if (options.moveActivatedToFront) {
        // The provider returns the activated credential first on the next read.
        listing = [
          ...listing.filter((c) => idOf(c) === credentialID),
          ...listing.filter((c) => idOf(c) !== credentialID),
        ];
      }
    },
  };
  if (options.profileNumbers !== undefined) {
    const lookup = options.profileNumbers;
    port.profileNumbers = (ids: readonly string[]) => {
      numbersCalls.push([...ids]);
      return lookup(ids);
    };
  }
  return {
    port,
    activated,
    numbersCalls,
    setActive: (id: string | undefined) => {
      activeID = id;
    },
    setConnections: (next: readonly unknown[]) => {
      listing = [...next];
    },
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

describe("policy", () => {
  test("exports the documented timing constants", () => {
    assert.equal(SNAPSHOT_TTL_MS, 120_000);
    assert.equal(SWITCH_COOLDOWN_MS, 60_000);
    assert.equal(EXCLUSION_MS, 1_800_000);
    assert.equal(CHAIN_TTL_MS, SNAPSHOT_TTL_MS);
    assert.equal(RECOVERY_TIMEOUT_MS, 5_000);
    assert.equal(GOAL_SETTLE_MS, 500);
  });

  test("keeps the master switch and synthetic user patch off by default", async () => {
    await withEnv(
      {
        OPENAI_OAUTH_PATCHES: undefined,
        OPENAI_OAUTH_SYNTHETIC_USER: undefined,
      },
      () => {
        assert.equal(patchesEnabled(), false);
        assert.equal(syntheticUserEnabled(), false);
      },
    );
  });

  test("bounds an opt-in continuation timeout at five seconds by default and thirty seconds at most", () => {
    const moduleURL = new URL(
      "../plugins/opencode-gpt-rotation/continuation.ts",
      import.meta.url,
    ).href;
    const script = `const m = await import(${JSON.stringify(moduleURL)}); process.stdout.write(String(m.RECOVERY_TIMEOUT_MS));`;
    const clean: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(clean)) {
      if (key.startsWith("OPENAI_OAUTH_")) delete clean[key];
    }
    const readTimeout = (overrides: NodeJS.ProcessEnv): number => {
      const output = execFileSync(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script],
        { env: { ...clean, ...overrides }, encoding: "utf8" },
      );
      return Number(output.trim());
    };

    assert.equal(readTimeout({}), 5_000);
    assert.equal(
      readTimeout({
        OPENAI_OAUTH_PATCHES: "1",
        OPENAI_OAUTH_RECOVERY_TIMEOUT_MS: "7000",
      }),
      7_000,
    );
    assert.equal(
      readTimeout({
        OPENAI_OAUTH_PATCHES: "1",
        OPENAI_OAUTH_RECOVERY_TIMEOUT_MS: "999999",
      }),
      30_000,
    );
  });

  describe("asProfile", () => {
    test("accepts a statusless oauth credential", () => {
      assert.deepEqual(
        asProfile({
          type: "credential",
          id: "a",
          label: "A",
          method: "oauth",
        }),
        { type: "credential", id: "a", method: "oauth" },
      );
    });

    test("rejects non-credential, non-oauth and needs_auth entries", () => {
      const rejected: unknown[] = [
        { type: "env", name: "OPENAI_API_KEY" },
        { type: "credential", id: "k", label: "K", method: "key" },
        { type: "credential", id: "x", label: "X", method: "external" },
        { type: "credential", id: "n", label: "N", method: "oauth", status: "needs_auth" },
        {
          type: "credential",
          id: "n",
          label: "N",
          method: "oauth",
          status: { status: "needs_auth", message: "Sign in again" },
        },
      ];
      for (const value of rejected) {
        assert.equal(asProfile(value), undefined);
      }
    });

    test("rejects malformed values and env placeholder ids", () => {
      const malformed: unknown[] = [
        null,
        undefined,
        "credential",
        42,
        [],
        {},
        { type: "credential", method: "oauth" },
        { type: "credential", id: "a" },
        { type: "credential", id: 7, method: "oauth" },
        { type: "credential", id: "", method: "oauth" },
        { type: "credential", id: "   ", method: "oauth" },
        { type: "credential", id: "${OPENAI_API_KEY}", method: "oauth" },
        { type: "credential", id: "$OPENAI_API_KEY", method: "oauth" },
        { type: "credential", id: "env:OPENAI_API_KEY", method: "oauth" },
      ];
      for (const value of malformed) {
        assert.equal(asProfile(value), undefined);
      }
    });
  });

  describe("isExplicitQuota", () => {
    test("accepts only exact openai chatgpt quota error types", () => {
      assert.equal(
        isExplicitQuota(failureAt(0, { type: "provider.chatgpt-limit" })),
        true,
      );
      assert.equal(
        isExplicitQuota(
          failureAt(0, { type: "provider.chatgpt-workspace-limit" }),
        ),
        true,
      );
    });

    test("rejects other providers, inexact types and generic/transient errors", () => {
      const rejected: Failure[] = [
        failureAt(0, { providerID: "anthropic", type: "provider.chatgpt-limit" }),
        failureAt(0, {
          providerID: "openai-compatible",
          type: "provider.chatgpt-limit",
        }),
        failureAt(0, { providerID: "OPENAI", type: "provider.chatgpt-limit" }),
        failureAt(0, { type: "usage_limit_reached" }),
        failureAt(0, { type: "provider.chatgpt-limit " }),
        failureAt(0, { type: "provider.chatgpt-limit-extra" }),
        failureAt(0, { type: "prefix.provider.chatgpt-limit" }),
        failureAt(0, { type: "provider.chatgpt-workspace-limit-extra" }),
        failureAt(0, { type: "rate_limit_exceeded" }),
        failureAt(0, { type: "provider.rate-limit" }),
        failureAt(0, { type: "provider.auth" }),
        failureAt(0, { type: "provider.auth-revoked" }),
        failureAt(0, { type: "api_error" }),
        failureAt(0, { type: "" }),
      ];
      for (const failure of rejected) {
        assert.equal(isExplicitQuota(failure), false);
      }
    });
  });

  describe("selectNext", () => {
    test("walks six statusless oauth profiles in order and wraps", () => {
      const connections = connectionsFor();
      const visited: string[] = [];
      let current = "a";
      for (let i = 0; i < 6; i++) {
        const next = selectNext(current, connections, new Set());
        assert.ok(next, `expected a candidate after ${current}`);
        visited.push(next.id);
        current = next.id;
      }
      assert.deepEqual(visited, ["b", "c", "d", "e", "f", "a"]);
    });

    test("returns the next oauth credential as a normalized profile", () => {
      assert.deepEqual(
        selectNext("a", connectionsFor(["a", "b"]), new Set()),
        { type: "credential", id: "b", method: "oauth" },
      );
    });

    test("skips non-oauth and needs_auth entries", () => {
      const mixed = [
        connectionFor("a"),
        { type: "env", name: "OPENAI_API_KEY" },
        { type: "credential", id: "key", label: "KEY", method: "key" },
        {
          type: "credential",
          id: "reauth",
          label: "R",
          method: "oauth",
          status: { status: "needs_auth", message: "Sign in" },
        },
        connectionFor("b"),
        connectionFor("c"),
      ];
      assert.equal(selectNext("a", mixed, new Set())?.id, "b");
      assert.equal(selectNext("b", mixed, new Set())?.id, "c");
    });

    test("rejects an inventory with duplicate oauth ids", () => {
      assert.equal(
        selectNext("a", connectionsFor(["a", "b", "b", "c"]), new Set()),
        undefined,
      );
      assert.equal(
        selectNext("a", connectionsFor(["a", "a", "b"]), new Set()),
        undefined,
      );
    });

    test("returns undefined when the current id is absent from the inventory", () => {
      assert.equal(
        selectNext("missing", connectionsFor(["a", "b"]), new Set()),
        undefined,
      );
    });

    test("skips excluded credentials while wrapping", () => {
      const connections = connectionsFor(["a", "b", "c"]);
      assert.equal(selectNext("a", connections, new Set(["b"]))?.id, "c");
      assert.equal(selectNext("c", connections, new Set(["a"]))?.id, "b");
    });

    test("returns undefined when no eligible credential remains", () => {
      assert.equal(
        selectNext("a", connectionsFor(["a", "b", "c"]), new Set(["b", "c"])),
        undefined,
      );
      assert.equal(
        selectNext("a", [connectionFor("a"), connectionFor("a")], new Set()),
        undefined,
      );
      assert.equal(selectNext("a", [], new Set()), undefined);
    });
  });

  describe("invalidate", () => {
    test("increments gate.epoch without disturbing other fields", () => {
      const gate = makeGate();
      const excluded = gate.excludedUntil;
      invalidate(gate);
      invalidate(gate);
      assert.equal(gate.epoch, 2);
      assert.equal(gate.busy, false);
      assert.equal(gate.cooldownUntil, 0);
      assert.equal(gate.excludedUntil, excluded);
    });
  });

  describe("rotate", () => {
    test("ignores failures that are not explicit openai quota failures", async () => {
      const t = 5_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(), "a");
      assert.equal(
        await rotate(failureAt(t, { providerID: "anthropic" }), port, gate, () => t),
        "ignored",
      );
      assert.equal(
        await rotate(failureAt(t, { type: "rate_limit_exceeded" }), port, gate, () => t),
        "ignored",
      );
      assert.equal(
        await rotate(failureAt(t, { type: "usage_limit_reached" }), port, gate, () => t),
        "ignored",
      );
      assert.deepEqual(activated, []);
      assert.equal(gate.busy, false);
    });

    test("returns busy when a rotation is already in progress", async () => {
      const t = 5_000;
      const gate = makeGate();
      gate.busy = true;
      const { port, activated } = makePort(connectionsFor(), "a");
      const outcome = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(outcome, "busy");
      assert.deepEqual(activated, []);
      assert.equal(gate.busy, true);
    });

    test("activates the next oauth credential for a fresh observation", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(), "a");
      const outcome = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(outcome, "activated");
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.busy, false);
      assert.equal(gate.epoch, 1);
    });

    test("records switch cooldown, credential exclusion and lastActivatedID on activation", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port } = makePort(connectionsFor(), "a");
      await rotate(failureAt(t), port, gate, () => t);
      assert.equal(gate.cooldownUntil, t + SWITCH_COOLDOWN_MS);
      assert.equal(gate.excludedUntil.get("a"), t + EXCLUSION_MS);
      assert.equal(gate.lastActivatedID, "b");
    });

    test("chains rapid failures on the newly activated profile through every remaining candidate", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(
        connectionsFor(["a", "b", "c", "d", "e"]),
        "a",
      );

      assert.deepEqual(
        await rotateDetailed(failureAt(t), port, gate, () => t),
        { outcome: "activated", from: 1, to: 2, verified: 2 },
      );
      assert.deepEqual(
        await rotateDetailed(
          failureAt(t + 1, {
            observedCredentialID: "b",
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => t + 1,
        ),
        { outcome: "activated", from: 2, to: 3, verified: 3 },
      );
      assert.deepEqual(
        await rotateDetailed(
          failureAt(t + 2, {
            observedCredentialID: "c",
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => t + 2,
        ),
        { outcome: "activated", from: 3, to: 4, verified: 4 },
      );
      assert.deepEqual(
        await rotateDetailed(
          failureAt(t + 3, {
            observedCredentialID: "d",
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => t + 3,
        ),
        { outcome: "activated", from: 4, to: 5, verified: 5 },
      );

      assert.deepEqual(activated, ["b", "c", "d", "e"]);
      assert.equal(gate.lastActivatedID, "e");
      assert.deepEqual([...gate.excludedUntil.keys()].sort(), [
        "a",
        "b",
        "c",
        "d",
      ]);
      assert.equal(gate.cooldownUntil, t + 3 + SWITCH_COOLDOWN_MS);
    });

    test("stops chaining with no activation when every candidate is excluded", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");

      assert.equal(await rotate(failureAt(t), port, gate, () => t), "activated");
      const detail = await rotateDetailed(
        failureAt(t + 1, {
          observedCredentialID: "b",
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t + 1,
      );
      assert.equal(detail.outcome, "unavailable");
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.lastActivatedID, "b");
      assert.equal(gate.cooldownUntil, t + SWITCH_COOLDOWN_MS);
    });

    test("cooldown still blocks a rapid switch where the observed profile is not lastActivatedID", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated, setActive } = makePort(
        connectionsFor(["a", "b", "c"]),
        "a",
      );

      assert.equal(await rotate(failureAt(t), port, gate, () => t), "activated");
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.lastActivatedID, "b");

      setActive("c");
      const manual = await rotate(
        failureAt(t + 1, {
          observedCredentialID: "c",
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t + 1,
      );
      assert.equal(manual, "cooldown");
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.lastActivatedID, "b");

      setActive("a");
      const unrelated = await rotate(
        failureAt(t + 2, {
          observedCredentialID: "a",
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t + 2,
      );
      assert.equal(unrelated, "cooldown");
      assert.deepEqual(activated, ["b"]);
    });

    test("does not chain activations in a single rotation", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(), "a");
      await rotate(failureAt(t), port, gate, () => t);
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.busy, false);
      assert.equal(gate.excludedUntil.size, 1);
    });

    test("allows at most one concurrent activation", async () => {
      const t = 10_000;
      const gate = makeGate();
      const connections = connectionsFor();
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const activated: string[] = [];
      let activeID = "a";
      const port: Port = {
        async active() {
          return connections.find(
            (c) => (c as { id?: unknown } | null)?.id === activeID,
          );
        },
        async connections() {
          return connections;
        },
        async activate(credentialID: string) {
          activated.push(credentialID);
          await pending;
          activeID = credentialID;
        },
      };

      const first = rotate(failureAt(t), port, gate, () => t);
      const second = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(second, "busy");
      assert.equal(gate.busy, true);

      release();
      assert.equal(await first, "activated");
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.busy, false);
      assert.equal(gate.epoch, 1);
    });

    test("enforces switch cooldown and resumes exactly at expiry", async () => {
      const t = 10_000;
      const gate = makeGate();
      const connections = connectionsFor();
      const { port, activated } = makePort(connections, "a");
      gate.cooldownUntil = t + SWITCH_COOLDOWN_MS;

      assert.equal(
        await rotate(failureAt(t), port, gate, () => t),
        "cooldown",
      );
      assert.deepEqual(activated, []);

      const atExpiry = t + SWITCH_COOLDOWN_MS;
      assert.equal(
        await rotate(failureAt(atExpiry), port, gate, () => atExpiry),
        "activated",
      );
      assert.deepEqual(activated, ["b"]);
    });

    test("returns stale on epoch mismatch even when the active id matches (ABA)", async () => {
      const t = 10_000;
      const gate = makeGate();
      invalidate(gate);
      invalidate(gate);
      assert.equal(gate.epoch, 2);
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");
      const outcome = await rotate(
        failureAt(t, { observedCredentialID: "a", observedEpoch: 0 }),
        port,
        gate,
        () => t,
      );
      assert.equal(outcome, "stale");
      assert.deepEqual(activated, []);
      assert.equal(gate.busy, false);
    });

    test("returns stale when the active credential changed after the observation", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b", "c"]), "b");
      const outcome = await rotate(
        failureAt(t, { observedCredentialID: "a", observedEpoch: gate.epoch }),
        port,
        gate,
        () => t,
      );
      assert.equal(outcome, "stale");
      assert.deepEqual(activated, []);
    });

    test("returns unavailable when the active connection cannot be read", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b"]), undefined);
      const outcome = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(outcome, "unavailable");
      assert.deepEqual(activated, []);
      assert.equal(gate.busy, false);
      assert.equal(gate.epoch, 0);
    });

    test("returns unavailable when the observed credential is absent from the inventory", async () => {
      const t = 10_000;
      const gate = makeGate();
      const connections = [
        {
          type: "credential",
          id: "a",
          label: "A",
          method: "oauth",
          status: { status: "needs_auth", message: "Sign in" },
        },
        connectionFor("b"),
      ];
      const { port, activated } = makePort(connections, "a");
      const outcome = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(outcome, "unavailable");
      assert.deepEqual(activated, []);
    });

    test("returns unavailable for a duplicate oauth inventory", async () => {
      const t = 10_000;
      const gate = makeGate();
      const connections = connectionsFor(["a", "b", "b"]);
      const { port, activated } = makePort(connections, "a");
      const outcome = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(outcome, "unavailable");
      assert.deepEqual(activated, []);
      assert.equal(gate.busy, false);
    });

    test("enforces snapshot TTL at the boundary", async () => {
      const t = 200_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");

      assert.equal(
        await rotate(
          failureAt(t - SNAPSHOT_TTL_MS - 1),
          port,
          gate,
          () => t,
        ),
        "stale",
      );
      assert.deepEqual(activated, []);

      assert.equal(
        await rotate(failureAt(t - SNAPSHOT_TTL_MS), port, gate, () => t),
        "activated",
      );
      assert.deepEqual(activated, ["b"]);
    });

    test("rejects a future-dated observation", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");
      const outcome = await rotate(failureAt(t + 1), port, gate, () => t);
      assert.equal(outcome, "stale");
      assert.deepEqual(activated, []);
    });

    test("returns stale when the snapshot expires at the post-confirm freshness check", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");
      const times = [t, t, t, t + SNAPSHOT_TTL_MS + 1];
      let calls = 0;
      const clock = () => times[Math.min(calls++, times.length - 1)];
      const outcome = await rotate(failureAt(t), port, gate, clock);
      assert.equal(outcome, "stale");
      assert.deepEqual(activated, []);
      assert.equal(gate.busy, false);
      assert.equal(gate.epoch, 0);
    });

    test("accepts a snapshot exactly at the TTL at the post-confirm freshness check", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");
      const times = [t, t, t, t + SNAPSHOT_TTL_MS];
      let calls = 0;
      const clock = () => times[Math.min(calls++, times.length - 1)];
      const outcome = await rotate(failureAt(t), port, gate, clock);
      assert.equal(outcome, "activated");
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.epoch, 1);
    });

    test("returns stale when the gate is invalidated during confirmation", async () => {
      const t = 10_000;
      const gate = makeGate();
      const connections = connectionsFor(["a", "b"]);
      const activated: string[] = [];
      const port: Port = {
        async active() {
          return connections.find(
            (c) => (c as { id?: unknown } | null)?.id === "a",
          );
        },
        async connections() {
          invalidate(gate);
          return connections;
        },
        async activate(credentialID: string) {
          activated.push(credentialID);
        },
      };
      const outcome = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(outcome, "stale");
      assert.deepEqual(activated, []);
      assert.equal(gate.busy, false);
    });

    test("returns stale when the final active read crosses the snapshot TTL, then reselects on a fresh observation", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated, setActive } = makePort(
        connectionsFor(["a", "b", "c"]),
        "a",
      );
      let current = t;
      let reads = 0;
      const original = port.active.bind(port);
      port.active = async () => {
        reads += 1;
        const value = await original();
        if (reads === 2) current = t + SNAPSHOT_TTL_MS + 1;
        return value;
      };

      const stale = await rotate(failureAt(t), port, gate, () => current);
      assert.equal(stale, "stale");
      assert.deepEqual(activated, []);

      setActive("b");
      const fresh = await rotate(
        failureAt(current, {
          observedCredentialID: "b",
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => current,
      );
      assert.equal(fresh, "activated");
      assert.deepEqual(activated, ["c"]);
    });

    test("keeps other live exclusions when the chain is explicitly reset during the final active read", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(
        connectionsFor(["a", "b", "c"]),
        "a",
      );
      assert.equal(await rotate(failureAt(t), port, gate, () => t), "activated");
      assert.deepEqual(activated, ["b"]);

      let reads = 0;
      let armed = false;
      const original = port.active.bind(port);
      port.active = async () => {
        const value = await original();
        if (armed) {
          reads += 1;
          if (reads === 2) resetChain(gate);
        }
        return value;
      };
      armed = true;
      const at = t + 1;

      const outcome = await rotate(
        failureAt(at, {
          observedCredentialID: "b",
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => at,
      );
      assert.equal(outcome, "stale");
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.excludedUntil.size, 1);
      assert.equal(gate.excludedUntil.has("a"), true);
      assert.equal(gate.excludedUntil.has("b"), false);
      assert.equal(gate.chainExpiresAt, undefined);
    });

    test("treats an optional stepCredentialID mismatch as stale", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");
      const outcome = await rotate(
        failureAt(t, { stepCredentialID: "b", observedCredentialID: "a" }),
        port,
        gate,
        () => t,
      );
      assert.equal(outcome, "stale");
      assert.deepEqual(activated, []);
    });

    test("accepts a matching optional stepCredentialID", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");
      const outcome = await rotate(
        failureAt(t, { stepCredentialID: "a", observedCredentialID: "a" }),
        port,
        gate,
        () => t,
      );
      assert.equal(outcome, "activated");
      assert.deepEqual(activated, ["b"]);
    });

    test("returns unavailable when no eligible credential remains", async () => {
      const t = 10_000;
      const gate = makeGate();
      const connections = [
        connectionFor("a"),
        {
          type: "credential",
          id: "b",
          label: "B",
          method: "oauth",
          status: { status: "needs_auth", message: "Sign in" },
        },
      ];
      const { port, activated } = makePort(connections, "a");
      const outcome = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(outcome, "unavailable");
      assert.deepEqual(activated, []);
      assert.equal(gate.busy, false);
    });

    test("skips a credential until its fixed exclusion expires, even after the chain TTL", async () => {
      const t0 = 100_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b"]), "a");

      assert.equal(await rotate(failureAt(t0), port, gate, () => t0), "activated");
      assert.deepEqual(activated, ["b"]);

      const t1 = t0 + SWITCH_COOLDOWN_MS;
      assert.equal(
        await rotate(
          failureAt(t1, {
            observedCredentialID: "b",
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => t1,
        ),
        "unavailable",
      );
      assert.deepEqual(activated, ["b"]);

      const t2 = t0 + CHAIN_TTL_MS;
      assert.equal(
        await rotate(
          failureAt(t2, {
            observedCredentialID: "b",
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => t2,
        ),
        "unavailable",
      );
      assert.deepEqual(activated, ["b"]);

      const t3 = t0 + EXCLUSION_MS;
      assert.equal(
        await rotate(
          failureAt(t3, {
            observedCredentialID: "b",
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => t3,
        ),
        "activated",
      );
      assert.deepEqual(activated, ["b", "a"]);
    });

    test("releases the gate and applies cooldown even when activation fails", async () => {
      const t = 50_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b", "c"]), "a", {
        failActivate: true,
      });

      const outcome = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(outcome, "failed");
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.busy, false);
      assert.equal(gate.cooldownUntil, t + SWITCH_COOLDOWN_MS);
      assert.equal(gate.epoch, 1);
      assert.equal(gate.lastActivatedID, undefined);

      const retry = await rotate(
        failureAt(t + 1, {
          observedCredentialID: "a",
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t + 1,
      );
      assert.equal(retry, "cooldown");
      assert.deepEqual(activated, ["b"]);
    });

    test("failed chained activation does not set or retain lastActivatedID", async () => {
      const t = 50_000;
      const gate = makeGate();
      const connections = connectionsFor(["a", "b", "c"]);
      const activated: string[] = [];
      let activeID = "a";
      const port: Port = {
        async active() {
          return connections.find((c) => c.id === activeID);
        },
        async connections() {
          return connections;
        },
        async activate(credentialID: string) {
          activated.push(credentialID);
          if (credentialID === "c") throw new Error("activate failed");
          activeID = credentialID;
        },
      };

      assert.equal(await rotate(failureAt(t), port, gate, () => t), "activated");
      assert.equal(gate.lastActivatedID, "b");

      const failed = await rotate(
        failureAt(t + 1, {
          observedCredentialID: "b",
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t + 1,
      );
      assert.equal(failed, "failed");
      assert.deepEqual(activated, ["b", "c"]);
      assert.equal(gate.lastActivatedID, undefined);

      const retry = await rotate(
        failureAt(t + 2, {
          observedCredentialID: "b",
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t + 2,
      );
      assert.equal(retry, "cooldown");
      assert.deepEqual(activated, ["b", "c"]);
    });

    test("walks all ten profiles once, then reports unavailable at chain exhaustion", async () => {
      const t = 10_000;
      const gate = makeGate();
      const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
      const { port, activated } = makePort(connectionsFor(ids), "a");

      for (let index = 0; index < ids.length - 1; index += 1) {
        const at = t + index;
        const detail = await rotateDetailed(
          failureAt(at, {
            observedCredentialID: ids[index],
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => at,
        );
        assert.deepEqual(detail, {
          outcome: "activated",
          from: index + 1,
          to: index + 2,
          verified: index + 2,
        });
      }

      assert.deepEqual(activated, [
        "b",
        "c",
        "d",
        "e",
        "f",
        "g",
        "h",
        "i",
        "j",
      ]);
      assert.equal(gate.excludedUntil.size, ids.length - 1);

      const lastAt = t + ids.length - 1;
      const exhausted = await rotateDetailed(
        failureAt(lastAt, {
          observedCredentialID: "j",
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => lastAt,
      );
      assert.deepEqual(exhausted, {
        outcome: "unavailable",
        from: 10,
        why: "unavailable-candidates",
      });
      assert.equal(activated.length, ids.length - 1);
      assert.equal(gate.lastActivatedID, "j");
    });

    test("keeps fixed exclusions across the 120s chain TTL and resumes only when the 30-minute window closes", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b", "c"]), "a");

      assert.equal(await rotate(failureAt(t), port, gate, () => t), "activated");
      assert.equal(
        await rotate(
          failureAt(t + 1, { observedCredentialID: "b", observedEpoch: gate.epoch }),
          port,
          gate,
          () => t + 1,
        ),
        "activated",
      );
      const exhausted = await rotateDetailed(
        failureAt(t + 2, { observedCredentialID: "c", observedEpoch: gate.epoch }),
        port,
        gate,
        () => t + 2,
      );
      assert.equal(exhausted.outcome, "unavailable");
      assert.deepEqual(activated, ["b", "c"]);
      assert.equal(gate.chainExpiresAt, t + 1 + CHAIN_TTL_MS);

      const before = t + 1 + CHAIN_TTL_MS - 1;
      assert.equal(
        await rotate(
          failureAt(before, { observedCredentialID: "c", observedEpoch: gate.epoch }),
          port,
          gate,
          () => before,
        ),
        "unavailable",
      );

      const expiry = t + 1 + CHAIN_TTL_MS;
      assert.equal(
        await rotate(
          failureAt(expiry, { observedCredentialID: "c", observedEpoch: gate.epoch }),
          port,
          gate,
          () => expiry,
        ),
        "unavailable",
      );
      assert.deepEqual(activated, ["b", "c"]);

      const fixedExpiry = t + EXCLUSION_MS;
      assert.equal(
        await rotate(
          failureAt(fixedExpiry, { observedCredentialID: "c", observedEpoch: gate.epoch }),
          port,
          gate,
          () => fixedExpiry,
        ),
        "activated",
      );
      assert.deepEqual(activated, ["b", "c", "a"]);
    });

    test("keeps every exclusion at its fixed thirty-minute bound while the chain advances", async () => {
      const t0 = 10_000;
      const stepMs = 100_000;
      const gate = makeGate();
      const ids = Array.from(
        { length: 21 },
        // Zero-padded so exact credential id order and numeric order agree:
        // this regression must not depend on the provider's listing order.
        (_, index) => `p${String(index + 1).padStart(2, "0")}`,
      );
      const { port, activated } = makePort(connectionsFor(ids), ids[0]);
      const earliestExpiry = t0 + EXCLUSION_MS;

      for (let index = 0; index < ids.length - 1; index += 1) {
        const at = t0 + index * stepMs;
        assert.equal(
          await rotate(
            failureAt(at, {
              observedCredentialID: ids[index],
              observedEpoch: gate.epoch,
            }),
            port,
            gate,
            () => at,
          ),
          "activated",
        );
        // Every newly failing profile records min(existing, failedAt + 1_800_000)
        // from its own failure instant. The short chain deadline never caps or
        // refreshes that bound, so each profile that failed once here keeps
        // exactly its own thirty minutes.
        assert.equal(gate.excludedUntil.get(ids[index]), at + EXCLUSION_MS);
        if (index === 0) {
          // The first failure's window is its earliest possible bound and is
          // never extended by any later link of the same chain.
          assert.equal(gate.excludedUntil.get(ids[0]), earliestExpiry);
        }
      }
      assert.equal(activated.length, ids.length - 1);
      assert.deepEqual(activated, ids.slice(1));

      const exhaustedAt = t0 + (ids.length - 1) * stepMs;
      assert.ok(exhaustedAt > earliestExpiry);
      assert.ok(gate.chainExpiresAt !== undefined);
      assert.ok(gate.chainExpiresAt > exhaustedAt);

      // Each recorded window is exactly failedAt + 1_800_000; the profiles
      // whose bound has already passed were pruned at their own instant and
      // were never pushed forward by the live chain.
      assert.deepEqual(
        [...gate.excludedUntil.entries()],
        ids
          .map((id, index) => [id, t0 + index * stepMs + EXCLUSION_MS] as const)
          .slice(2, ids.length - 1),
      );
      assert.equal(gate.excludedUntil.get(ids[0]), undefined);
      assert.equal(gate.excludedUntil.get(ids[1]), undefined);

      // Because the fixed bound is thirty minutes and the chain spans longer
      // than that, the oldest profiles have already returned when the walk
      // reaches its last credential: it advances to p01 instead of reporting
      // the inventory exhausted.
      const advanced = await rotateDetailed(
        failureAt(exhaustedAt, {
          observedCredentialID: ids[ids.length - 1],
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => exhaustedAt,
      );
      assert.deepEqual(advanced, {
        outcome: "activated",
        from: ids.length,
        to: 1,
        verified: 1,
      });
      assert.deepEqual(activated, [...ids.slice(1), ids[0]]);
      // The credential that just failed starts its own fixed window, while the
      // reactivated p01 carries none.
      assert.equal(
        gate.excludedUntil.get(ids[ids.length - 1]),
        exhaustedAt + EXCLUSION_MS,
      );
      assert.equal(gate.excludedUntil.get(ids[0]), undefined);
      assert.equal(gate.chainExpiresAt, exhaustedAt + CHAIN_TTL_MS);
    });
  });

  describe("exclusion rollback", () => {
    test("leaves exclusions unchanged when the inventory snapshot goes stale", async () => {
      const t = 10_000;
      const gate = makeGate();
      const connections = connectionsFor(["a", "b"]);
      const activated: string[] = [];
      const port: Port = {
        async active() {
          return connections.find((c) => c.id === "a");
        },
        async connections() {
          invalidate(gate);
          return connections;
        },
        async activate(credentialID: string) {
          activated.push(credentialID);
        },
      };

      const outcome = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(outcome, "stale");
      assert.equal(gate.excludedUntil.size, 0);
      assert.deepEqual(activated, []);
      assert.equal(gate.busy, false);
    });

    test("leaves exclusions unchanged when the final active read disagrees", async () => {
      const t = 10_000;
      const gate = makeGate();
      const connections = connectionsFor(["a", "b"]);
      const activated: string[] = [];
      let activeReads = 0;
      const port: Port = {
        async active() {
          activeReads += 1;
          const id = activeReads >= 2 ? "b" : "a";
          return connections.find((c) => c.id === id);
        },
        async connections() {
          return connections;
        },
        async activate(credentialID: string) {
          activated.push(credentialID);
        },
      };

      const outcome = await rotate(failureAt(t), port, gate, () => t);
      assert.equal(outcome, "stale");
      assert.equal(gate.excludedUntil.size, 0);
      assert.deepEqual(activated, []);
    });

    test("leaves exclusions unchanged when the inventory is untrustworthy", async () => {
      const t = 10_000;
      const duplicateGate = makeGate();
      const duplicate = makePort(connectionsFor(["a", "b", "b"]), "a");
      assert.equal(
        await rotate(failureAt(t), duplicate.port, duplicateGate, () => t),
        "unavailable",
      );
      assert.equal(duplicateGate.excludedUntil.size, 0);

      const missingGate = makeGate();
      const missing = makePort(connectionsFor(["b", "c"]), "a");
      assert.equal(
        await rotate(failureAt(t), missing.port, missingGate, () => t),
        "unavailable",
      );
      assert.equal(missingGate.excludedUntil.size, 0);
    });
  });

  describe("rotateDetailed", () => {
    test("accepts the same arguments as rotate and reports one-based eligible ordinals", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(connectionsFor(["a", "b", "c"]), "a");

      const detail = await rotateDetailed(failureAt(t), port, gate, () => t);
      assert.deepEqual(detail, {
        outcome: "activated",
        from: 1,
        to: 2,
        verified: 2,
      });
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.epoch, 1);
    });

    test("counts ordinals across a circular wrap over eligible profiles only", async () => {
      const t = 10_000;
      const gate = makeGate();
      const connections = [
        { type: "env", name: "OPENAI_API_KEY" },
        { type: "credential", id: "key", label: "KEY", method: "key" },
        connectionFor("a"),
        {
          type: "credential",
          id: "needs",
          label: "N",
          method: "oauth",
          status: { status: "needs_auth", message: "Sign in" },
        },
        connectionFor("b"),
        connectionFor("c"),
      ];
      const { port, activated } = makePort(connections, "c");

      const detail = await rotateDetailed(
        failureAt(t, { observedCredentialID: "c" }),
        port,
        gate,
        () => t,
      );
      assert.deepEqual(detail, {
        outcome: "activated",
        from: 3,
        to: 1,
        verified: 1,
      });
      assert.deepEqual(activated, ["a"]);
    });

    test("returns the same outcome string as rotate", async () => {
      const t = 10_000;
      const plainGate = makeGate();
      const detailedGate = makeGate();
      const plainPort = makePort(connectionsFor(["a", "b"]), "a");
      const detailedPort = makePort(connectionsFor(["a", "b"]), "a");

      const plain = await rotate(failureAt(t), plainPort.port, plainGate, () => t);
      const detailed = await rotateDetailed(
        failureAt(t),
        detailedPort.port,
        detailedGate,
        () => t,
      );
      assert.equal(detailed.outcome, plain);
      assert.equal(detailed.outcome, "activated");
      assert.deepEqual(detailedPort.activated, plainPort.activated);
    });

    test("reports no success when the active credential mismatches after activation", async () => {
      const t = 10_000;
      const gate = makeGate();
      const connections = connectionsFor(["a", "b", "c"]);
      const activated: string[] = [];
      let activeID = "a";
      const port: Port = {
        async active() {
          return connections.find((c) => c.id === activeID);
        },
        async connections() {
          return connections;
        },
        async activate(credentialID: string) {
          activated.push(credentialID);
          activeID = "c";
        },
      };

      const detail = await rotateDetailed(failureAt(t), port, gate, () => t);
      assert.equal(detail.outcome, "failed");
      assert.equal(detail.to, 2);
      assert.equal(detail.verified, 3);
      assert.notEqual(detail.verified, detail.to);
      assert.notEqual(detail.outcome, "activated");
      assert.deepEqual(activated, ["b"]);
      assert.equal(gate.busy, false);
    });
  });

  describe("stable profile numbers", () => {
    test("walks the stable number order instead of the API listing order and continues after resetChain once fixed exclusions expire", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, activated } = makePort(apiOrderConnections(), idForNumber(7), {
        profileNumbers: stableNumbers,
      });

      const chained = [8, 9, 10, 1, 2, 3, 4, 5, 6].map(idForNumber);
      let observed = idForNumber(7);
      for (const [step, target] of chained.entries()) {
        const at = t + step;
        const detail = await rotateDetailed(
          failureAt(at, {
            observedCredentialID: observed,
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => at,
        );
        assert.equal(detail.outcome, "activated", `step ${step}`);
        observed = target;
      }
      assert.deepEqual(activated, chained);

      const exhaustedAt = t + chained.length;
      const exhausted = await rotateDetailed(
        failureAt(exhaustedAt, {
          observedCredentialID: idForNumber(6),
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => exhaustedAt,
      );
      assert.equal(exhausted.outcome, "unavailable");

      resetChain(gate);
      const resumedAt = exhaustedAt + EXCLUSION_MS + 1;
      const resumed = await rotateDetailed(
        failureAt(resumedAt, {
          observedCredentialID: idForNumber(6),
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => resumedAt,
      );
      assert.equal(resumed.outcome, "activated");
      assert.deepEqual(
        activated,
        [8, 9, 10, 1, 2, 3, 4, 5, 6, 7].map(idForNumber),
      );
    });

    test("repeats the number order across 2h gaps that start a fresh epoch each time", async () => {
      const t = 10_000;
      const gap = 2 * 60 * 60 * 1000;
      const gate = makeGate();
      const { port, activated } = makePort(apiOrderConnections(), idForNumber(7), {
        profileNumbers: stableNumbers,
      });

      const expected = [8, 9, 10, 1, 2, 3, 4, 5, 6, 7].map(idForNumber);
      let observed = idForNumber(7);
      for (const [step, target] of expected.entries()) {
        assert.equal(gate.epoch, step, `epoch before step ${step}`);
        const at = t + step * gap;
        const detail = await rotateDetailed(
          failureAt(at, {
            observedCredentialID: observed,
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => at,
        );
        assert.equal(detail.outcome, "activated", `step ${step}`);
        observed = target;
      }
      assert.deepEqual(activated, expected);
      assert.equal(gate.epoch, expected.length);
    });

    test("documents the pre-numbering walk oscillating while the id-ordered walk does not", () => {
      // Reproduces the walk the numbering fix replaced: follow the provider's
      // listing order, which moves the activated credential to the front. The
      // pair #7/#10 then swaps forever, so a long chain never reaches the rest.
      const legacySuccessor = (
        current: string,
        listing: readonly string[],
      ): string | undefined => {
        const position = listing.indexOf(current);
        if (position < 0) return undefined;
        for (let step = 1; step < listing.length; step += 1) {
          const candidate = listing[(position + step) % listing.length];
          if (candidate !== undefined) return candidate;
        }
        return undefined;
      };

      const legacyListing = apiOrderIDs();
      let legacyCurrent = idForNumber(7);
      const oscillating: string[] = [];
      for (let step = 0; step < 4; step += 1) {
        const next = legacySuccessor(legacyCurrent, legacyListing);
        assert.ok(next, `expected a successor after ${legacyCurrent}`);
        oscillating.push(next);
        legacyCurrent = next;
        legacyListing.unshift(
          ...legacyListing.splice(legacyListing.indexOf(next), 1),
        );
      }
      assert.deepEqual(oscillating, [10, 7, 10, 7].map(idForNumber));

      // The shipped walk orders by credential id, so the same move-to-front
      // listing visits three distinct credentials instead of repeating a pair.
      const listing = apiOrderConnections();
      const visited: string[] = [];
      let current = idForNumber(7);
      for (let step = 0; step < 3; step += 1) {
        const next = selectNext(current, listing, new Set());
        assert.ok(next, `expected a successor after ${current}`);
        visited.push(next.id);
        current = next.id;
        const index = listing.findIndex(
          (c) => (c as { id?: unknown } | null)?.id === next.id,
        );
        listing.unshift(...listing.splice(index, 1));
      }
      assert.deepEqual(visited, [6, 5, 4].map(idForNumber));
    });

    test("orders by exact credential id when the port has no numbering lookup", async () => {
      const t = 10_000;
      const listing = apiOrderConnections();
      const gate = makeGate();
      const { port, activated } = makePort(listing, idForNumber(7));
      const detail = await rotateDetailed(
        failureAt(t, {
          observedCredentialID: idForNumber(7),
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t,
      );
      assert.equal(detail.outcome, "activated");
      assert.deepEqual(activated, [idForNumber(6)]);

      const reversedGate = makeGate();
      const reversed = makePort([...listing].reverse(), idForNumber(7));
      const other = await rotateDetailed(
        failureAt(t, {
          observedCredentialID: idForNumber(7),
          observedEpoch: reversedGate.epoch,
        }),
        reversed.port,
        reversedGate,
        () => t,
      );
      assert.equal(other.outcome, "activated");
      assert.deepEqual(
        reversed.activated,
        [idForNumber(6)],
        "the fallback must not depend on the listing order",
      );
    });

    test("falls back to exact credential id order for a throwing or malformed projection", async () => {
      const malformed: Array<{ label: string; lookup: Port["profileNumbers"] }> =
        [
          { label: "undefined result", lookup: () => undefined },
          {
            label: "throwing",
            lookup: () => {
              throw new Error("numbering unavailable");
            },
          },
          {
            label: "not an array",
            lookup: () =>
              ({}) as unknown as readonly (number | undefined)[],
          },
          {
            label: "too short",
            lookup: (ids) => stableNumbers(ids).slice(0, -1),
          },
          {
            label: "too long",
            lookup: (ids) => [...stableNumbers(ids), 99],
          },
          {
            label: "null entry",
            lookup: (ids) => [
              null as unknown as number,
              ...stableNumbers(ids).slice(1),
            ],
          },
          {
            label: "string entry",
            lookup: (ids) => [
              "8" as unknown as number,
              ...stableNumbers(ids).slice(1),
            ],
          },
          {
            label: "zero entry",
            lookup: (ids) => [0, ...stableNumbers(ids).slice(1)],
          },
          {
            label: "fractional entry",
            lookup: (ids) => [1.5, ...stableNumbers(ids).slice(1)],
          },
          {
            label: "repeated number",
            lookup: (ids) => [1, 1, ...stableNumbers(ids).slice(2)],
          },
        ];

      for (const { label, lookup } of malformed) {
        const t = 10_000;
        const gate = makeGate();
        const { port, activated } = makePort(apiOrderConnections(), idForNumber(7), {
          profileNumbers: lookup,
        });
        const detail = await rotateDetailed(
          failureAt(t, {
            observedCredentialID: idForNumber(7),
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => t,
        );
        assert.equal(detail.outcome, "activated", label);
        assert.deepEqual(activated, [idForNumber(6)], label);
      }
    });

    test("lists unknown credentials after every numbered one, in id order", async () => {
      const t = 10_000;
      const gate = makeGate();
      const known = new Map<string, number>([
        [idForNumber(7), 7],
        [idForNumber(8), 8],
        [idForNumber(10), 10],
      ]);
      const { port, activated } = makePort(apiOrderConnections(), idForNumber(7), {
        profileNumbers: (ids) => ids.map((id) => known.get(id)),
      });

      const expected = [
        8, 10, 9, 6, 5, 4, 3, 2, 1,
      ].map(idForNumber);
      let observed = idForNumber(7);
      for (const [step, target] of expected.entries()) {
        const at = t + step;
        const detail = await rotateDetailed(
          failureAt(at, {
            observedCredentialID: observed,
            observedEpoch: gate.epoch,
          }),
          port,
          gate,
          () => at,
        );
        assert.equal(detail.outcome, "activated", `step ${step}`);
        observed = target;
      }
      assert.deepEqual(activated, expected);
    });

    test("consults the numbering lookup once per rotation with the inventory ids", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port, numbersCalls } = makePort(apiOrderConnections(), idForNumber(7), {
        profileNumbers: stableNumbers,
      });
      const detail = await rotateDetailed(
        failureAt(t, {
          observedCredentialID: idForNumber(7),
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t,
      );
      assert.equal(detail.outcome, "activated");
      assert.equal(numbersCalls.length, 1);
      assert.deepEqual(numbersCalls[0], apiOrderIDs());
    });

    test("does not consult the numbering lookup for a rejected observation", async () => {
      const t = 10_000;
      const gate = makeGate();
      invalidate(gate);
      const { port, numbersCalls } = makePort(apiOrderConnections(), idForNumber(7), {
        profileNumbers: stableNumbers,
      });
      const outcome = await rotate(
        failureAt(t, {
          observedCredentialID: idForNumber(7),
          observedEpoch: 0,
        }),
        port,
        gate,
        () => t,
      );
      assert.equal(outcome, "stale");
      assert.deepEqual(numbersCalls, []);
    });

    test("skips an excluded credential while walking the number order", async () => {
      const t = 10_000;
      const gate = makeGate();
      gate.excludedUntil.set(idForNumber(8), t + EXCLUSION_MS);
      const { port, activated } = makePort(apiOrderConnections(), idForNumber(7), {
        profileNumbers: stableNumbers,
      });
      const detail = await rotateDetailed(
        failureAt(t, {
          observedCredentialID: idForNumber(7),
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t,
      );
      assert.equal(detail.outcome, "activated");
      assert.deepEqual(activated, [idForNumber(9)]);
    });

    test("skips a removed credential and restores its slot when it returns", async () => {
      const t = 10_000;
      const removed = idForNumber(5);

      const withoutGate = makeGate();
      const without = makePort(
        apiOrderConnections().filter(
          (c) => (c as { id?: unknown } | null)?.id !== removed,
        ),
        idForNumber(4),
        { profileNumbers: stableNumbers },
      );
      const skipped = await rotateDetailed(
        failureAt(t, {
          observedCredentialID: idForNumber(4),
          observedEpoch: withoutGate.epoch,
        }),
        without.port,
        withoutGate,
        () => t,
      );
      assert.equal(skipped.outcome, "activated");
      assert.deepEqual(without.activated, [idForNumber(6)]);

      const returnGate = makeGate();
      const returned = makePort(apiOrderConnections(), idForNumber(4), {
        profileNumbers: stableNumbers,
      });
      const resumed = await rotateDetailed(
        failureAt(t, {
          observedCredentialID: idForNumber(4),
          observedEpoch: returnGate.epoch,
        }),
        returned.port,
        returnGate,
        () => t,
      );
      assert.equal(resumed.outcome, "activated");
      assert.deepEqual(
        returned.activated,
        [removed],
        "a returning credential keeps its number",
      );
    });

    test("reports inventory positions rather than numbers as ordinals", async () => {
      const t = 10_000;
      const gate = makeGate();
      const { port } = makePort(apiOrderConnections(), idForNumber(7), {
        profileNumbers: stableNumbers,
      });
      const first = await rotateDetailed(
        failureAt(t, {
          observedCredentialID: idForNumber(7),
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t,
      );
      assert.deepEqual(first, {
        outcome: "activated",
        from: 1,
        to: 9,
        verified: 9,
      });

      const second = await rotateDetailed(
        failureAt(t + 1, {
          observedCredentialID: idForNumber(8),
          observedEpoch: gate.epoch,
        }),
        port,
        gate,
        () => t + 1,
      );
      // The successor of #8 is #9, which sits at inventory position 10, so the
      // reported ordinal is 10 rather than the number 9 or the position of #7.
      assert.deepEqual(second, {
        outcome: "activated",
        from: 9,
        to: 10,
        verified: 10,
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Adapter tests
// ---------------------------------------------------------------------------

function createEventStream() {
  const queue: unknown[] = [];
  const waiters: Array<{
    resolve: (result: IteratorResult<unknown>) => void;
    reject: (error: unknown) => void;
  }> = [];
  let failed = false;
  let failure: unknown;
  let closed = false;

  return {
    push(event: unknown) {
      if (closed || failed) return;
      const waiter = waiters.shift();
      if (waiter) waiter.resolve({ value: event, done: false });
      else queue.push(event);
    },
    fail(error: unknown) {
      if (closed || failed) return;
      failed = true;
      failure = error;
      for (const waiter of waiters.splice(0)) waiter.reject(error);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const waiter of waiters.splice(0)) {
        waiter.resolve({ value: undefined, done: true });
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<unknown>> {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift(), done: false });
          }
          if (failed) return Promise.reject(failure);
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise<IteratorResult<unknown>>((resolve, reject) => {
            waiters.push({ resolve, reject });
          });
        },
        return(): Promise<IteratorResult<unknown>> {
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
}

const settle = (ms = 25) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await settle(2);
  }
}

const stepStarted = (sessionID: string, assistantMessageID: string) => ({
  id: `evt-${sessionID}-${assistantMessageID}-started`,
  created: Date.now(),
  type: "session.step.started",
  data: {
    sessionID,
    assistantMessageID,
    agent: "build",
    model: { providerID: "openai", id: "gpt-5" },
    started: Date.now(),
  },
});

const stepFailed = (
  sessionID: string,
  assistantMessageID: string,
  type = "provider.chatgpt-limit",
) => ({
  id: `evt-${sessionID}-${assistantMessageID}-failed-${type}`,
  created: Date.now(),
  type: "session.step.failed",
  data: {
    sessionID,
    assistantMessageID,
    error: { type, message: "quota exhausted" },
  },
});

const stepEnded = (sessionID: string, assistantMessageID: string) => ({
  id: `evt-${sessionID}-${assistantMessageID}-ended`,
  created: Date.now(),
  type: "session.step.ended",
  data: {
    sessionID,
    assistantMessageID,
    finish: "stop",
  },
});

type SessionStubConfig = {
  get?: unknown | ((input: unknown) => unknown);
  context?: unknown | ((input: unknown) => unknown);
  prompt?: (input: unknown) => unknown;
  command?: (input: unknown) => unknown;
};

function createHost(
  connections: unknown[],
  activeID: string,
  options: {
    fakeClock?: boolean;
    session?: SessionStubConfig;
  } = {},
) {
  const activated: string[] = [];
  const hooks: Array<{
    name: string;
    cb: (input: unknown) => unknown;
    options: unknown;
  }> = [];
  const stream = createEventStream();
  const realNow = Date.now;
  const clockState = { offset: 0, restored: false, applied: false };
  if (options.fakeClock) {
    clockState.applied = true;
    Date.now = () => realNow() + clockState.offset;
  }
  const sessionConfig: SessionStubConfig = {
    get: options.session?.get,
    context: options.session?.context,
    prompt: options.session?.prompt,
    command: options.session?.command,
  };
  const state = {
    activeID,
    connections,
    activated,
    hooks,
    stream,
    subscribeCalls: 0,
    integrationGetCalls: 0,
    prompts: [] as unknown[],
    commands: [] as unknown[],
    sessionGetInputs: [] as unknown[],
    sessionContextInputs: [] as unknown[],
    sessionGetCalls: 0,
    sessionContextCalls: 0,
    sessionPromptCalls: 0,
    sessionCommandCalls: 0,
    sessionConfig,
    clock: {
      advance(ms: number) {
        clockState.offset += ms;
      },
      now() {
        return Date.now();
      },
      restore() {
        if (!clockState.applied || clockState.restored) return;
        clockState.restored = true;
        Date.now = realNow;
      },
    },
  };

  const integrationInfo = () => ({
    id: "openai",
    name: "OpenAI",
    methods: [],
    connections: state.connections,
  });

  const ctx: Record<string, unknown> = {
    app: { log: async () => undefined },
    location: { directory: "/" },
    options: {},
    event: {
      subscribe: (_options?: unknown) => {
        state.subscribeCalls += 1;
        return stream;
      },
    },
    session: {
      hook: async (
        name: string,
        cb: (input: unknown) => unknown,
        options?: unknown,
      ) => {
        hooks.push({ name, cb, options });
        return { dispose: async () => undefined };
      },
      get: async (input: unknown) => {
        state.sessionGetCalls += 1;
        state.sessionGetInputs.push(input);
        const value = sessionConfig.get;
        return typeof value === "function" ? await value(input) : value;
      },
      context: async (input: unknown) => {
        state.sessionContextCalls += 1;
        state.sessionContextInputs.push(input);
        const value = sessionConfig.context;
        return typeof value === "function" ? await value(input) : value;
      },
      prompt: async (input: unknown) => {
        state.sessionPromptCalls += 1;
        state.prompts.push(input);
        const handler = sessionConfig.prompt;
        if (typeof handler === "function") return await handler(input);
        return undefined;
      },
      command: async (input: unknown) => {
        state.sessionCommandCalls += 1;
        state.commands.push(input);
        const handler = sessionConfig.command;
        if (typeof handler === "function") return await handler(input);
        return undefined;
      },
    },
    integration: {
      get: async (input: { integrationID?: string }) => {
        state.integrationGetCalls += 1;
        assert.equal(input?.integrationID, "openai");
        const info = integrationInfo();
        return { location: { directory: "/" }, data: info, ...info };
      },
      connection: {
        active: async (integrationID: string) => {
          assert.equal(integrationID, "openai");
          return state.connections.find(
            (c) => (c as { id?: unknown } | null)?.id === state.activeID,
          );
        },
        resolve: async () => undefined,
        status: async () => undefined,
      },
      reload: async () => undefined,
    },
    credential: {
      activate: async (input: string | { credentialID?: string }) => {
        const id = typeof input === "string" ? input : input?.credentialID;
        assert.equal(typeof id, "string");
        activated.push(id as string);
        state.activeID = id as string;
      },
      list: async () => state.connections,
    },
    storage: {
      get: async () => undefined,
      set: async () => undefined,
    },
  };

  return Object.assign(state, {
    ctx,
    setActive(id: string) {
      state.activeID = id;
    },
    hookFor(name: string) {
      const hook = hooks.find((h) => h.name === name);
      assert.ok(hook, `expected a ${name} hook`);
      return hook;
    },
    async modelRequest(
      sessionID: string,
      kind = "primary",
      providerID = "openai",
      assistantMessageID?: string,
    ) {
      const hook = hooks.find((h) => h.name === "model.request");
      assert.ok(hook, "expected a model.request hook");
      await hook.cb({
        sessionID,
        agent: "build",
        model: { providerID, id: "gpt-5" },
        kind,
        headers: {},
        // The production host names the assistant message it is about to run, so
        // a repeated request for the same message can be recognised. The key is
        // omitted unless a test sets it, which keeps every existing event shape
        // exactly as before.
        ...(assistantMessageID === undefined ? {} : { assistantMessageID }),
      });
    },
  });
}

async function loadAdapter() {
  const mod = await import("../plugins/opencode-gpt-rotation/index.ts");
  return mod.default;
}

// Load a separate ESM instance of the adapter in this realm. The query string is
// part of the module URL, so the loader evaluates index.ts again: each instance
// keeps its own module state while the frozen gate symbol still resolves to one
// shared gate object.
async function loadAdapterInstance(tag: string) {
  const url = new URL(
    "../plugins/opencode-gpt-rotation/index.ts",
    import.meta.url,
  );
  url.search = `?instance=${tag}`;
  return await import(url.href);
}

async function setupAdapter(
  connections: unknown[],
  activeID: string,
  options?: Parameters<typeof createHost>[2],
) {
  resetSharedGate();
  resetSharedEventDedup();
  setReporterCollector(undefined);
  setUsageCollector(undefined);
  setNumberLookup(undefined);
  const host = createHost(connections, activeID, options);
  const plugin = await loadAdapter();
  const cleanup = await plugin.setup(host.ctx);
  return Object.assign(host, { cleanup });
}

async function teardown(host: Awaited<ReturnType<typeof setupAdapter>>) {
  host.stream.close();
  if (typeof host.cleanup === "function") await host.cleanup();
  host.clock.restore();
  setReporterCollector(undefined);
  setUsageCollector(undefined);
  setNumberLookup(undefined);
  resetSharedGate();
}

const GATE_KEY = Symbol.for("openai-oauth-rotation.v1");
const REPORTER_KEY = Symbol.for("opencode-gpt-rotation.test.collect");
const USAGE_KEY = Symbol.for("opencode-gpt-rotation.test.usage");

function resetSharedGate() {
  Reflect.deleteProperty(globalThis, GATE_KEY);
}

// The adapter keeps event-identity dedup (and its TTL window) in a frozen
// process-global slot, so an identity claimed while one test runs suppresses
// the same event when a later test replays it. Reset that slot at isolated test
// start only: never in teardown and never between observers that must share it.
const EVENT_DEDUP_KEY = Symbol.for("openai-oauth-rotation.event-dedup.v1");

function resetSharedEventDedup() {
  Reflect.deleteProperty(globalThis, EVENT_DEDUP_KEY);
}

function setReporterCollector(
  collect: ((event: unknown) => unknown) | undefined,
) {
  Reflect.set(globalThis, REPORTER_KEY, collect);
}

type UsageCall = { method: string; args: unknown[] };

function setUsageCollector(
  collect: ((entry: UsageCall) => unknown) | undefined,
) {
  Reflect.set(globalThis, USAGE_KEY, collect);
}

// Injected projection behind the stubbed UsageObserver.profileNumbers, so
// adapter tests can supply stable numbers, a throwing lookup or nothing at all.
const NUMBERS_KEY = Symbol.for("opencode-gpt-rotation.test.numbers");

function setNumberLookup(
  lookup: ((ids: readonly string[]) => unknown) | undefined,
) {
  Reflect.set(globalThis, NUMBERS_KEY, lookup);
}

function usageCalls(calls: UsageCall[], method: string): UsageCall[] {
  return calls.filter((call) => call.method === method);
}

async function setupObserved(
  connections: unknown[],
  activeID: string,
  collect: (entry: UsageCall) => unknown,
  options?: Parameters<typeof createHost>[2],
) {
  resetSharedGate();
  resetSharedEventDedup();
  setReporterCollector(undefined);
  setUsageCollector(collect);
  setNumberLookup(undefined);
  const host = createHost(connections, activeID, options);
  const plugin = await loadAdapter();
  const cleanup = await plugin.setup(host.ctx);
  return Object.assign(host, { cleanup });
}

const credentialSwitched = () => ({
  id: `evt-switch-${Math.random()}`,
  created: Date.now(),
  type: "credential.switched",
  data: { integrationID: "openai" },
});

const sessionIdle = (sessionID: string) => ({
  id: `evt-${sessionID}-idle`,
  created: Date.now(),
  type: "session.idle",
  data: { sessionID },
});

describe("adapter", () => {
  test(
    "exports a plugin that registers an openai model.request hook and subscribes to events",
    { timeout: 3000 },
    async () => {
      const plugin = await loadAdapter();
      assert.equal(typeof plugin?.id, "string");
      assert.ok(plugin.id.length > 0);
      const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
      try {
        const hook = host.hookFor("model.request");
        assert.deepEqual(hook.options, { providerID: "openai" });
        assert.ok(host.subscribeCalls >= 1);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "rotates when step.started arrives before the primary model.request",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length > 0, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "rotates when the primary model.request arrives before step.started",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length > 0, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "correlates failures by both sessionID and assistantMessageID",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);

        host.stream.push(stepFailed("s2", "m1"));
        await settle(25);
        assert.deepEqual(host.activated, []);

        host.stream.push(stepFailed("s1", "m2"));
        await settle(25);
        assert.deepEqual(host.activated, []);

        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "uses error.type to decide whether a failed step rotates",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        for (const [i, type] of [
          "api_error",
          "rate_limit_exceeded",
          "usage_limit_reached",
          "provider.rate-limit",
          "provider.auth",
          "provider.auth-revoked",
        ].entries()) {
          const sid = `s-bad-${i}`;
          const mid = `m-bad-${i}`;
          await host.modelRequest(sid, "primary");
          host.stream.push(stepStarted(sid, mid));
          await settle(10);
          host.stream.push(stepFailed(sid, mid, type));
          await settle(25);
          assert.deepEqual(host.activated, [], `type ${type} must not rotate`);
        }

        await host.modelRequest("s-good", "primary");
        host.stream.push(stepStarted("s-good", "m-good"));
        await settle(10);
        host.stream.push(
          stepFailed("s-good", "m-good", "provider.chatgpt-workspace-limit"),
        );
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "ignores auxiliary requests so they do not overwrite primary step attribution",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);

        host.setActive("b");
        await host.modelRequest("s1", "title");
        await host.modelRequest("s1", "compaction");
        await host.modelRequest("s1", "generate");
        await settle(10);

        host.stream.push(stepFailed("s1", "m1"));
        await settle(30);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps overlapping sessions separate and does not chain a second rotation",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        await host.modelRequest("s2", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        host.stream.push(stepStarted("s2", "m2"));
        await settle(15);

        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length === 1, "first activation");
        assert.deepEqual(host.activated, ["b"]);

        host.stream.push(stepFailed("s2", "m2"));
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "rotates once for duplicate step.failed events",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length === 1, "activation");
        await settle(40);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "survives an event stream failure and keeps its hook usable",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
      try {
        host.stream.fail(new Error("event stream broke"));
        await settle(30);
        assert.equal(host.hooks.length, 1);
        await assert.doesNotReject(() => host.modelRequest("s1", "primary"));
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not rotate on the first step after an overlapping step in the same session ends",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);

        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);

        host.stream.push(stepEnded("s1", "m2"));
        await settle(10);

        host.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "refuses a 257th live session and keeps the oldest session valid",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        for (let i = 0; i < 256; i += 1) {
          await host.modelRequest(`s${i}`, "primary");
        }

        await host.modelRequest("s256", "primary");
        host.stream.push(stepStarted("s256", "m256"));
        await settle(10);
        host.stream.push(stepFailed("s256", "m256"));
        await settle(40);
        assert.deepEqual(host.activated, []);

        host.stream.push(stepStarted("s0", "m0"));
        await settle(10);
        host.stream.push(stepFailed("s0", "m0"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "retires a live step at a credential switch so a replay cannot claim a fresh request",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);

        host.stream.push(credentialSwitched());
        await settle(10);

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m2"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "preserves retired step tombstones across repeated credential switches",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);

        for (let i = 0; i < 3; i += 1) {
          host.stream.push(credentialSwitched());
          await settle(10);
        }

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        host.stream.push(sessionIdle("s1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m2"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "quarantines a session with an unpaired old request until session.idle",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(credentialSwitched());
        await settle(10);

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        host.stream.push(sessionIdle("s1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m2"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "idle never activates and never persists a guard file even with the guard flag set",
    { timeout: 3000 },
    async () => {
      await withEnv(
        {
          OPENAI_OAUTH_PATCHES: "1",
          OPENAI_OAUTH_ANTIABUSE: "1",
          OPENAI_OAUTH_AUTH_GUARD: "1",
        },
        async () => {
          const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
          try {
            host.stream.push(stepStarted("s1", "m1"));
            await settle(10);
            host.stream.push(sessionIdle("s1"));
            await settle(40);
            assert.deepEqual(
              host.activated,
              [],
              "idle alone must never switch credentials",
            );
            await assert.rejects(
              stat(join(dataDirectory(), "guard.json")),
              { code: "ENOENT" },
              "the auth guard is inert and must not write a guard file",
            );
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  test(
    "ignores an old unpaired credentialless step replay after a manual switch and session.idle",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m-old"));
        await settle(10);
        host.stream.push(credentialSwitched());
        await settle(10);
        host.stream.push(sessionIdle("s1"));
        await settle(10);

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m-old"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-old"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        host.stream.push(stepStarted("s1", "m-fresh"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-fresh"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "ignores an old ended step replay after it was detached before a credential switch",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m-old"));
        await settle(10);
        host.stream.push(stepEnded("s1", "m-old"));
        await settle(10);
        host.stream.push(credentialSwitched());
        await settle(10);

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m-old"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-old"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        host.stream.push(stepStarted("s1", "m-fresh"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-fresh"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "ignores an old failed step replay after it was detached before a credential switch",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m-old"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-old", "api_error"));
        await settle(10);
        host.stream.push(credentialSwitched());
        await settle(10);

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m-old"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-old"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        host.stream.push(stepStarted("s1", "m-fresh"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-fresh"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "quarantines a session with an unpaired old step for a fixed 120s",
    { timeout: 5000 },
    async () => {
      const realNow = Date.now;
      let now = 100_000;
      Date.now = () => now;
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        const quarantinedAt = now;
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(credentialSwitched());
        await settle(10);

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m2"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        now = quarantinedAt + SNAPSHOT_TTL_MS - 1;
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m3"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m3"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        now = quarantinedAt + SNAPSHOT_TTL_MS;
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m4"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m4"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        Date.now = realNow;
        await teardown(host);
      }
    },
  );

  test(
    "quarantines instead of growing retired step tombstones past their bound",
    { timeout: 15000 },
    async () => {
      const realNow = Date.now;
      let now = 100_000;
      Date.now = () => now;
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        const count = 256;
        for (let i = 0; i < count; i += 1) {
          await host.modelRequest("s-old", "primary");
          host.stream.push(stepStarted("s-old", `m${i}`));
          await settle(2);
        }
        host.stream.push(credentialSwitched());
        await settle(20);
        assert.deepEqual(host.activated, []);

        host.stream.push(sessionIdle("s-old"));
        await settle(10);
        await host.modelRequest("s-old", "primary");
        host.stream.push(stepStarted("s-old", "m-extra"));
        await settle(10);
        host.stream.push(credentialSwitched());
        await settle(20);
        assert.deepEqual(host.activated, []);

        now += SNAPSHOT_TTL_MS - 1;
        await host.modelRequest("s-old", "primary");
        host.stream.push(stepStarted("s-old", "m-early"));
        await settle(10);
        host.stream.push(stepFailed("s-old", "m-early"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        now += 1;
        await host.modelRequest("s-old", "primary");
        host.stream.push(stepStarted("s-old", "m-fresh"));
        await settle(10);
        host.stream.push(stepFailed("s-old", "m-fresh"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        Date.now = realNow;
        await teardown(host);
      }
    },
  );

  // A switch notification carrying an explicit credential id, for the
  // tombstone/quarantine regressions below.
  const switchedToID = (credentialID: string) => ({
    ...credentialSwitched(),
    data: { integrationID: "openai", credentialID },
  });

  const hasQuarantineReport = (reports: unknown[]) =>
    reports.some((event) => (event as { reason?: string }).reason === "quarantine");

  test(
    "permits a fresh B quota to continue to C after a long-lived session completes more steps than the tombstone bound",
    { timeout: 30000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        // 300 completed steps one second apart: far more than the 256 tombstone
        // bound over the session lifetime, but fewer than 256 inside any 120s
        // window, so nothing recent may count against the bound.
        for (let i = 0; i < 300; i += 1) {
          await host.modelRequest("s-long", "primary");
          host.stream.push(stepStarted("s-long", `m${i}`));
          await settle(2);
          host.stream.push(stepEnded("s-long", `m${i}`));
          await settle(2);
          host.clock.advance(1000);
        }
        await settle(20);
        assert.equal(
          hasQuarantineReport(reports),
          false,
          "aged tombstones must not quarantine the whole gate",
        );

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(60);
        assert.deepEqual(host.activated, ["b"]);

        host.stream.push(switchedToID("b"));
        await settle(20);
        await host.modelRequest("s2", "primary");
        host.stream.push(stepStarted("s2", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s2", "m2"));
        await waitFor(
          () => host.activated.length === 2,
          "chained activation to c",
        );
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "still quarantines the gate when 257 completed steps fall inside one snapshot window",
    { timeout: 30000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        // No clock advance: every completed step stays inside the same 120s
        // window, so the tombstone bound is genuinely exceeded.
        for (let i = 0; i < 257; i += 1) {
          await host.modelRequest("s-dense", "primary");
          host.stream.push(stepStarted("s-dense", `m${i}`));
          await settle(0);
          host.stream.push(stepEnded("s-dense", `m${i}`));
          await settle(0);
        }

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(60);
        assert.deepEqual(host.activated, []);
        assert.equal(
          hasQuarantineReport(reports),
          true,
          "a genuinely full window must still quarantine",
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps an uncertain retirement quarantined while other sessions complete steps inside the window",
    { timeout: 15000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        // An unpaired step makes this session's retirement uncertain.
        host.stream.push(stepStarted("s-unpaired", "m-open"));
        await settle(10);
        host.stream.push(switchedToID("b"));
        await settle(20);
        assert.deepEqual(host.activated, []);

        // Unrelated traffic prunes retirement state on every event; the
        // uncertain entry must survive that pruning.
        for (let i = 0; i < 20; i += 1) {
          await host.modelRequest("s-clean", "primary");
          host.stream.push(stepStarted("s-clean", `c${i}`));
          await settle(2);
          host.stream.push(stepEnded("s-clean", `c${i}`));
          await settle(2);
          host.clock.advance(1000);
        }

        await host.modelRequest("s-unpaired", "primary");
        host.stream.push(stepStarted("s-unpaired", "m-late"));
        await settle(10);
        host.stream.push(stepFailed("s-unpaired", "m-late"));
        await settle(40);
        assert.deepEqual(host.activated, []);
        assert.equal(
          hasQuarantineReport(reports),
          true,
          "uncertain retirement must keep this session quarantined",
        );

        await host.modelRequest("s-fresh", "primary");
        host.stream.push(stepStarted("s-fresh", "m-fresh"));
        await settle(10);
        host.stream.push(stepFailed("s-fresh", "m-fresh"));
        await waitFor(
          () => host.activated.length === 1,
          "clean session activation",
        );
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "ignores a late active read that resolves after a credential switch",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      const ctx = host.ctx as {
        integration: {
          connection: { active: (integrationID: string) => Promise<unknown> };
        };
      };
      const originalActive = ctx.integration.connection.active;
      let resolveActive!: (value: unknown) => void;
      const deferred = new Promise<unknown>((resolve) => {
        resolveActive = resolve;
      });
      ctx.integration.connection.active = () => deferred;
      try {
        const pending = host.modelRequest("s1", "primary");
        host.stream.push(credentialSwitched());
        await settle(10);
        resolveActive(connectionFor("a"));
        await pending;

        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        await host.modelRequest("s2", "primary");
        host.stream.push(stepStarted("s2", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s2", "m2"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        ctx.integration.connection.active = originalActive;
        await teardown(host);
      }
    },
  );

  test(
    "keeps processing events when the reporter rejects",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        setReporterCollector(async () => {
          throw new Error("reporter unavailable");
        });
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);

        host.stream.push(sessionIdle("s1"));
        await settle(20);
        await host.modelRequest("s2", "primary");
        assert.equal(host.hooks.length, 1);
      } finally {
        setReporterCollector(undefined);
        await teardown(host);
      }
    },
  );

  test(
    "reports only OAuth credentials and the active credential to usage inventory",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        [
          connectionFor("a"),
          { type: "credential", id: "k", label: "K", method: "key" },
          connectionFor("b"),
          { type: "env", name: "OPENAI_API_KEY" },
        ],
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s1", "primary");
        await waitFor(
          () => usageCalls(calls, "inventory").length > 0,
          "usage inventory",
        );
        assert.deepEqual(
          usageCalls(calls, "inventory").at(-1)?.args,
          [["a", "b"], "a"],
        );

        host.setActive("k");
        host.stream.push({
          ...credentialSwitched(),
          data: { integrationID: "openai", credentialID: "z" },
        });
        await waitFor(
          () => usageCalls(calls, "inventory").at(-1)?.args[1] === null,
          "inventory with a non-OAuth active connection",
        );
        assert.deepEqual(
          usageCalls(calls, "inventory").at(-1)?.args,
          [["a", "b"], null],
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps the host inventory independent when every opt-in flag is set",
    { timeout: 3000 },
    async () => {
      await withEnv(
        {
          OPENAI_OAUTH_PATCHES: "1",
          OPENAI_OAUTH_CODEX_POOL: "1",
          OPENAI_OAUTH_FALLBACK_ROTATION: "1",
          OPENAI_OAUTH_POOL_SCOPE_RECOVERY: "1",
          OPENAI_OAUTH_PREFER_TOKEN_SHARING: "1",
          OPENAI_OAUTH_SYNTHETIC_USER: "1",
          OPENAI_OAUTH_ANTIABUSE: "1",
          OPENAI_OAUTH_AUTH_GUARD: "1",
          OPENAI_OAUTH_BACKOFF: "1",
        },
        async () => {
          const calls: UsageCall[] = [];
          const host = await setupObserved(
            connectionsFor(["a", "b"]),
            "a",
            (entry) => calls.push(entry),
          );
          try {
            await host.modelRequest("s1", "primary");
            await waitFor(
              () => usageCalls(calls, "inventory").length > 0,
              "usage inventory with every flag set",
            );
            assert.deepEqual(
              usageCalls(calls, "inventory").at(-1)?.args,
              [["a", "b"], "a"],
              "opt-in flags must not synthesize a pool profile",
            );
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  test(
    "rotates without resolving a credential secret even when every opt-in flag is set",
    { timeout: 3000 },
    async () => {
      await withEnv(
        {
          OPENAI_OAUTH_PATCHES: "1",
          OPENAI_OAUTH_CODEX_POOL: "1",
          OPENAI_OAUTH_FALLBACK_ROTATION: "1",
          OPENAI_OAUTH_POOL_SCOPE_RECOVERY: "1",
          OPENAI_OAUTH_PREFER_TOKEN_SHARING: "1",
          OPENAI_OAUTH_SYNTHETIC_USER: "1",
          OPENAI_OAUTH_ANTIABUSE: "1",
          OPENAI_OAUTH_AUTH_GUARD: "1",
          OPENAI_OAUTH_BACKOFF: "1",
        },
        async () => {
          const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
          const touched: string[] = [];
          const credential = host.ctx.credential as Record<string, unknown>;
          for (const key of [
            "get",
            "resolve",
            "secret",
            "token",
            "tokens",
            "read",
          ]) {
            Object.defineProperty(credential, key, {
              configurable: true,
              get() {
                touched.push(`credential.${key}`);
                return () => touched.push(`credential.${key}()`);
              },
            });
          }
          const integration = host.ctx.integration as {
            connection: Record<string, unknown>;
          };
          Object.defineProperty(integration.connection, "resolve", {
            configurable: true,
            get() {
              touched.push("connection.resolve");
              return () => touched.push("connection.resolve()");
            },
          });
          try {
            await triggerQuotaFailure(host);
            assert.deepEqual(host.activated, ["b"]);
            assert.deepEqual(
              touched,
              [],
              "rotation must never resolve secret material",
            );
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  test(
    "attributes an ended step to the credential observed for its primary request",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push({
          ...stepEnded("s1", "m1"),
          data: {
            sessionID: "s1",
            assistantMessageID: "m1",
            finish: "stop",
            tokens: { input: 12, output: 3 },
          },
        });
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m1"),
          "terminal for ended step",
        );
        assert.deepEqual(
          usageCalls(calls, "terminal").find((c) => c.args[1] === "m1")?.args,
          ["s1", "m1", "a", false, { input: 12, output: 3 }],
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "attributes a failed non-quota step to the observed credential with failed=true",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1", "api_error"));
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m1"),
          "terminal for failed step",
        );
        const call = usageCalls(calls, "terminal").find(
          (c) => c.args[1] === "m1",
        );
        assert.equal(call?.args[2], "a");
        assert.equal(call?.args[3], true);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not report terminal usage for non-OpenAI provider steps",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b"]),
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s1", "primary", "anthropic");
        host.stream.push({
          id: "evt-foreign-start",
          created: Date.now(),
          type: "session.step.started",
          data: {
            sessionID: "s1",
            assistantMessageID: "m-foreign",
            agent: "build",
            model: { providerID: "anthropic", id: "claude" },
            started: Date.now(),
          },
        });
        await settle(10);
        host.stream.push(stepEnded("s1", "m-foreign"));
        await settle(30);
        assert.deepEqual(usageCalls(calls, "terminal"), []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps conflicting credential IDs unattributed after the other step detaches",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);

        host.setActive("b");
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);

        host.stream.push(stepEnded("s1", "m2"));
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m2"),
          "terminal for the first detached step",
        );
        host.stream.push(stepEnded("s1", "m1"));
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m1"),
          "terminal for the remaining conflicting step",
        );

        const m1 = usageCalls(calls, "terminal").find(
          (c) => c.args[1] === "m1",
        );
        const m2 = usageCalls(calls, "terminal").find(
          (c) => c.args[1] === "m2",
        );
        assert.equal(m1?.args[2], undefined);
        assert.equal(m2?.args[2], undefined);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "leaves a step unattributed while its own request is still pending",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      const ctx = host.ctx as {
        integration: {
          connection: { active: (integrationID: string) => Promise<unknown> };
        };
      };
      const originalActive = ctx.integration.connection.active;
      let resolveActive!: (value: unknown) => void;
      const deferred = new Promise<unknown>((resolve) => {
        resolveActive = resolve;
      });
      ctx.integration.connection.active = () => deferred;
      try {
        const pending = host.modelRequest("s1", "primary");
        ctx.integration.connection.active = originalActive;
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepEnded("s1", "m1"));
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m1"),
          "terminal for the pending step",
        );
        assert.equal(
          usageCalls(calls, "terminal").find((c) => c.args[1] === "m1")?.args[2],
          undefined,
        );

        resolveActive(connectionFor("a"));
        await pending;
        await settle(20);
        assert.equal(
          usageCalls(calls, "terminal").find((c) => c.args[1] === "m1")?.args[2],
          undefined,
        );
      } finally {
        ctx.integration.connection.active = originalActive;
        await teardown(host);
      }
    },
  );

  test(
    "leaves a step unattributed while an overlapping request is still pending",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      const ctx = host.ctx as {
        integration: {
          connection: { active: (integrationID: string) => Promise<unknown> };
        };
      };
      const originalActive = ctx.integration.connection.active;
      let resolveActive!: (value: unknown) => void;
      const deferred = new Promise<unknown>((resolve) => {
        resolveActive = resolve;
      });
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);

        ctx.integration.connection.active = () => deferred;
        const pending = host.modelRequest("s1", "primary");
        ctx.integration.connection.active = originalActive;
        await settle(10);

        host.stream.push(stepEnded("s1", "m1"));
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m1"),
          "terminal while an overlapping request is pending",
        );
        assert.equal(
          usageCalls(calls, "terminal").find((c) => c.args[1] === "m1")?.args[2],
          undefined,
        );

        resolveActive(connectionFor("a"));
        await pending;
        await settle(20);
        assert.equal(
          usageCalls(calls, "terminal").find((c) => c.args[1] === "m1")?.args[2],
          undefined,
        );
      } finally {
        ctx.integration.connection.active = originalActive;
        await teardown(host);
      }
    },
  );

  test(
    "accepts same-profile overlapping requests for accounting but refuses quota rotation",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);

        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m1"),
          "terminal for the quota-failed overlapping step",
        );
        await settle(30);
        const m1 = usageCalls(calls, "terminal").find(
          (c) => c.args[1] === "m1",
        );
        assert.equal(m1?.args[2], "a");
        assert.equal(m1?.args[3], true);
        assert.deepEqual(host.activated, []);
        assert.deepEqual(usageCalls(calls, "beginAuto"), []);

        host.stream.push(stepEnded("s1", "m2"));
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m2"),
          "terminal for the remaining overlapping step",
        );
        const m2 = usageCalls(calls, "terminal").find(
          (c) => c.args[1] === "m2",
        );
        assert.equal(m2?.args[2], "a");
        assert.equal(m2?.args[3], false);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "permits fresh accounting after a conflicting session drains",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.setActive("b");
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);

        host.stream.push(stepEnded("s1", "m1"));
        host.stream.push(stepEnded("s1", "m2"));
        await waitFor(
          () =>
            usageCalls(calls, "terminal").some((c) => c.args[1] === "m1") &&
            usageCalls(calls, "terminal").some((c) => c.args[1] === "m2"),
          "terminals for the conflicting session",
        );
        assert.equal(
          usageCalls(calls, "terminal").find((c) => c.args[1] === "m1")?.args[2],
          undefined,
        );

        host.stream.push(sessionIdle("s1"));
        await settle(15);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m3"));
        await settle(10);
        host.stream.push(stepEnded("s1", "m3"));
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m3"),
          "terminal for a fresh step after the drain",
        );
        assert.equal(
          usageCalls(calls, "terminal").find((c) => c.args[1] === "m3")?.args[2],
          "b",
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not borrow a session credential for an unbound step",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepStarted("s1", "m-unbound"));
        await settle(10);

        host.stream.push(stepEnded("s1", "m-unbound"));
        await settle(30);
        assert.ok(
          usageCalls(calls, "terminal")
            .filter((c) => c.args[1] === "m-unbound")
            .every((c) => c.args[2] === undefined),
          "an unbound step must not borrow another request's credential",
        );

        await host.modelRequest("s2", "primary");
        host.stream.push(stepStarted("s2", "m2"));
        await settle(10);
        host.stream.push(stepEnded("s2", "m2"));
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m2"),
          "terminal for the control step",
        );
        assert.equal(
          usageCalls(calls, "terminal").find((c) => c.args[1] === "m2")?.args[2],
          "a",
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "fails closed when a request goes stale across an epoch change",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      const ctx = host.ctx as {
        integration: {
          connection: { active: (integrationID: string) => Promise<unknown> };
        };
      };
      const originalActive = ctx.integration.connection.active;
      let resolveActive!: (value: unknown) => void;
      const deferred = new Promise<unknown>((resolve) => {
        resolveActive = resolve;
      });
      ctx.integration.connection.active = () => deferred;
      try {
        const pending = host.modelRequest("s1", "primary");
        ctx.integration.connection.active = originalActive;
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);

        host.setActive("b");
        host.stream.push(credentialSwitched());
        await settle(10);

        resolveActive(connectionFor("a"));
        await pending;
        await settle(10);

        host.stream.push(stepFailed("s1", "m1"));
        await settle(30);
        assert.deepEqual(host.activated, []);
        assert.ok(
          usageCalls(calls, "terminal")
            .filter((c) => c.args[1] === "m1")
            .every((c) => c.args[2] === undefined),
          "a stale-epoch step must not be attributed",
        );

        await host.modelRequest("s2", "primary");
        host.stream.push(stepStarted("s2", "m2"));
        await settle(10);
        host.stream.push(stepEnded("s2", "m2"));
        await waitFor(
          () => usageCalls(calls, "terminal").some((c) => c.args[1] === "m2"),
          "terminal for a fresh-epoch step",
        );
        assert.equal(
          usageCalls(calls, "terminal").find((c) => c.args[1] === "m2")?.args[2],
          "b",
        );
      } finally {
        ctx.integration.connection.active = originalActive;
        await teardown(host);
      }
    },
  );

  test(
    "fails closed when a session overflows its live request bound",
    { timeout: 15000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s-overflow", "primary");
        host.stream.push(stepStarted("s-overflow", "m-bound"));
        await settle(10);
        for (let i = 1; i < 256; i += 1) {
          await host.modelRequest("s-overflow", "primary");
        }
        await host.modelRequest("s-overflow", "primary");
        await settle(10);

        host.stream.push(stepFailed("s-overflow", "m-bound"));
        await waitFor(
          () =>
            usageCalls(calls, "terminal").some(
              (c) => c.args[1] === "m-bound",
            ),
          "terminal for the overflowed session step",
        );
        await settle(30);
        assert.equal(
          usageCalls(calls, "terminal").find(
            (c) => c.args[1] === "m-bound",
          )?.args[2],
          undefined,
        );
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "refreshes inventory before OAuth validation instead of reporting a synthetic null",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const connections = [
        connectionFor("a"),
        connectionFor("b"),
        connectionFor("c"),
      ];
      const host = await setupObserved(
        connections,
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await waitFor(
          () => usageCalls(calls, "inventory").some((c) => c.args[1] === "a"),
          "initial usage inventory",
        );
        connections.push(connectionFor("d"));
        host.setActive("d");
        host.stream.push({
          ...credentialSwitched(),
          data: { integrationID: "openai", credentialID: "d" },
        });
        await waitFor(
          () =>
            usageCalls(calls, "inventory").some((c) => c.args[1] === "d") &&
            usageCalls(calls, "switched").some((c) => c.args[0] === "d"),
          "validated inventory and switched report for the unfamiliar OAuth credential",
        );
        assert.equal(
          usageCalls(calls, "switched").some((c) => c.args[0] === null),
          false,
        );
        assert.ok(
          usageCalls(calls, "switched").every((c) => c.args[0] === "d"),
          "the validated OAuth credential must be reported as switched",
        );
        assert.deepEqual(
          usageCalls(calls, "inventory").at(-1)?.args,
          [["a", "b", "c", "d"], "d"],
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not report a synthetic null switch for an unfamiliar non-OAuth credential",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const connections = [
        connectionFor("a"),
        connectionFor("b"),
        { type: "credential", id: "k", label: "K", method: "key" },
      ];
      const host = await setupObserved(
        connections,
        "a",
        (entry) => calls.push(entry),
      );
      const ctx = host.ctx as {
        integration: {
          connection: { active: (integrationID: string) => Promise<unknown> };
        };
      };
      const originalActive = ctx.integration.connection.active;
      const isNonOAuthActive = (value: unknown) =>
        typeof value === "object" &&
        value !== null &&
        (value as { id?: unknown }).id === "k" &&
        (value as { method?: unknown }).method === "key";
      ctx.integration.connection.active = async (integrationID: string) => {
        const resolved = await originalActive(integrationID);
        calls.push({ method: "activeResolved", args: [resolved] });
        return resolved;
      };
      try {
        await waitFor(
          () => usageCalls(calls, "inventory").some((c) => c.args[1] === "a"),
          "initial usage inventory",
        );
        host.setActive("k");
        host.stream.push({
          ...credentialSwitched(),
          data: { integrationID: "openai", credentialID: "k" },
        });
        await waitFor(
          () =>
            usageCalls(calls, "inventory").some(
              (c) =>
                Array.isArray(c.args[0]) &&
                c.args[0].length === 2 &&
                c.args[0][0] === "a" &&
                c.args[0][1] === "b" &&
                c.args[1] === null,
            ),
          "usage inventory after OAuth validation rejects the key credential",
        );
        const validationIndex = calls.findIndex(
          (c) => c.method === "activeResolved" && isNonOAuthActive(c.args[0]),
        );
        assert.ok(
          validationIndex >= 0,
          "expected mocked active() to resolve with non-OAuth key metadata",
        );
        assert.equal(
          calls
            .slice(0, validationIndex)
            .some((c) => c.method === "switched" && c.args[0] === null),
          false,
          "null switch must not be reported before OAuth validation completes",
        );
        assert.equal(
          usageCalls(calls, "switched").some((c) => c.args[0] === "k"),
          false,
          "the non-OAuth credential id must never be reported as switched",
        );
        assert.deepEqual(
          usageCalls(calls, "inventory").at(-1)?.args,
          [["a", "b"], null],
        );
      } finally {
        ctx.integration.connection.active = originalActive;
        await teardown(host);
      }
    },
  );

  test(
    "reports a manual credential switch with the new active credential only for OpenAI",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s1", "primary");
        await waitFor(
          () => usageCalls(calls, "inventory").length > 0,
          "initial usage inventory",
        );
        host.setActive("b");
        host.stream.push({
          ...credentialSwitched(),
          data: { integrationID: "openai", credentialID: "b" },
        });
        await waitFor(
          () => usageCalls(calls, "switched").some((c) => c.args[0] === "b"),
          "usage manual switch",
        );
        assert.deepEqual(usageCalls(calls, "switched").at(-1)?.args, ["b"]);

        const seen = usageCalls(calls, "switched").length;
        host.stream.push({
          id: "evt-switch-foreign",
          created: Date.now(),
          type: "credential.switched",
          data: { integrationID: "anthropic" },
        });
        await settle(30);
        assert.equal(usageCalls(calls, "switched").length, seen);
        assert.deepEqual(usageCalls(calls, "beginAuto"), []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "records a verified automatic switch by credential ID with a single activation",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        [
          { type: "env", name: "OPENAI_API_KEY" },
          connectionFor("a"),
          { type: "credential", id: "k", label: "K", method: "key" },
          connectionFor("b"),
          connectionFor("c"),
        ],
        "a",
        (entry) => calls.push(entry),
      );
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(
          () =>
            host.activated.length === 1 &&
            usageCalls(calls, "finishAuto").length === 1,
          "auto switch verification",
        );
        assert.deepEqual(host.activated, ["b"]);
        assert.deepEqual(
          usageCalls(calls, "beginAuto").map((c) => c.args),
          [["a", "b"]],
        );
        assert.deepEqual(
          usageCalls(calls, "finishAuto").map((c) => c.args),
          [[1, true]],
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps rotating and handling events when the usage observer throws",
    { timeout: 3000 },
    async () => {
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        () => {
          throw new Error("usage observer unavailable");
        },
      );
      try {
        await assert.doesNotReject(() => host.modelRequest("s1", "primary"));
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length === 1, "activation");
        assert.deepEqual(host.activated, ["b"]);

        await host.modelRequest("s2", "primary");
        host.stream.push(stepStarted("s2", "m2"));
        await settle(10);
        host.stream.push(stepEnded("s2", "m2"));
        await settle(20);
        await assert.doesNotReject(() => host.modelRequest("s3", "primary"));
        assert.equal(host.hooks.length, 1);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "rotates by the observer's profile numbers instead of the API listing order",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        apiOrderIDs().map((id) => connectionFor(id)),
        idForNumber(7),
        (entry) => calls.push(entry),
      );
      // setupObserved clears the injected projection, so install it afterwards;
      // the adapter resolves it lazily on each rotation.
      setNumberLookup(stableNumbers);
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length > 0, "activation");
        assert.deepEqual(
          host.activated,
          [idForNumber(8)],
          "the numbered successor, not the second API listing entry (#10)",
        );
        assert.deepEqual(usageCalls(calls, "profileNumbers").at(-1)?.args, [
          apiOrderIDs(),
        ]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "still rotates in exact credential id order when the observer's numbering throws",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(
        apiOrderIDs().map((id) => connectionFor(id)),
        idForNumber(7),
      );
      // setupAdapter clears the injected projection, so install the throwing
      // lookup afterwards; the adapter resolves it lazily on each rotation.
      setNumberLookup(() => {
        throw new Error("numbering unavailable");
      });
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length > 0, "activation");
        assert.deepEqual(host.activated, [idForNumber(6)]);
      } finally {
        await teardown(host);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Continuation and goal-resume adapter tests
// ---------------------------------------------------------------------------

const recoverySessionRecord = (
  sessionID = "s1",
  overrides: Record<string, unknown> = {},
) => ({
  id: sessionID,
  agent: "build",
  model: { providerID: "openai", id: "gpt-5" },
  time: { busy: 1000, idle: 2000 },
  ...overrides,
});

const recoveryUserMessage = (id = "u1", marked = false) => ({
  info: {
    role: "user",
    id,
    ...(marked ? { metadata: { openaiOAuthRecovery: 1 } } : {}),
  },
});

const recoveryAssistantMessage = (
  id = "m1",
  options: {
    content?: unknown[];
    finish?: string;
    agent?: string;
    model?: { providerID: string; id: string; variant?: string };
  } = {},
) => ({
  info: {
    role: "assistant",
    id,
    agent: options.agent ?? "build",
    model: options.model ?? { providerID: "openai", id: "gpt-5" },
    finish: options.finish ?? "error",
  },
  content: options.content ?? [],
});

const recoveryContext = (
  messages: unknown[] = [recoveryUserMessage(), recoveryAssistantMessage()],
) => ({ messages });

const syntheticBackgroundResult = (id = "bg1") => ({
  info: {
    type: "synthetic",
    id,
    content: [{ type: "text", text: '<background-result id="r1" />' }],
  },
});

const expectedRecoveryAdmission = (
  sessionID = "s1",
  userMessageID = "u1",
  assistantMessageID = "m1",
) => {
  const candidate: RecoveryCandidate = {
    sessionID,
    userMessageID,
    assistantMessageID,
    agent: "build",
    model: { providerID: "openai", id: "gpt-5" },
    targetConnectionID: "b",
    deadline: 0,
  };
  return buildRecoveryAdmission(candidate);
};

const goalChanged = (sessionID: string, goal: unknown | null) => ({
  id: `evt-goal-${sessionID}-${Math.random()}`,
  created: Date.now(),
  type: "rpc.opencode.goal.changed",
  data: { sessionID, goal },
});

const pausedFailureGoal = (updatedAt: number, overrides: Record<string, unknown> = {}) => ({
  id: "g1",
  status: "paused",
  updatedAt,
  reason: "The session failed: provider.chatgpt-limit",
  ...overrides,
});

async function triggerQuotaFailure(
  host: Awaited<ReturnType<typeof setupAdapter>>,
  sessionID = "s1",
  assistantMessageID = "m1",
) {
  await host.modelRequest(sessionID, "primary");
  host.stream.push(stepStarted(sessionID, assistantMessageID));
  await settle(10);
  host.stream.push(stepFailed(sessionID, assistantMessageID));
  await waitFor(() => host.activated.length > 0, "activation");
  await settle(15);
}

async function armHealthyRecovery(
  host: Awaited<ReturnType<typeof setupAdapter>>,
  options: {
    session?: Record<string, unknown>;
    messages?: unknown[];
  } = {},
) {
  host.sessionConfig.get = () => recoverySessionRecord("s1", options.session);
  host.sessionConfig.context = () =>
    recoveryContext(options.messages ?? [
      recoveryUserMessage(),
      recoveryAssistantMessage(),
    ]);
}

describe("continuation adapter", () => {
  test(
    "prompts once with queue marker and fixed text when already idle after verified rotation",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        await waitFor(
          () => host.prompts.length > 0,
          "recovery prompt",
          1500,
        );
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
        assert.equal(
          (host.prompts[0] as { text: string }).text,
          RECOVERY_TEXT,
        );
        await settle(50);
        assert.equal(host.prompts.length, 1);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "treats a synthetic background result as a user boundary only when the patch is opted in",
    { timeout: 5000 },
    async () => {
      for (const [label, settings, expected] of [
        [
          "default",
          {
            OPENAI_OAUTH_PATCHES: undefined,
            OPENAI_OAUTH_SYNTHETIC_USER: undefined,
          },
          0,
        ],
        [
          "opt-in",
          {
            OPENAI_OAUTH_PATCHES: "1",
            OPENAI_OAUTH_SYNTHETIC_USER: "1",
          },
          1,
        ],
      ] as const) {
        await withEnv(settings, async () => {
          const host = await setupAdapter(
            connectionsFor(["a", "b", "c"]),
            "a",
          );
          try {
            await armHealthyRecovery(host, {
              messages: [
                syntheticBackgroundResult(),
                recoveryAssistantMessage("m1"),
              ],
            });
            await triggerQuotaFailure(host);
            assert.deepEqual(host.activated, ["b"]);
            if (expected === 1) {
              await waitFor(
                () => host.prompts.length === 1,
                "opt-in synthetic recovery prompt",
                1500,
              );
            } else {
              await settle(150);
            }
            assert.equal(host.prompts.length, expected, label);
          } finally {
            await teardown(host);
          }
        });
      }
    },
  );

  test(
    "recovers once through the session.idle event path when the session becomes idle",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host, {
          session: { time: { busy: 2000, idle: 1000 } },
        });
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(35);
        assert.equal(host.prompts.length, 0);
        assert.ok(host.sessionGetCalls >= 1);

        await armHealthyRecovery(host);
        host.stream.push(sessionIdle("s1"));
        await waitFor(() => host.prompts.length === 1, "idle-event prompt");
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
        await settle(30);
        assert.equal(host.prompts.length, 1);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not block the event stream while recovery inspection is pending",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        let release!: (value: unknown) => void;
        const pendingGet = new Promise((resolve) => {
          release = resolve;
        });
        host.sessionConfig.get = () => pendingGet;
        host.sessionConfig.context = () => recoveryContext();
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(
          () => host.sessionGetCalls >= 1,
          "pending session inspection",
        );

        host.clock.advance(61_000);
        host.sessionConfig.get = (input: unknown) => {
          const sessionID = (input as { sessionID?: string })?.sessionID;
          return sessionID === "s2"
            ? recoverySessionRecord("s2")
            : pendingGet;
        };
        host.stream.push(stepStarted("s2", "m2"));
        await settle(10);
        await host.modelRequest("s2", "primary");
        host.stream.push(stepFailed("s2", "m2"));
        await waitFor(
          () => host.activated.length === 2,
          "second rotation",
          1200,
        );
        assert.deepEqual(host.activated, ["b", "c"]);
        release(undefined);
        await settle(10);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "prompts once when the failed assistant turn has partial text content",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host, {
          messages: [
            recoveryUserMessage(),
            recoveryAssistantMessage("m1", {
              content: [{ type: "text", text: "partial" }],
            }),
          ],
        });
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(() => host.prompts.length === 1, "partial prompt");
        await settle(30);
        assert.ok(host.sessionGetCalls >= 1);
        assert.equal(host.sessionContextCalls >= 1, true);
        assert.equal(host.prompts.length, 1);
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
        assert.equal(host.sessionPromptCalls, 1);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "prompts once when the failed assistant turn already contains tool parts",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host, {
          messages: [
            recoveryUserMessage(),
            recoveryAssistantMessage("m1", {
              content: [{ type: "tool", name: "bash", state: "done" }],
            }),
          ],
        });
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(() => host.prompts.length === 1, "tool prompt");
        await settle(30);
        assert.equal(host.sessionContextCalls >= 1, true);
        assert.equal(host.prompts.length, 1);
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
        assert.equal(host.sessionPromptCalls, 1);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "rejects a trailing extra assistant after the failed turn but prompts when an assistant step precedes it",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host, {
          messages: [
            recoveryUserMessage(),
            recoveryAssistantMessage("m1"),
            recoveryAssistantMessage("m0", { finish: "stop" }),
          ],
        });
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(40);
        assert.equal(host.prompts.length, 0);

        const host2 = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
          fakeClock: true,
        });
        try {
          await armHealthyRecovery(host2, {
            messages: [
              recoveryUserMessage(),
              recoveryAssistantMessage("m0", { finish: "stop" }),
              recoveryAssistantMessage("m1"),
            ],
          });
          await triggerQuotaFailure(host2);
          host2.clock.advance(600);
          host2.stream.push(sessionIdle("s1"));
          await waitFor(
            () => host2.prompts.length === 1,
            "prior assistant prompt",
          );
          await settle(30);
          assert.equal(host2.prompts.length, 1);
          assert.deepEqual(
            host2.prompts[0],
            expectedRecoveryAdmission("s1", "u1", "m1"),
          );
          assert.equal(host2.sessionPromptCalls, 1);
        } finally {
          await teardown(host2);
        }
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not prompt after newer user input arrives",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host, {
          messages: [
            recoveryUserMessage(),
            recoveryAssistantMessage("m1"),
            recoveryUserMessage("u2"),
          ],
        });
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(40);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "prompts once for a marked recovery-origin user message like a normal user",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host, {
          messages: [
            recoveryUserMessage("u1", true),
            recoveryAssistantMessage("m1"),
          ],
        });
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(
          () => host.prompts.length === 1,
          "recovery-origin prompt",
        );
        await settle(40);
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not prompt when the active credential changes after the verified switch",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        host.setActive("c");
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(40);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not prompt when the session target agent or model selection changed",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host, {
          session: {
            agent: "plan",
            model: { providerID: "openai", id: "gpt-5" },
          },
        });
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(40);
        assert.equal(host.prompts.length, 0);

        const host2 = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
          fakeClock: true,
        });
        try {
          await armHealthyRecovery(host2, {
            session: {
              agent: "build",
              model: { providerID: "openai", id: "gpt-5-mini" },
            },
          });
          await triggerQuotaFailure(host2);
          host2.clock.advance(600);
          host2.stream.push(sessionIdle("s1"));
          await settle(40);
          assert.equal(host2.prompts.length, 0);
        } finally {
          await teardown(host2);
        }
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not rotate or prompt for a nonquota failure",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1", "api_error"));
        await settle(60);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(30);
        assert.deepEqual(host.activated, []);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not rotate or prompt for an auxiliary request failure",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await host.modelRequest("s1", "auxiliary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(60);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(30);
        assert.deepEqual(host.activated, []);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not prompt after the recovery deadline expires",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        host.clock.advance(RECOVERY_TIMEOUT_MS);
        host.stream.push(sessionIdle("s1"));
        await settle(40);
        assert.equal(host.sessionGetCalls, 0);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "prompts only once when failure and idle triggers race repeatedly",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        host.stream.push(sessionIdle("s1"));
        await waitFor(() => host.prompts.length === 1, "single prompt");
        await settle(40);
        host.stream.push(sessionIdle("s1"));
        await settle(30);
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "retains the claim and does not retry when the recovery prompt rejects",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        host.sessionConfig.prompt = () => {
          throw new Error("prompt rejected");
        };
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(
          () => host.sessionPromptCalls === 1,
          "rejected prompt attempt",
        );
        await settle(40);
        host.clock.advance(100);
        host.stream.push(sessionIdle("s1"));
        await settle(40);
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "cleanup prevents a late recovery prompt even after the deadline window advances",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        await host.cleanup();
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(560);
        assert.equal(host.sessionPromptCalls, 0);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "preserves verified rotation and usage evidence while sending the recovery prompt",
    { timeout: 3000 },
    async () => {
      const calls: UsageCall[] = [];
      const host = await setupObserved(
        connectionsFor(["a", "b", "c"]),
        "a",
        (entry) => calls.push(entry),
        { fakeClock: true },
      );
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        assert.deepEqual(
          usageCalls(calls, "beginAuto").map((c) => c.args),
          [["a", "b"]],
        );
        assert.deepEqual(
          usageCalls(calls, "finishAuto").map((c) => c.args),
          [[1, true]],
        );
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(() => host.prompts.length === 1, "recovery prompt");
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );
});

describe("chained failover adapter", () => {
  const switchedTo = (credentialID: string) => ({
    ...credentialSwitched(),
    data: { integrationID: "openai", credentialID },
  });

  const retryScheduled = (
    sessionID: string,
    assistantMessageID: string,
    attempt = 1,
    at = Date.now(),
  ) => ({
    id: `evt-${sessionID}-${assistantMessageID}-retry-${attempt}-${Math.random()}`,
    created: Date.now(),
    type: "session.retry.scheduled",
    data: { sessionID, assistantMessageID, attempt, at },
  });

  const quotaOutcomes = (reports: unknown[]) =>
    reports
      .filter((event) => (event as { reason?: string }).reason === "quota")
      .map(
        (event) =>
          (event as { result?: { outcome?: string } }).result?.outcome,
      );

  const reportReasons = (reports: unknown[]) =>
    reports
      .map((event) => (event as { reason?: string }).reason)
      .filter((reason): reason is string => typeof reason === "string");

  const lastReason = (reports: unknown[]) => reportReasons(reports).at(-1);

  // A barrier the test owns completely: no observer confirmation, no timers,
  // no event-queue ordering. Assigning it to gate.historicalCheck is the same
  // state the adapter installs for a historical switch.
  function controlledHistoricalBarrier(
    gate: Gate,
    id = "a",
    target = "b",
  ) {
    let settle!: (value: boolean) => void;
    const barrier = {
      id,
      target,
      epoch: gate.epoch,
      settled: new Promise<boolean>((resolve) => {
        settle = resolve;
      }),
    };
    return {
      barrier,
      resolve(value: boolean) {
        if (gate.historicalCheck === barrier) delete gate.historicalCheck;
        settle(value);
      },
    };
  }

  async function failQuotaStep(
    host: Awaited<ReturnType<typeof setupAdapter>>,
    sessionID: string,
    assistantMessageID: string,
  ) {
    await host.modelRequest(sessionID, "primary");
    host.stream.push(stepStarted(sessionID, assistantMessageID));
    await settle(10);
    host.stream.push(stepFailed(sessionID, assistantMessageID));
  }

  async function buildExhaustedChain(
    host: Awaited<ReturnType<typeof setupAdapter>>,
  ) {
    await triggerQuotaFailure(host);
    assert.deepEqual(host.activated, ["b"]);
    host.stream.push(switchedTo("b"));
    await settle(10);
    await failQuotaStep(host, "s2", "m2");
    await waitFor(
      () => host.activated.length === 2,
      "chained activation to c",
    );
    assert.deepEqual(host.activated, ["b", "c"]);
    host.stream.push(switchedTo("c"));
    await settle(10);
  }

  const HOLD_ACTIVE_FAIL = Symbol("hold-active-fail");

  function holdNextActiveRead(
    host: Awaited<ReturnType<typeof setupAdapter>>,
  ) {
    const ctx = host.ctx as {
      integration: {
        connection: {
          active: (integrationID: string) => Promise<unknown>;
        };
      };
    };
    const original = ctx.integration.connection.active;
    let held = false;
    let reads = 0;
    let release!: (value: unknown) => void;
    ctx.integration.connection.active = async (integrationID: string) => {
      reads += 1;
      if (integrationID === "openai" && !held) {
        held = true;
        const value = await new Promise<unknown>((resolve) => {
          release = resolve;
        });
        if (value === HOLD_ACTIVE_FAIL) throw new Error("active read failed");
        return value;
      }
      return await original(integrationID);
    };
    return {
      started: () => held,
      reads: () => reads,
      release: (value: unknown) => release(value),
      fail: () => release(HOLD_ACTIVE_FAIL),
      restore: () => {
        ctx.integration.connection.active = original;
      },
    };
  }

  test(
    "chains A->B->C when the recovery-origin prompt fails quota on B during cooldown and sends no third prompt after C succeeds",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);

        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(
          () => host.prompts.length === 1,
          "first recovery prompt",
        );
        const firstAdmission = host.prompts[0] as { id: string };
        assert.equal(
          firstAdmission.id,
          expectedRecoveryAdmission("s1", "u1", "m1").id,
        );

        host.sessionConfig.context = () =>
          recoveryContext([
            {
              info: {
                role: "user",
                id: firstAdmission.id,
                metadata: { openaiOAuthRecovery: 1 },
              },
            },
            recoveryAssistantMessage("m2"),
          ]);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m2"));
        await waitFor(
          () => host.activated.length === 2,
          "chained activation to c",
        );
        assert.deepEqual(host.activated, ["b", "c"]);

        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(
          () => host.prompts.length === 2,
          "second recovery prompt",
        );
        const secondAdmission = host.prompts[1] as { id: string };
        assert.equal(
          secondAdmission.id,
          expectedRecoveryAdmission("s1", firstAdmission.id, "m2").id,
        );

        host.sessionConfig.context = () =>
          recoveryContext([
            {
              info: {
                role: "user",
                id: secondAdmission.id,
                metadata: { openaiOAuthRecovery: 1 },
              },
            },
            recoveryAssistantMessage("m3", { finish: "stop" }),
          ]);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m3"));
        await settle(10);
        host.stream.push(stepEnded("s1", "m3"));
        await settle(20);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(50);
        assert.equal(host.prompts.length, 2);
        assert.equal(host.sessionPromptCalls, 2);
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "stops chained recovery with no further activation or prompt when all profiles are exhausted",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);

        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(
          () => host.prompts.length === 1,
          "first recovery prompt",
        );
        const firstAdmission = host.prompts[0] as { id: string };

        setReporterCollector((event) => {
          reports.push(event);
        });
        host.sessionConfig.context = () =>
          recoveryContext([
            {
              info: {
                role: "user",
                id: firstAdmission.id,
                metadata: { openaiOAuthRecovery: 1 },
              },
            },
            recoveryAssistantMessage("m2"),
          ]);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m2"));
        await waitFor(
          () =>
            reports.filter(
              (event) =>
                (event as { reason?: string }).reason === "quota",
            ).length >= 1,
          "exhausted rotation report",
        );
        assert.deepEqual(host.activated, ["b"]);

        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(50);
        assert.deepEqual(host.activated, ["b"]);
        assert.equal(host.prompts.length, 1);
        assert.equal(host.sessionPromptCalls, 1);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "preserves chain history across an own automatic switch notification",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);

        host.stream.push(switchedTo("b"));
        await settle(10);

        await failQuotaStep(host, "s2", "m2");
        await waitFor(
          () => host.activated.length === 2,
          "chained activation to c",
        );
        assert.deepEqual(host.activated, ["b", "c"]);

        await failQuotaStep(host, "s3", "m3");
        await waitFor(
          () => quotaOutcomes(reports).length >= 3,
          "exhausted quota outcome",
        );
        assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps the older fixed exclusion after a manual switch away and back",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      try {
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);

        host.setActive("a");
        host.stream.push(switchedTo("a"));
        await settle(10);
        host.setActive("b");
        host.stream.push(switchedTo("b"));
        await settle(10);

        assert.equal(gate.excludedUntil.has("a"), true);
        assert.equal(gate.excludedUntil.has("b"), false);
        assert.equal(gate.chainExpiresAt, undefined);

        await failQuotaStep(host, "s2", "m2");
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not reset chain history for unmatched or stale successful steps",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await host.modelRequest("s-stale", "primary");
        host.stream.push(stepStarted("s-stale", "m-stale"));
        await settle(10);

        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);

        host.stream.push(stepStarted("s-orphan", "m-orphan"));
        await settle(10);
        host.stream.push(stepEnded("s-orphan", "m-orphan"));
        await settle(10);
        host.stream.push(stepEnded("s-stale", "m-stale"));
        await settle(10);
        assert.deepEqual(host.activated, ["b"]);

        await failQuotaStep(host, "s2", "m2");
        await waitFor(
          () => host.activated.length === 2,
          "chained activation to c",
        );
        assert.deepEqual(host.activated, ["b", "c"]);

        await failQuotaStep(host, "s3", "m3");
        await waitFor(
          () => quotaOutcomes(reports).length >= 3,
          "exhausted quota outcome",
        );
        assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps the older fixed exclusion after the current bound successful step",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      try {
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);

        await host.modelRequest("s2", "primary");
        host.stream.push(stepStarted("s2", "m2"));
        await settle(10);
        host.stream.push(stepEnded("s2", "m2"));
        await settle(10);

        assert.equal(gate.excludedUntil.has("a"), true);
        assert.equal(gate.excludedUntil.has("b"), false);
        assert.equal(gate.chainExpiresAt, undefined);

        await failQuotaStep(host, "s3", "m3");
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "clears only the verified switched-to profile own exclusion when a verified stop proves it works",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      try {
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        assert.equal(gate.excludedUntil.has("a"), true);

        await host.modelRequest("s2", "primary");
        host.stream.push(stepStarted("s2", "m2"));
        await settle(10);
        host.stream.push(stepEnded("s2", "m2"));
        await settle(10);

        assert.equal(
          gate.excludedUntil.size,
          1,
          "a verified stop must keep the predecessor's live exclusion",
        );
        assert.equal(gate.excludedUntil.has("a"), true);
        assert.equal(gate.excludedUntil.has("b"), false);
        assert.equal(gate.chainExpiresAt, undefined);
        await failQuotaStep(host, "s3", "m3");
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps the shared pending auto-switch marker across duplicate notifications in either observer order",
    { timeout: 5000 },
    async () => {
      for (const order of [
        [0, 1],
        [1, 0],
      ] as const) {
        const hostA = await setupAdapter(
          connectionsFor(["a", "b", "c"]),
          "a",
          { fakeClock: true },
        );
        const hostB = createHost(connectionsFor(["a", "b", "c"]), "a");
        const plugin = await loadAdapter();
        const cleanupB = await plugin.setup(hostB.ctx);
        const observerB = Object.assign(hostB, { cleanup: cleanupB });
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await triggerQuotaFailure(hostA);
          assert.deepEqual(hostA.activated, ["b"]);

          for (const index of order) {
            const observer = index === 0 ? hostA : observerB;
            observer.stream.push(switchedTo("b"));
            await settle(10);
          }

          await failQuotaStep(hostA, "s2", "m2");
          await waitFor(
            () => hostA.activated.length === 2,
            "chained activation to c",
          );
          assert.deepEqual(hostA.activated, ["b", "c"]);

          for (const index of order) {
            const observer = index === 0 ? hostA : observerB;
            observer.stream.push(switchedTo("c"));
            await settle(10);
          }

          await failQuotaStep(hostA, "s3", "m3");
          await waitFor(
            () => quotaOutcomes(reports).length >= 3,
            "exhausted quota outcome",
          );
          assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
          assert.deepEqual(hostA.activated, ["b", "c"]);
        } finally {
          await teardown(observerB);
          await teardown(hostA);
        }
      }
    },
  );

  test(
    "preserves an exhausted chain when a second observer receives a delayed notification for a passed credential",
    { timeout: 5000 },
    async () => {
      const hostA = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const hostB = createHost(connectionsFor(["a", "b", "c"]), "c");
      const plugin = await loadAdapter();
      const cleanupB = await plugin.setup(hostB.ctx);
      const observerB = Object.assign(hostB, { cleanup: cleanupB });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await buildExhaustedChain(hostA);

        // The delayed notification for B reaches the second observer while the
        // active credential is still the verified target C.
        observerB.stream.push(switchedTo("b"));
        await settle(20);

        const before = quotaOutcomes(reports).length;
        await failQuotaStep(hostA, "s3", "m3");
        await waitFor(
          () => quotaOutcomes(reports).length > before,
          "exhausted quota outcome",
        );
        assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
        assert.deepEqual(hostA.activated, ["b", "c"]);
      } finally {
        await teardown(observerB);
        await teardown(hostA);
      }
    },
  );

  test(
    "confirms active metadata asynchronously before resetting the chain for a historical notification",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      let hold: ReturnType<typeof holdNextActiveRead> | undefined;
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await buildExhaustedChain(host);

        const activeHold = holdNextActiveRead(host);
        hold = activeHold;
        const baseline = activeHold.reads();
        host.stream.push(switchedTo("b"));
        await waitFor(
          () => activeHold.reads() > baseline,
          "asynchronous active confirmation",
        );
        // The chain must stay intact until the confirmation read resolves.
        assert.equal(gate.excludedUntil.size, 2);

        activeHold.release(connectionFor("c"));
        await settle(20);

        const before = quotaOutcomes(reports).length;
        await failQuotaStep(host, "s3", "m3");
        await waitFor(
          () => quotaOutcomes(reports).length > before,
          "exhausted quota outcome",
        );
        assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        hold?.restore();
        await teardown(host);
      }
    },
  );

  test(
    "preserves exhausted chain history for a duplicate notification of the verified target after the marker TTL but before the chain TTL",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await buildExhaustedChain(host);

        host.clock.advance(31_000);
        assert.ok(
          gate.chainExpiresAt !== undefined &&
            gate.chainExpiresAt > host.clock.now(),
          "chain must still be live at 31s",
        );
        host.stream.push(switchedTo("c"));
        await settle(20);
        assert.equal(gate.pendingAutoSwitch, undefined);

        const before = quotaOutcomes(reports).length;
        await failQuotaStep(host, "s3", "m3");
        await waitFor(
          () => quotaOutcomes(reports).length > before,
          "exhausted quota outcome",
        );
        assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps older fixed exclusions when a manual return is confirmed by the active credential",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      try {
        await buildExhaustedChain(host);

        host.setActive("b");
        host.stream.push(switchedTo("b"));
        await settle(20);
        host.setActive("c");
        host.stream.push(switchedTo("c"));
        await settle(20);

        assert.equal(gate.excludedUntil.has("a"), true);
        assert.equal(gate.excludedUntil.has("b"), true);
        assert.equal(gate.excludedUntil.has("c"), false);
        assert.equal(gate.chainExpiresAt, undefined);

        await failQuotaStep(host, "s3", "m3");
        await settle(30);
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "preserves chain history when the historical confirmation active read is unavailable",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      let hold: ReturnType<typeof holdNextActiveRead> | undefined;
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await buildExhaustedChain(host);

        const activeHold = holdNextActiveRead(host);
        hold = activeHold;
        const baseline = activeHold.reads();
        host.stream.push(switchedTo("b"));
        await waitFor(
          () => activeHold.reads() > baseline,
          "asynchronous active confirmation",
        );
        activeHold.fail();
        await settle(20);

        const before = quotaOutcomes(reports).length;
        await failQuotaStep(host, "s3", "m3");
        await waitFor(
          () => quotaOutcomes(reports).length > before,
          "exhausted quota outcome",
        );
        assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        hold?.restore();
        await teardown(host);
      }
    },
  );

  test(
    "preserves chain history when the historical confirmation active read is obsolete",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      let hold: ReturnType<typeof holdNextActiveRead> | undefined;
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await buildExhaustedChain(host);

        const activeHold = holdNextActiveRead(host);
        hold = activeHold;
        const baseline = activeHold.reads();
        host.stream.push(switchedTo("b"));
        await waitFor(
          () => activeHold.reads() > baseline,
          "asynchronous active confirmation",
        );
        // The confirmation resolves after the active credential has moved on.
        activeHold.release(connectionFor("a"));
        await settle(20);

        const before = quotaOutcomes(reports).length;
        await failQuotaStep(host, "s3", "m3");
        await waitFor(
          () => quotaOutcomes(reports).length > before,
          "exhausted quota outcome",
        );
        assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        hold?.restore();
        await teardown(host);
      }
    },
  );

  test(
    "preserves chain history when the gate is invalidated while historical confirmation is pending",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      let hold: ReturnType<typeof holdNextActiveRead> | undefined;
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await buildExhaustedChain(host);

        const activeHold = holdNextActiveRead(host);
        hold = activeHold;
        const baseline = activeHold.reads();
        host.stream.push(switchedTo("b"));
        await waitFor(
          () => activeHold.reads() > baseline,
          "asynchronous active confirmation",
        );
        invalidate(gate);
        activeHold.release(connectionFor("b"));
        await settle(20);

        const before = quotaOutcomes(reports).length;
        await failQuotaStep(host, "s3", "m3");
        await waitFor(
          () => quotaOutcomes(reports).length > before,
          "exhausted quota outcome",
        );
        assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        hold?.restore();
        await teardown(host);
      }
    },
  );

  test(
    "keeps a newer pending auto-switch marker when an earlier activation fails",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      const gate = Reflect.get(globalThis, GATE_KEY) as {
        pendingAutoSwitch?: { id: string; expiresAt: number };
      };
      const ctx = host.ctx as {
        credential: { activate: (input: unknown) => Promise<void> };
      };
      const originalActivate = ctx.credential.activate;
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        const newer = {
          id: "c",
          expiresAt: host.clock.now() + 30_000,
        };
        ctx.credential.activate = async () => {
          gate.pendingAutoSwitch = newer;
          throw new Error("activation failed");
        };

        await failQuotaStep(host, "s1", "m1");
        await waitFor(
          () => quotaOutcomes(reports).length >= 1,
          "failed quota outcome",
        );
        assert.equal(quotaOutcomes(reports).at(-1), "failed");
        assert.equal(gate.pendingAutoSwitch, newer);
        assert.equal(gate.pendingAutoSwitch?.id, "c");
      } finally {
        ctx.credential.activate = originalActivate;
        await teardown(host);
      }
    },
  );

  // Bind a fresh request to the currently verified target without failing it:
  // the model.request hook records the credential snapshot, the step event pairs
  // it, and only the later step.failed carries the quota failure.
  async function bindFreshStep(
    host: Awaited<ReturnType<typeof setupAdapter>>,
    sessionID: string,
    assistantMessageID: string,
  ) {
    await host.modelRequest(sessionID, "primary");
    host.stream.push(stepStarted(sessionID, assistantMessageID));
    await settle(10);
  }

  test(
    "keeps a fresh B request bound across a duplicate B notification in either observer order",
    { timeout: 15000 },
    async () => {
      for (const order of [
        [0, 1],
        [1, 0],
      ] as const) {
        const hostA = await setupAdapter(
          connectionsFor(["a", "b", "c"]),
          "a",
          { fakeClock: true },
        );
        const hostB = createHost(connectionsFor(["a", "b", "c"]), "a");
        const plugin = await loadAdapter();
        const cleanupB = await plugin.setup(hostB.ctx);
        const observerB = Object.assign(hostB, { cleanup: cleanupB });
        const reports: unknown[] = [];
        const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await triggerQuotaFailure(hostA);
          assert.deepEqual(hostA.activated, ["b"]);

          await bindFreshStep(hostA, "s2", "m2");
          for (const index of order) {
            const observer = index === 0 ? hostA : observerB;
            observer.stream.push(switchedTo("b"));
            await settle(10);
          }

          // The duplicate is the plugin's own auto-switch echo, not a manual
          // switch: the live chain and its excluded predecessor survive.
          assert.ok(
            gate.chainExpiresAt !== undefined &&
              gate.chainExpiresAt > hostA.clock.now(),
            "chain must stay live across the duplicate notification",
          );
          assert.equal(gate.excludedUntil.has("a"), true);

          // The quota failure observed on the already bound request still
          // continues the chain instead of being suppressed.
          hostA.stream.push(stepFailed("s2", "m2"));
          await waitFor(
            () => hostA.activated.length === 2,
            "chained activation to c",
          );
          assert.deepEqual(hostA.activated, ["b", "c"]);
          assert.equal(quotaOutcomes(reports).at(-1), "activated");
        } finally {
          await teardown(observerB);
          await teardown(hostA);
        }
      }
    },
  );

  test(
    "continues to C from a bound B request when a duplicate B notification arrives after the marker TTL but inside the live chain TTL",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        await bindFreshStep(host, "s2", "m2");

        // Past the 30s auto-switch marker, still inside the 120s chain window.
        host.clock.advance(31_000);
        assert.ok(
          gate.chainExpiresAt !== undefined &&
            gate.chainExpiresAt > host.clock.now(),
          "chain must still be live at 31s",
        );
        assert.ok(
          gate.pendingAutoSwitch !== undefined,
          "the shared marker is still present before the duplicate",
        );

        host.stream.push(switchedTo("b"));
        await settle(20);
        assert.equal(gate.pendingAutoSwitch, undefined);
        assert.equal(
          gate.excludedUntil.has("a"),
          true,
          "an expired marker must not reset the live chain",
        );

        host.stream.push(stepFailed("s2", "m2"));
        await waitFor(
          () => host.activated.length === 2,
          "chained activation to c",
        );
        assert.deepEqual(host.activated, ["b", "c"]);
        assert.equal(quotaOutcomes(reports).at(-1), "activated");
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "resolves a deferred B quota snapshot after a duplicate B notification in either observer order",
    { timeout: 15000 },
    async () => {
      for (const order of [
        [0, 1],
        [1, 0],
      ] as const) {
        const hostA = await setupAdapter(
          connectionsFor(["a", "b", "c"]),
          "a",
          { fakeClock: true },
        );
        const hostB = createHost(connectionsFor(["a", "b", "c"]), "a");
        const plugin = await loadAdapter();
        const cleanupB = await plugin.setup(hostB.ctx);
        const observerB = Object.assign(hostB, { cleanup: cleanupB });
        const reports: unknown[] = [];
        let hold: ReturnType<typeof holdNextActiveRead> | undefined;
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await triggerQuotaFailure(hostA);
          assert.deepEqual(hostA.activated, ["b"]);

          // The fresh B request stays unresolved: its credential snapshot is
          // pending, so the quota failure below is deferred.
          const activeHold = holdNextActiveRead(hostA);
          hold = activeHold;
          const baseline = activeHold.reads();
          const bound = hostA.modelRequest("s2", "primary");
          await waitFor(
            () => activeHold.reads() > baseline,
            "pending binding read",
          );
          hostA.stream.push(stepStarted("s2", "m2"));
          await settle(10);
          hostA.stream.push(stepFailed("s2", "m2"));
          await settle(30);
          assert.deepEqual(hostA.activated, ["b"]);

          for (const index of order) {
            const observer = index === 0 ? hostA : observerB;
            observer.stream.push(switchedTo("b"));
            await settle(10);
          }

          activeHold.release(connectionFor("b"));
          await bound;
          await settle(20);
          await waitFor(
            () => hostA.activated.length === 2,
            "deferred chained activation to c",
          );
          assert.deepEqual(hostA.activated, ["b", "c"]);
          assert.equal(quotaOutcomes(reports).at(-1), "activated");
        } finally {
          hold?.restore();
          await teardown(observerB);
          await teardown(hostA);
        }
      }
    },
  );

  test(
    "permits C from B only after a delayed historical A confirmation resolves in either observer order",
    { timeout: 20000 },
    async () => {
      for (const order of [
        [0, 1],
        [1, 0],
      ] as const) {
        const hostA = await setupAdapter(
          connectionsFor(["a", "b", "c"]),
          "a",
          { fakeClock: true },
        );
        const hostB = createHost(connectionsFor(["a", "b", "c"]), "a");
        const plugin = await loadAdapter();
        const cleanupB = await plugin.setup(hostB.ctx);
        const observerB = Object.assign(hostB, { cleanup: cleanupB });
        const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
        const reports: unknown[] = [];
        const holds: Array<ReturnType<typeof holdNextActiveRead>> = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await triggerQuotaFailure(hostA);
          assert.deepEqual(hostA.activated, ["b"]);
          // Bound before the historical notifications, so the quota failure
          // below needs no further active read of its own.
          await bindFreshStep(hostA, "s2", "m2");

          hostA.clock.advance(31_000);

          // A delayed notification for the already excluded A is only decided
          // after one shared asynchronous active confirmation: whichever
          // observer sees the notification first holds the barrier and the
          // duplicate observer joins it instead of reading again.
          const holdA = holdNextActiveRead(hostA);
          const holdB = holdNextActiveRead(observerB);
          holds.push(holdA, holdB);
          const baseA = holdA.reads();
          const baseB = holdB.reads();
          for (const index of order) {
            const observer = index === 0 ? hostA : observerB;
            observer.stream.push(switchedTo("a"));
            await settle(10);
          }
          await waitFor(
            () => holdA.reads() > baseA || holdB.reads() > baseB,
            "pending historical confirmation",
            3000,
          );
          const startedOnA = holdA.reads() > baseA;
          const startedOnB = holdB.reads() > baseB;
          assert.equal(
            startedOnA !== startedOnB,
            true,
            "exactly one observer confirms the shared historical switch",
          );
          assert.ok(
            gate.historicalCheck !== undefined,
            "the shared barrier must be pending before resolution",
          );

          // While the confirmation is pending the chain must not be reset and
          // the observed quota failure must not activate a stale credential.
          hostA.stream.push(stepFailed("s2", "m2"));
          await settle(40);
          assert.deepEqual(hostA.activated, ["b"]);
          assert.ok(
            gate.chainExpiresAt !== undefined &&
              gate.chainExpiresAt > hostA.clock.now(),
          );
          assert.equal(gate.excludedUntil.has("a"), true);

          // The delayed read observes the live target B, so exactly one
          // continuation to C follows its resolution, with no second failure.
          // Only the observer that started the shared read is released; an
          // unused hold is removed so it cannot swallow the later rotation
          // read.
          if (startedOnA) holdA.release(connectionFor("b"));
          else holdA.restore();
          if (startedOnB) holdB.release(connectionFor("b"));
          else holdB.restore();
          await settle(40);
          await waitFor(
            () => hostA.activated.length === 2,
            "chained activation to c after resolution",
          );
          assert.deepEqual(hostA.activated, ["b", "c"]);
          assert.equal(quotaOutcomes(reports).at(-1), "activated");
        } finally {
          for (const activeHold of holds) activeHold.restore();
          await teardown(observerB);
          await teardown(hostA);
        }
      }
    },
  );

  test(
    "fails closed while the gate is busy during a duplicate notification and still permits C afterwards",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        await bindFreshStep(host, "s2", "m2");
        host.clock.advance(31_000);

        gate.busy = true;
        host.stream.push(switchedTo("a"));
        await settle(20);
        // An in-flight rotation makes the confirmation ambiguous: keep the
        // chain and decide nothing.
        assert.deepEqual(host.activated, ["b"]);
        assert.ok(
          gate.chainExpiresAt !== undefined &&
            gate.chainExpiresAt > host.clock.now(),
        );
        assert.equal(gate.excludedUntil.has("a"), true);
        assert.equal(
          gate.historicalCheck,
          undefined,
          "a busy gate must not install a pending confirmation",
        );
        // A quota failure observed while busy is refused, never applied.
        const outcomesBefore = quotaOutcomes(reports).length;
        host.stream.push(stepFailed("s2", "m2"));
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
        assert.equal(gate.busy, true);
        assert.equal(
          quotaOutcomes(reports).length,
          outcomesBefore,
          "a refusal while busy must not report a rotation",
        );

        gate.busy = false;
        await failQuotaStep(host, "s3", "m3");
        await waitFor(
          () => host.activated.length === 2,
          "chained activation to c",
        );
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        gate.busy = false;
        await teardown(host);
      }
    },
  );

  test(
    "keeps an unpaired credential-less A step from binding to a request created after the B auto echo",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        // The step exists before the switch, so it observes the old epoch and
        // carries no credential of its own.
        host.stream.push(stepStarted("s-old", "m-old"));
        await settle(10);

        await triggerQuotaFailure(host, "s-rotate", "m-rotate");
        assert.deepEqual(host.activated, ["b"]);
        host.stream.push(switchedTo("b"));
        await settle(10);

        // A request observed after the auto echo belongs to the new epoch and
        // must not pair with the stale step.
        await host.modelRequest("s-old", "primary");
        await settle(10);
        host.stream.push(stepFailed("s-old", "m-old"));
        await settle(30);

        assert.deepEqual(host.activated, ["b"]);
        assert.equal(
          lastReason(reports),
          "unmatched-no-request",
          "the stale step must stay unpaired instead of being reused",
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps an old A request from binding to a step created after the B auto echo",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        // The request is captured before the switch and observes the old epoch.
        await host.modelRequest("s-old", "primary");

        await triggerQuotaFailure(host, "s-rotate", "m-rotate");
        assert.deepEqual(host.activated, ["b"]);
        host.stream.push(switchedTo("b"));
        await settle(10);

        // The step starts after the auto echo, so the two observations must
        // never be paired in the other direction either.
        host.stream.push(stepStarted("s-old", "m-old"));
        await settle(10);
        host.stream.push(stepFailed("s-old", "m-old"));
        await settle(30);

        assert.deepEqual(host.activated, ["b"]);
        assert.equal(
          lastReason(reports),
          "unmatched-no-request",
          "the old request must not be bound across the epoch boundary",
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not let a duplicate step start promote a pre-echo step after the B auto echo",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        const staleStart = stepStarted("s-old", "m-old");
        host.stream.push(staleStart);
        await settle(10);

        await triggerQuotaFailure(host, "s-rotate", "m-rotate");
        assert.deepEqual(host.activated, ["b"]);
        host.stream.push(switchedTo("b"));
        await settle(10);
        await host.modelRequest("s-old", "primary");
        await settle(10);

        // Re-delivering the same step start must not refresh its epoch or bind
        // the fresh request to the old step.
        host.stream.push(staleStart);
        await settle(10);
        host.stream.push(stepFailed("s-old", "m-old"));
        await settle(30);

        assert.deepEqual(host.activated, ["b"]);
        assert.equal(lastReason(reports), "unmatched-no-request");
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not revive a pre-echo retry marker as a replacement request after the B auto echo",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(
          retryScheduled("s1", "m1", 1),
        );
        await settle(10);

        // The auto switch advances the epoch while keeping the local retry
        // marker alive, exactly the case the marker must not cross.
        await triggerQuotaFailure(host, "s-rotate", "m-rotate");
        assert.deepEqual(host.activated, ["b"]);
        host.stream.push(switchedTo("b"));
        await settle(10);

        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepEnded("s1", "m1"));
        await settle(15);
        // If the stale marker had rebound, this turn would be clean and would
        // rotate; instead the ambiguous session fails closed.
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m2"));
        await settle(40);

        assert.deepEqual(host.activated, ["b"]);
        assert.equal(lastReason(reports), "ambiguous");
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "preserves a same-epoch retry on the replacement credential after the B auto echo",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host, "s-rotate", "m-rotate");
        assert.deepEqual(host.activated, ["b"]);
        host.stream.push(switchedTo("b"));
        await settle(10);

        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(
          () => host.activated.length === 2,
          "chained activation after a same-epoch retry",
        );

        assert.deepEqual(host.activated, ["b", "c"]);
        assert.equal(quotaOutcomes(reports).at(-1), "activated");
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "resets chain history when a safe B step completes while a historical A check is pending",
    { timeout: 10000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      const reports: unknown[] = [];
      const holds: Array<ReturnType<typeof holdNextActiveRead>> = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        await bindFreshStep(host, "s2", "m2");

        const activeHold = holdNextActiveRead(host);
        holds.push(activeHold);
        const baseline = activeHold.reads();
        host.stream.push(switchedTo("a"));
        await waitFor(
          () => activeHold.reads() > baseline,
          "pending historical A confirmation",
          3000,
        );
        assert.ok(gate.historicalCheck !== undefined);

        // A verified successful stop on the replacement B is the qualified
        // stop that allows clearing history once the delayed A check is safe.
        host.stream.push(stepEnded("s2", "m2"));
        await settle(15);
        assert.equal(
          gate.historicalCheck?.resetOnSafe,
          true,
          "the safe replacement stop must be recorded on the barrier",
        );

        activeHold.release(connectionFor("b"));
        await waitFor(
          () => gate.historicalCheck === undefined,
          "confirmed historical A check",
          3000,
        );
        assert.equal(gate.excludedUntil.size, 1);
        assert.equal(gate.excludedUntil.has("a"), true);
        assert.equal(gate.excludedUntil.has("b"), false);
        assert.equal(gate.chainExpiresAt, undefined);

        // Without the reset the chain would be exhausted after C; with the
        // reset it starts again from A once A's fixed window closes.
        await failQuotaStep(host, "s3", "m3");
        await waitFor(
          () => host.activated.length === 2,
          "activation to c after reset",
        );
        assert.deepEqual(host.activated, ["b", "c"]);
        await failQuotaStep(host, "s4", "m4");
        await settle(30);
        assert.deepEqual(host.activated, ["b", "c"]);
      } finally {
        for (const activeHold of holds) activeHold.restore();
        await teardown(host);
      }
    },
  );

  test(
    "fails closed and increments the epoch when a separate B event conflicts with a pending historical A check",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      const reports: unknown[] = [];
      const holds: Array<ReturnType<typeof holdNextActiveRead>> = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        const epochBefore = gate.epoch;
        await bindFreshStep(host, "s2", "m2");

        const activeHold = holdNextActiveRead(host);
        holds.push(activeHold);
        const baseline = activeHold.reads();
        host.stream.push(switchedTo("a"));
        await waitFor(
          () => activeHold.reads() > baseline,
          "pending historical A confirmation",
          3000,
        );
        const conflicted = gate.historicalCheck;
        assert.ok(conflicted !== undefined);
        // A qualified stop had already been recorded for the safe case; an
        // unsafe settlement must discard it.
        conflicted.resetOnSafe = true;

        // A different B event object is not the recorded own-switch envelope,
        // so it conflicts while the historical check is unresolved.
        const separateB = switchedTo("b");
        host.stream.push(separateB);
        await settle(25);

        assert.equal(
          gate.epoch,
          epochBefore + 1,
          "the conflicting replay must invalidate the epoch",
        );
        assert.equal(gate.historicalCheck, undefined);
        assert.equal(
          conflicted.resetOnSafe,
          undefined,
          "an unsafe settlement must clear the recorded safe stop",
        );
        assert.equal(gate.excludedUntil.has("a"), true);
        assert.equal(
          gate.autoReplay?.events.has(separateB) ?? false,
          false,
          "a conflicting event must not be recorded as provable",
        );

        const outcomesBefore = quotaOutcomes(reports).length;
        host.stream.push(stepFailed("s2", "m2"));
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
        assert.equal(quotaOutcomes(reports).length, outcomesBefore);
        assert.equal(lastReason(reports), "retired");
      } finally {
        for (const activeHold of holds) {
          activeHold.release(connectionFor("b"));
          activeHold.restore();
        }
        await teardown(host);
      }
    },
  );

  // Two ESM instances of the adapter in one realm: the query string makes the
  // loader evaluate index.ts again, so it keeps its own module state while the
  // frozen gate symbol still resolves to one shared gate object. Settlement that
  // only passed through the creating instance's closures would strand the
  // captured promise until its snapshot timeout instead of failing the pending
  // confirmation immediately.
  test(
    "settles a pending historical A barrier from a conflicting manual event in a second ESM instance before A's held read resolves",
    { timeout: 5000 },
    async () => {
      resetSharedGate();
      setReporterCollector(undefined);
      setNumberLookup(undefined);
      const usageCalls: UsageCall[] = [];
      setUsageCollector((entry) => {
        usageCalls.push(entry);
      });

      const instanceA = await loadAdapterInstance("a");
      const instanceB = await loadAdapterInstance("b");
      assert.notEqual(
        instanceA,
        instanceB,
        "the instance query string must evaluate index.ts twice",
      );
      assert.notEqual(
        instanceA.default,
        instanceB.default,
        "each instance must own its plugin object",
      );
      assert.notEqual(
        instanceA.default.setup,
        instanceB.default.setup,
        "each instance must own its setup closure",
      );

      const hostA = createHost(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const cleanupA = await instanceA.default.setup(hostA.ctx);
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      assert.ok(gate !== undefined, "the first instance must publish the gate");
      const hostB = createHost(connectionsFor(["a", "b", "c"]), "c");
      const cleanupB = await instanceB.default.setup(hostB.ctx);
      const observerA = Object.assign(hostA, { cleanup: cleanupA });
      const observerB = Object.assign(hostB, { cleanup: cleanupB });
      const holds: Array<ReturnType<typeof holdNextActiveRead>> = [];
      try {
        assert.equal(
          Reflect.get(globalThis, GATE_KEY),
          gate,
          "the second instance must adopt the same gate object",
        );

        await triggerQuotaFailure(observerA);
        assert.deepEqual(observerA.activated, ["b"]);
        assert.equal(gate.lastActivatedID, "b");
        assert.equal(gate.excludedUntil.has("a"), true);
        assert.ok(
          (gate.chainExpiresAt ?? 0) > observerA.clock.now(),
          "the failover chain must still be live",
        );
        const epochBeforeConflict = gate.epoch;

        // Hold the historical confirmation's active read so the barrier can
        // only be resolved from outside the instance that installed it.
        const activeHold = holdNextActiveRead(observerA);
        holds.push(activeHold);
        const baseline = activeHold.reads();
        observerA.stream.push(switchedTo("a"));
        await waitFor(
          () => activeHold.reads() > baseline,
          "pending historical A confirmation",
          3000,
        );

        const barrier = gate.historicalCheck;
        if (barrier === undefined) {
          assert.fail("the historical check must install a barrier");
        }
        assert.equal(barrier.epoch, epochBeforeConflict);
        assert.equal(
          activeHold.started(),
          true,
          "A's active read must still be held",
        );
        const settledWith: boolean[] = [];
        void barrier.settled.then((value) => settledWith.push(value));
        const armedAt = observerA.clock.now();
        await settle(10);
        assert.deepEqual(
          settledWith,
          [],
          "the captured barrier must still be pending before the conflict",
        );

        // B sees an unrelated manual switch to a third profile while A's check
        // is unresolved: not the recorded own-switch envelope, so it conflicts.
        observerB.setActive("c");
        observerB.stream.push(switchedTo("c"));
        await settle(25);

        assert.deepEqual(
          settledWith,
          [false],
          "the conflicting manual event must settle the captured promise false",
        );
        assert.equal(
          activeHold.started(),
          true,
          "settlement must happen before A's held read is released",
        );
        assert.ok(
          observerA.clock.now() - armedAt < SNAPSHOT_TTL_MS,
          "settlement must happen well before the barrier timeout",
        );
        assert.equal(
          gate.historicalCheck,
          undefined,
          "the pending historical check must clear",
        );
        assert.equal(
          gate.epoch,
          epochBeforeConflict + 1,
          "the conflicting manual event must invalidate exactly once through the shared gate",
        );
        assert.deepEqual(
          observerA.activated,
          ["b"],
          "the conflicting event must not activate in A",
        );
        assert.deepEqual(
          observerB.activated,
          [],
          "the conflicting event must not activate in B",
        );
        const epochAfterConflict = gate.epoch;
        const switchedReported = usageCalls.filter(
          (call) => call.method === "switched",
        ).length;

        // Releasing A afterwards must find the barrier already gone: no stale
        // reset, no second invalidation and no activation.
        activeHold.release(connectionFor("c"));
        await settle(40);
        assert.equal(
          gate.epoch,
          epochAfterConflict,
          "the stale confirmation must not invalidate the epoch again",
        );
        assert.equal(gate.historicalCheck, undefined);
        assert.equal(
          gate.excludedUntil.size,
          1,
          "the stale confirmation must not alter live exclusions",
        );
        assert.equal(gate.excludedUntil.has("a"), true);
        assert.equal(gate.excludedUntil.has("b"), false);
        assert.equal(gate.chainExpiresAt, undefined);
        assert.equal(gate.lastActivatedID, "b");
        assert.deepEqual(observerA.activated, ["b"]);
        assert.deepEqual(observerB.activated, []);
        assert.deepEqual(
          settledWith,
          [false],
          "the barrier must settle exactly once, as unsafe",
        );
        assert.deepEqual(
          usageCalls
            .filter((call) => call.method === "switched")
            .slice(switchedReported),
          [],
          "the stale confirmation must not report a switch",
        );
      } finally {
        for (const activeHold of holds) activeHold.release(connectionFor("c"));
        for (const activeHold of holds) activeHold.restore();
        await teardown(observerB);
        await teardown(observerA);
      }
    },
  );

  test(
    "joins a pending historical A check only for the exact replayed B envelope and still continues to C",
    { timeout: 15000 },
    async () => {
      const hostA = await setupAdapter(
        connectionsFor(["a", "b", "c"]),
        "a",
        { fakeClock: true },
      );
      const hostB = createHost(connectionsFor(["a", "b", "c"]), "a");
      const plugin = await loadAdapter();
      const cleanupB = await plugin.setup(hostB.ctx);
      const observerB = Object.assign(hostB, { cleanup: cleanupB });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      const reports: unknown[] = [];
      const holds: Array<ReturnType<typeof holdNextActiveRead>> = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(hostA);
        assert.deepEqual(hostA.activated, ["b"]);
        const epochBefore = gate.epoch;

        // The first delivery is the plugin's own auto-switch echo and records
        // this exact envelope object as provable.
        const ownEnvelope = switchedTo("b");
        hostA.stream.push(ownEnvelope);
        await settle(10);
        assert.equal(gate.autoReplay?.events.has(ownEnvelope), true);
        observerB.setActive("b");

        await bindFreshStep(hostA, "s2", "m2");
        const activeHold = holdNextActiveRead(hostA);
        holds.push(activeHold);
        const baseline = activeHold.reads();
        hostA.stream.push(switchedTo("a"));
        await waitFor(
          () => activeHold.reads() > baseline,
          "pending historical A confirmation",
          3000,
        );
        const barrier = gate.historicalCheck;
        assert.ok(barrier !== undefined);

        // Re-delivering the identical own-switch envelope joins the shared
        // barrier instead of conflicting with it.
        observerB.stream.push(ownEnvelope);
        await settle(25);
        assert.equal(gate.historicalCheck, barrier);
        assert.equal(gate.epoch, epochBefore);
        assert.equal(gate.excludedUntil.has("a"), true);

        activeHold.release(connectionFor("b"));
        await settle(30);
        assert.equal(gate.historicalCheck, undefined);

        hostA.stream.push(stepFailed("s2", "m2"));
        await waitFor(
          () => hostA.activated.length === 2,
          "chained activation to c after envelope replay",
        );
        assert.deepEqual(hostA.activated, ["b", "c"]);
        assert.equal(quotaOutcomes(reports).at(-1), "activated");
      } finally {
        for (const activeHold of holds) activeHold.restore();
        await teardown(observerB);
        await teardown(hostA);
      }
    },
  );

  test(
    "replays the exact recorded B envelope after a safe historical reset without invalidating a fresh B request and switches to C",
    { timeout: 10000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      const reports: unknown[] = [];
      const holds: Array<ReturnType<typeof holdNextActiveRead>> = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);

        // Record the plugin's own auto-switch echo as a provable envelope.
        const ownEnvelope = switchedTo("b");
        host.stream.push(ownEnvelope);
        await settle(10);
        assert.equal(gate.autoReplay?.events.has(ownEnvelope), true);

        await bindFreshStep(host, "s2", "m2");
        const activeHold = holdNextActiveRead(host);
        holds.push(activeHold);
        const baseline = activeHold.reads();
        host.stream.push(switchedTo("a"));
        await waitFor(
          () => activeHold.reads() > baseline,
          "pending historical A confirmation",
          3000,
        );
        assert.ok(gate.historicalCheck !== undefined);

        // A safe B success while the historical A check is pending marks the
        // barrier so a confirmed safe result clears the chain and marker.
        host.stream.push(stepEnded("s2", "m2"));
        await settle(15);
        assert.equal(gate.historicalCheck?.resetOnSafe, true);

        activeHold.release(connectionFor("b"));
        await waitFor(
          () => gate.historicalCheck === undefined,
          "confirmed safe historical A check",
          3000,
        );
        assert.equal(gate.excludedUntil.size, 1);
        assert.equal(gate.excludedUntil.has("a"), true);
        assert.equal(gate.excludedUntil.has("b"), false);
        assert.equal(gate.chainExpiresAt, undefined);
        assert.equal(gate.pendingAutoSwitch, undefined);

        // Bind a fresh request on B after the reset, then replay the exact
        // still-recorded B envelope with no barrier present.
        const epochAfterReset = gate.epoch;
        await bindFreshStep(host, "s3", "m3");
        host.stream.push(ownEnvelope);
        await settle(25);
        assert.equal(
          gate.epoch,
          epochAfterReset,
          "the exact own-echo replay must not invalidate the fresh request",
        );
        assert.equal(gate.historicalCheck, undefined);

        host.stream.push(stepFailed("s3", "m3"));
        await waitFor(
          () => host.activated.length === 2,
          "chained activation to c after the exact replay",
        );
        assert.deepEqual(host.activated, ["b", "c"]);
        assert.equal(quotaOutcomes(reports).at(-1), "activated");
      } finally {
        for (const activeHold of holds) {
          activeHold.release(connectionFor("b"));
          activeHold.restore();
        }
        await teardown(host);
      }
    },
  );

  test(
    "aborts a busy rotation synchronously when a historical A notification arrives before its active read resolves",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      const reports: unknown[] = [];
      const holds: Array<ReturnType<typeof holdNextActiveRead>> = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        await bindFreshStep(host, "s2", "m2");

        // Hold the rotation's own active read: claiming busy and capturing
        // that read happen synchronously, before the conflicting event runs.
        const activeHold = holdNextActiveRead(host);
        holds.push(activeHold);
        const baseline = activeHold.reads();
        host.stream.push(stepFailed("s2", "m2"));
        await waitFor(
          () => activeHold.reads() > baseline,
          "rotation active read",
          3000,
        );
        assert.equal(gate.busy, true);

        host.stream.push(switchedTo("a"));
        await settle(25);
        assert.equal(
          gate.historicalCheck,
          undefined,
          "a busy gate must not install a barrier",
        );
        assert.deepEqual(host.activated, ["b"]);

        activeHold.release(connectionFor("b"));
        await settle(50);
        assert.deepEqual(
          host.activated,
          ["b"],
          "the invalidated rotation must not activate a stale credential",
        );
        assert.equal(quotaOutcomes(reports).at(-1), "stale");
      } finally {
        for (const activeHold of holds) activeHold.restore();
        await teardown(host);
      }
    },
  );

  test(
    "awaits an injected replacement historical barrier and continues only after the second settles",
    { timeout: 10000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        await bindFreshStep(host, "s2", "m2");

        const first = controlledHistoricalBarrier(gate);
        gate.historicalCheck = first.barrier;
        host.stream.push(stepFailed("s2", "m2"));
        await settle(15);
        assert.deepEqual(host.activated, ["b"]);
        assert.equal(gate.historicalCheck, first.barrier);

        // Swap synchronously before the first barrier is released, so the
        // waiter can only resume by observing the replacement.
        const second = controlledHistoricalBarrier(gate);
        gate.historicalCheck = second.barrier;
        first.resolve(true);
        await settle(30);
        assert.equal(gate.historicalCheck, second.barrier);
        assert.deepEqual(
          host.activated,
          ["b"],
          "no continuation may occur before the replacement settles",
        );

        second.resolve(true);
        await waitFor(
          () => host.activated.length === 2,
          "chained activation after the replacement settles",
        );
        assert.deepEqual(host.activated, ["b", "c"]);
        assert.equal(quotaOutcomes(reports).at(-1), "activated");
      } finally {
        if (gate.historicalCheck !== undefined) delete gate.historicalCheck;
        await teardown(host);
      }
    },
  );

  test(
    "bounds an injected replacement historical barrier by the original observation deadline",
    { timeout: 10000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        await bindFreshStep(host, "s2", "m2");

        const first = controlledHistoricalBarrier(gate);
        gate.historicalCheck = first.barrier;
        host.stream.push(stepFailed("s2", "m2"));
        await settle(15);
        const second = controlledHistoricalBarrier(gate);
        gate.historicalCheck = second.barrier;
        first.resolve(true);
        await settle(20);
        assert.equal(gate.historicalCheck, second.barrier);

        // The original snapshot deadline is fixed at failure observation time;
        // keep only the chain metadata alive so the deadline is the blocker.
        gate.chainExpiresAt = host.clock.now() + SNAPSHOT_TTL_MS * 2;
        host.clock.advance(SNAPSHOT_TTL_MS + 1);
        second.resolve(true);
        await settle(40);

        assert.deepEqual(host.activated, ["b"]);
        assert.equal(quotaOutcomes(reports).at(-1), "stale");
        assert.equal(gate.historicalCheck, undefined);
      } finally {
        if (gate.historicalCheck !== undefined) delete gate.historicalCheck;
        await teardown(host);
      }
    },
  );

  test(
    "fails closed when an injected replacement historical barrier settles false without an epoch change",
    { timeout: 10000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const gate = Reflect.get(globalThis, GATE_KEY) as Gate;
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        await bindFreshStep(host, "s2", "m2");

        const first = controlledHistoricalBarrier(gate);
        gate.historicalCheck = first.barrier;
        host.stream.push(stepFailed("s2", "m2"));
        await settle(15);
        const second = controlledHistoricalBarrier(gate);
        gate.historicalCheck = second.barrier;
        first.resolve(true);
        await settle(20);
        assert.equal(gate.historicalCheck, second.barrier);

        const epochBefore = gate.epoch;
        second.resolve(false);
        await settle(30);

        assert.equal(
          gate.epoch,
          epochBefore,
          "an explicit false settlement need not rebase the epoch",
        );
        assert.deepEqual(host.activated, ["b"]);
        assert.equal(quotaOutcomes(reports).at(-1), "stale");
        assert.equal(gate.historicalCheck, undefined);
      } finally {
        if (gate.historicalCheck !== undefined) delete gate.historicalCheck;
        await teardown(host);
      }
    },
  );
});

describe("goal resume adapter", () => {
  test(
    "waits while the goal is active and resumes a failure-related paused goal once without prompting",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        host.stream.push(
          goalChanged("s1", {
            id: "g1",
            status: "active",
            updatedAt: host.clock.now() + 5,
            reason: "",
          }),
        );
        await settle(15);
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(35);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);

        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 20, {
              reason: "The goal stopped after an error",
            }),
          ),
        );
        await waitFor(() => host.commands.length === 1, "goal resume command");
        assert.deepEqual(host.commands, [
          { sessionID: "s1", name: "goal", text: "resume" },
        ]);
        await settle(30);
        assert.equal(host.commands.length, 1);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "resumes a failure-related paused goal after the session failed via session.command only",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        const beforeGet = host.sessionGetCalls;
        const beforeContext = host.sessionContextCalls;
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10),
          ),
        );
        await waitFor(() => host.commands.length === 1, "goal resume command");
        await settle(30);
        assert.deepEqual(host.commands, [
          { sessionID: "s1", name: "goal", text: "resume" },
        ]);
        assert.equal(host.commands.length, 1);
        assert.equal(host.sessionCommandCalls, 1);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
        assert.equal(host.sessionGetCalls, beforeGet + 1);
        assert.equal(host.sessionContextCalls, beforeContext);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "resumes a failure-related goal even when the failed assistant step has nonempty content",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host, {
          messages: [
            recoveryUserMessage(),
            recoveryAssistantMessage("m1", {
              content: [{ type: "text", text: "partial answer" }],
            }),
          ],
        });
        await triggerQuotaFailure(host);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10, {
              reason: "The goal stopped after an error",
            }),
          ),
        );
        await waitFor(() => host.commands.length === 1, "goal resume command");
        await settle(30);
        assert.deepEqual(host.commands, [
          { sessionID: "s1", name: "goal", text: "resume" },
        ]);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not resume a manually paused goal",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10, {
              reason: "Paused by the user",
            }),
          ),
        );
        await settle(30);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(35);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not resume a failure-related paused goal with an old updatedAt",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() - 1000),
          ),
        );
        await settle(30);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(35);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "clears pending recovery without resuming when the goal completes",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        host.stream.push(
          goalChanged("s1", {
            id: "g1",
            status: "complete",
            updatedAt: host.clock.now() + 10,
            reason: "done",
          }),
        );
        await settle(30);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(35);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "clears pending recovery without resuming when a seen goal becomes null",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        host.stream.push(
          goalChanged("s1", {
            id: "g1",
            status: "active",
            updatedAt: host.clock.now() + 5,
            reason: "",
          }),
        );
        await settle(20);
        host.stream.push(goalChanged("s1", null));
        await settle(30);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(35);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps the claim and does not retry or fall back to prompt when the goal command fails",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        host.sessionConfig.command = () => {
          throw new Error("goal resume rejected");
        };
        await triggerQuotaFailure(host);
        const goal = pausedFailureGoal(host.clock.now() + 10);
        host.stream.push(goalChanged("s1", goal));
        await waitFor(
          () => host.sessionCommandCalls === 1,
          "failed goal command",
        );
        await settle(30);
        host.stream.push(goalChanged("s1", goal));
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(40);
        assert.equal(host.sessionCommandCalls, 1);
        assert.equal(host.commands.length, 1);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not resume a goal when the active credential target changed",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        host.setActive("c");
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10),
          ),
        );
        await settle(40);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(30);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "does not resume a failure-related goal after the recovery deadline expires",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        host.clock.advance(RECOVERY_TIMEOUT_MS);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10),
          ),
        );
        await settle(40);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "cleanup cancels pending goal resume work",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        await host.cleanup();
        host.clock.advance(600);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10),
          ),
        );
        host.stream.push(sessionIdle("s1"));
        await settle(560);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
      } finally {
        await teardown(host);
      }
    },
  );
});

describe("chained goal failover adapter", () => {
  test(
    "resumes a paused goal once on B then switches and resumes once on C after B fails and pauses again",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        host.stream.push(
          goalChanged("s1", {
            id: "g1",
            status: "active",
            updatedAt: host.clock.now() + 5,
            reason: "",
          }),
        );
        await settle(15);
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);

        host.clock.advance(600);
        host.stream.push(
          goalChanged("s1", pausedFailureGoal(host.clock.now() + 20)),
        );
        await waitFor(() => host.commands.length === 1, "first goal resume");
        await settle(30);
        assert.deepEqual(host.commands, [
          { sessionID: "s1", name: "goal", text: "resume" },
        ]);
        assert.equal(host.prompts.length, 0);

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m2"));
        await waitFor(
          () => host.activated.length === 2,
          "chained goal activation",
        );
        assert.deepEqual(host.activated, ["b", "c"]);

        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 1000, {
              reason: "The goal stopped after an error",
            }),
          ),
        );
        await waitFor(() => host.commands.length === 2, "second goal resume");
        await settle(40);
        assert.equal(host.commands.length, 2);
        assert.deepEqual(host.commands[1], {
          sessionID: "s1",
          name: "goal",
          text: "resume",
        });
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);

        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(40);
        assert.equal(host.commands.length, 2);
      } finally {
        await teardown(host);
      }
    },
  );
});

describe("continuation adapter pre-review regressions", () => {
  async function expectRecoveryPrompt(messages: unknown[]) {
    const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
      fakeClock: true,
    });
    try {
      await armHealthyRecovery(host, { messages });
      await triggerQuotaFailure(host);
      host.clock.advance(600);
      host.stream.push(sessionIdle("s1"));
      await waitFor(
        () => host.prompts.length === 1,
        "recovery-origin prompt",
      );
      await settle(40);
      assert.ok(host.sessionContextCalls >= 1, "expected context inspection");
      assert.equal(host.prompts.length, 1);
      assert.equal(host.sessionPromptCalls, 1);
      assert.deepEqual(
        host.prompts[0],
        expectedRecoveryAdmission("s1", "u1", "m1"),
      );
    } finally {
      await teardown(host);
    }
  }

  test(
    "resumes once when a paused goal changes during a delayed rotation activation",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const ctx = host.ctx as {
        credential: {
          activate: (input: unknown) => Promise<unknown>;
        };
      };
      const originalActivate = ctx.credential.activate;
      try {
        await armHealthyRecovery(host);
        let activationStarted = false;
        let release!: () => void;
        const activationGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        ctx.credential.activate = async (input: unknown) => {
          activationStarted = true;
          await activationGate;
          return await originalActivate(input);
        };
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(
          () => activationStarted,
          "delayed activation start",
          1000,
        );
        host.clock.advance(200);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10),
          ),
        );
        await settle(20);
        host.clock.advance(150);
        assert.deepEqual(host.activated, []);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);

        release();
        await waitFor(
          () => host.activated.length === 1,
          "delayed activation completion",
        );
        await waitFor(
          () => host.commands.length === 1,
          "goal resume after delayed activation",
        );
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
        assert.equal(host.commands.length, 1);
        assert.deepEqual(host.commands[0], {
          sessionID: "s1",
          name: "goal",
          text: "resume",
        });
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        ctx.credential.activate = originalActivate;
        await teardown(host);
      }
    },
  );

  test(
    "prompts for a recovery-origin user message whose text equals RECOVERY_TEXT without metadata",
    { timeout: 3000 },
    async () => {
      await expectRecoveryPrompt([
        {
          info: { role: "user", id: "u1" },
          content: [{ type: "text", text: RECOVERY_TEXT }],
        },
        recoveryAssistantMessage("m1"),
      ]);
    },
  );

  test(
    "prompts for a recovery-origin marker nested under payload.metadata",
    { timeout: 3000 },
    async () => {
      await expectRecoveryPrompt([
        {
          info: {
            role: "user",
            id: "u1",
            payload: { metadata: { openaiOAuthRecovery: 1 } },
          },
        },
        recoveryAssistantMessage("m1"),
      ]);
      await expectRecoveryPrompt([
        {
          info: { role: "user", id: "u1" },
          payload: { metadata: { openaiOAuthRecovery: 1 } },
        },
        recoveryAssistantMessage("m1"),
      ]);
    },
  );

  test(
    "prompts for a top-level recovery metadata marker like a normal user message",
    { timeout: 3000 },
    async () => {
      await expectRecoveryPrompt([
        {
          info: { role: "user", id: "u1" },
          metadata: { openaiOAuthRecovery: 1 },
        },
        recoveryAssistantMessage("m1"),
      ]);
      await expectRecoveryPrompt([
        recoveryUserMessage("u1", true),
        recoveryAssistantMessage("m1"),
      ]);
    },
  );
});

describe("continuation adapter latest review regressions", () => {
  function delayActivation(host: Awaited<ReturnType<typeof setupAdapter>>) {
    const ctx = host.ctx as {
      credential: {
        activate: (input: unknown) => Promise<unknown>;
      };
    };
    const original = ctx.credential.activate;
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ctx.credential.activate = async (input: unknown) => {
      started = true;
      await gate;
      return await original(input);
    };
    return {
      started: () => started,
      release: () => release(),
      restore: () => {
        ctx.credential.activate = original;
      },
    };
  }

  test(
    "does not resume or prompt when a known active goal becomes null during delayed rotation",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const delay = delayActivation(host);
      try {
        await armHealthyRecovery(host);
        host.stream.push(
          goalChanged("s1", {
            id: "g1",
            status: "active",
            updatedAt: host.clock.now() + 5,
            reason: "",
          }),
        );
        await settle(15);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(
          () => delay.started(),
          "delayed activation start",
          1000,
        );
        host.clock.advance(200);
        host.stream.push(goalChanged("s1", null));
        await settle(20);
        host.clock.advance(150);
        delay.release();
        await waitFor(
          () => host.activated.length === 1,
          "delayed activation completion",
        );
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(50);
        assert.deepEqual(host.activated, ["b"]);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        delay.restore();
        await teardown(host);
      }
    },
  );

  test(
    "does not resume or prompt when a different paused goal replaces the known goal id after failure",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        host.stream.push(
          goalChanged("s1", {
            id: "g1",
            status: "active",
            updatedAt: host.clock.now() + 5,
            reason: "",
          }),
        );
        await settle(15);
        await triggerQuotaFailure(host);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10, { id: "g2" }),
          ),
        );
        await settle(40);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(40);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "resumes once when a known active goal pauses during delayed rotation",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const delay = delayActivation(host);
      try {
        await armHealthyRecovery(host);
        host.stream.push(
          goalChanged("s1", {
            id: "g1",
            status: "active",
            updatedAt: host.clock.now() + 5,
            reason: "",
          }),
        );
        await settle(15);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(
          () => delay.started(),
          "delayed activation start",
          1000,
        );
        host.clock.advance(200);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10, { id: "g1" }),
          ),
        );
        await settle(20);
        host.clock.advance(150);
        delay.release();
        await waitFor(
          () => host.activated.length === 1,
          "delayed activation completion",
        );
        await waitFor(
          () => host.commands.length === 1,
          "goal resume after delayed activation",
        );
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
        assert.equal(host.commands.length, 1);
        assert.deepEqual(host.commands[0], {
          sessionID: "s1",
          name: "goal",
          text: "resume",
        });
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        delay.restore();
        await teardown(host);
      }
    },
  );

  test(
    "rechecks and prompts once when session.idle arrives during async snapshot inspection",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        let idle = false;
        let contextStarted = false;
        let releaseContext!: (value: unknown) => void;
        const contextGate = new Promise((resolve) => {
          releaseContext = resolve;
        });
        host.sessionConfig.get = () =>
          recoverySessionRecord("s1", {
            time: idle
              ? { busy: 1000, idle: 2000 }
              : { busy: 2000, idle: 1000 },
          });
        host.sessionConfig.context = () => {
          if (!contextStarted) {
            contextStarted = true;
            return contextGate;
          }
          return recoveryContext();
        };
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(
          () => contextStarted,
          "context inspection start",
          1000,
        );
        idle = true;
        host.stream.push(sessionIdle("s1"));
        await settle(15);
        releaseContext(recoveryContext());
        await waitFor(
          () => host.prompts.length === 1,
          "rechecked recovery prompt",
          300,
        );
        await settle(30);
        assert.equal(host.prompts.length, 1);
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
      } finally {
        await teardown(host);
      }
    },
  );

  function installFinalActiveDelay(
    host: Awaited<ReturnType<typeof setupAdapter>>,
  ) {
    const ctx = host.ctx as {
      integration: {
        connection: {
          active: (integrationID: string) => Promise<unknown>;
        };
      };
    };
    const originalActive = ctx.integration.connection.active;
    let contextCalls = 0;
    let delayNextActive = false;
    let delayedOnce = false;
    let finalActiveStarted = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    host.sessionConfig.context = () => {
      contextCalls += 1;
      if (contextCalls === 2) delayNextActive = true;
      return recoveryContext();
    };
    ctx.integration.connection.active = async (integrationID: string) => {
      const result = await originalActive(integrationID);
      if (
        integrationID === "openai" &&
        delayNextActive &&
        !delayedOnce
      ) {
        delayedOnce = true;
        finalActiveStarted = true;
        await gate;
      }
      return result;
    };
    return {
      started: () => finalActiveStarted,
      release: () => release(),
      restore: () => {
        ctx.integration.connection.active = originalActive;
      },
    };
  }

  test(
    "prevents admission when a new same-session model.request arrives during the final active lookup",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        host.sessionConfig.get = () => recoverySessionRecord("s1");
        const activeDelay = installFinalActiveDelay(host);
        try {
          await triggerQuotaFailure(host);
          host.clock.advance(600);
          host.stream.push(sessionIdle("s1"));
          await waitFor(
            () => activeDelay.started(),
            "final active lookup",
            1000,
          );
          await host.modelRequest("s1", "primary");
          await settle(10);
          activeDelay.release();
          await settle(60);
          assert.equal(host.prompts.length, 0);
          host.clock.advance(600);
          host.stream.push(sessionIdle("s1"));
          await settle(40);
          assert.equal(host.prompts.length, 0);
          assert.equal(host.sessionPromptCalls, 0);
        } finally {
          activeDelay.restore();
        }
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "prevents admission when a same-session step.started arrives during the final active lookup",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        host.sessionConfig.get = () => recoverySessionRecord("s1");
        const activeDelay = installFinalActiveDelay(host);
        try {
          await triggerQuotaFailure(host);
          host.clock.advance(600);
          host.stream.push(sessionIdle("s1"));
          await waitFor(
            () => activeDelay.started(),
            "final active lookup",
            1000,
          );
          host.stream.push(stepStarted("s1", "m-new"));
          await settle(20);
          activeDelay.release();
          await settle(60);
          assert.equal(host.prompts.length, 0);
          host.clock.advance(600);
          host.stream.push(sessionIdle("s1"));
          await settle(40);
          assert.equal(host.prompts.length, 0);
          assert.equal(host.sessionPromptCalls, 0);
        } finally {
          activeDelay.restore();
        }
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "still sends the first admission when events fire after the pending recovery is detached",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        let emitted = false;
        host.sessionConfig.prompt = () => {
          if (emitted) return undefined;
          emitted = true;
          host.stream.push(stepStarted("s1", "m-admission"));
          host.stream.push(sessionIdle("s1"));
          void host.modelRequest("s1", "primary");
          return undefined;
        };
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(() => host.prompts.length === 1, "first admission send");
        await settle(40);
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
        await settle(60);
        assert.equal(host.prompts.length, 1);
        assert.equal(host.sessionPromptCalls, 1);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "fails closed without prompt or goal command when a newer busy timestamp conflicts with a trailing idle message",
    { timeout: 3000 },
    async () => {
      const idleContext = [
        recoveryUserMessage(),
        recoveryAssistantMessage(),
        { info: { role: "idle" } },
      ];
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host, {
          session: { time: { busy: 2000, idle: 1000 } },
          messages: idleContext,
        });
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(50);
        assert.ok(host.sessionGetCalls >= 1);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
        assert.equal(host.commands.length, 0);
      } finally {
        await teardown(host);
      }

      const goalHost = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(goalHost, {
          session: { time: { busy: 2000, idle: 1000 } },
          messages: idleContext,
        });
        await triggerQuotaFailure(goalHost);
        goalHost.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(goalHost.clock.now() + 10),
          ),
        );
        await settle(40);
        assert.equal(goalHost.commands.length, 0);
        assert.equal(goalHost.prompts.length, 0);
        assert.equal(goalHost.sessionPromptCalls, 0);
      } finally {
        await teardown(goalHost);
      }
    },
  );

  test(
    "does not resume or prompt when an older failure-related paused goal event races a newer manual paused goal",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 1000, {
              reason: "Paused by the user",
            }),
          ),
        );
        await settle(20);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10, {
              reason: "The session failed: provider.chatgpt-limit",
            }),
          ),
        );
        await settle(40);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(40);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "defers goal resume while session reports newer busy than idle, then resumes once on later idle event",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host, {
          session: { time: { busy: 2000, idle: 1000 } },
        });
        await triggerQuotaFailure(host);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10),
          ),
        );
        await settle(30);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);

        host.sessionConfig.get = () => recoverySessionRecord("s1");
        host.clock.advance(100);
        host.stream.push(sessionIdle("s1"));
        await waitFor(
          () => host.commands.length === 1,
          "goal resume after valid idle event",
          1000,
        );
        await settle(30);
        assert.deepEqual(host.commands, [
          { sessionID: "s1", name: "goal", text: "resume" },
        ]);
        assert.equal(host.commands.length, 1);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "prevents goal resume and generic prompt after new same-session activity during delayed activation",
    { timeout: 3000 },
    async () => {
      const goalHost = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const goalDelay = delayActivation(goalHost);
      try {
        await armHealthyRecovery(goalHost);
        goalHost.stream.push(
          goalChanged("s1", {
            id: "g1",
            status: "active",
            updatedAt: goalHost.clock.now() + 5,
            reason: "",
          }),
        );
        await settle(15);
        await goalHost.modelRequest("s1", "primary");
        goalHost.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        goalHost.stream.push(stepFailed("s1", "m1"));
        await waitFor(
          () => goalDelay.started(),
          "goal delayed activation start",
          1000,
        );
        goalHost.clock.advance(100);
        goalHost.stream.push(stepStarted("s1", "m-activity"));
        await settle(15);
        goalHost.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(goalHost.clock.now() + 10, { id: "g1" }),
          ),
        );
        await settle(15);
        goalHost.clock.advance(100);
        goalDelay.release();
        await waitFor(
          () => goalHost.activated.length === 1,
          "goal delayed activation completion",
        );
        goalHost.clock.advance(600);
        goalHost.stream.push(sessionIdle("s1"));
        await settle(50);
        assert.deepEqual(goalHost.activated, ["b"]);
        assert.equal(goalHost.commands.length, 0);
        assert.equal(goalHost.prompts.length, 0);
        assert.equal(goalHost.sessionPromptCalls, 0);
      } finally {
        goalDelay.restore();
        await teardown(goalHost);
      }

      const promptHost = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const promptDelay = delayActivation(promptHost);
      try {
        await armHealthyRecovery(promptHost);
        await promptHost.modelRequest("s1", "primary");
        promptHost.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        promptHost.stream.push(stepFailed("s1", "m1"));
        await waitFor(
          () => promptDelay.started(),
          "prompt delayed activation start",
          1000,
        );
        promptHost.clock.advance(100);
        await promptHost.modelRequest("s1", "primary");
        promptHost.clock.advance(100);
        promptDelay.release();
        await waitFor(
          () => promptHost.activated.length === 1,
          "prompt delayed activation completion",
        );
        promptHost.clock.advance(600);
        promptHost.stream.push(sessionIdle("s1"));
        await settle(50);
        assert.deepEqual(promptHost.activated, ["b"]);
        assert.equal(promptHost.commands.length, 0);
        assert.equal(promptHost.prompts.length, 0);
        assert.equal(promptHost.sessionPromptCalls, 0);
      } finally {
        promptDelay.restore();
        await teardown(promptHost);
      }
    },
  );

  test(
    "does not send goal command or generic prompt when the active target changes during final session lookup",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        await triggerQuotaFailure(host);
        let getStarted = false;
        let releaseGet!: (value: unknown) => void;
        const getGate = new Promise((resolve) => {
          releaseGet = resolve;
        });
        host.sessionConfig.get = () => {
          getStarted = true;
          return getGate;
        };
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10),
          ),
        );
        await waitFor(
          () => getStarted,
          "goal session lookup",
          1000,
        );
        host.setActive("c");
        host.stream.push({
          ...credentialSwitched(),
          data: { integrationID: "openai", credentialID: "c" },
        });
        await settle(15);
        releaseGet(recoverySessionRecord("s1"));
        await settle(50);
        assert.equal(host.commands.length, 0);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        await teardown(host);
      }

      const genericHost = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(genericHost);
        await triggerQuotaFailure(genericHost);
        let getCalls = 0;
        let secondStarted = false;
        let releaseSecond!: (value: unknown) => void;
        const secondGate = new Promise((resolve) => {
          releaseSecond = resolve;
        });
        genericHost.sessionConfig.get = () => {
          getCalls += 1;
          if (getCalls === 2) {
            secondStarted = true;
            return secondGate;
          }
          return recoverySessionRecord("s1");
        };
        genericHost.clock.advance(600);
        genericHost.stream.push(sessionIdle("s1"));
        await waitFor(
          () => secondStarted,
          "generic second session lookup",
          1000,
        );
        genericHost.setActive("c");
        genericHost.stream.push({
          ...credentialSwitched(),
          data: { integrationID: "openai", credentialID: "c" },
        });
        await settle(15);
        releaseSecond(recoverySessionRecord("s1"));
        await settle(50);
        assert.equal(genericHost.commands.length, 0);
        assert.equal(genericHost.prompts.length, 0);
        assert.equal(genericHost.sessionPromptCalls, 0);
      } finally {
        await teardown(genericHost);
      }
    },
  );

  test(
    "routes a goal arriving during the final active lookup without sending a generic prompt",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const ctx = host.ctx as {
        integration: {
          connection: {
            active: (integrationID: string) => Promise<unknown>;
          };
        };
      };
      const originalActive = ctx.integration.connection.active;
      let contextCalls = 0;
      let activeAfterSecondContext = 0;
      let finalActiveStarted = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      ctx.integration.connection.active = async (integrationID: string) => {
        const result = await originalActive(integrationID);
        if (integrationID === "openai" && contextCalls >= 2) {
          activeAfterSecondContext += 1;
          if (activeAfterSecondContext === 2) {
            finalActiveStarted = true;
            await gate;
          }
        }
        return result;
      };
      try {
        await armHealthyRecovery(host);
        host.sessionConfig.context = () => {
          contextCalls += 1;
          return recoveryContext();
        };
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await waitFor(
          () => finalActiveStarted,
          "final active lookup",
          1000,
        );
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10),
          ),
        );
        await settle(20);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.commands.length, 0);
        release();
        await waitFor(
          () => host.commands.length === 1,
          "goal resume after final lookup",
          1000,
        );
        await settle(50);
        assert.equal(host.commands.length, 1);
        assert.deepEqual(host.commands[0], {
          sessionID: "s1",
          name: "goal",
          text: "resume",
        });
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
      } finally {
        ctx.integration.connection.active = originalActive;
        await teardown(host);
      }
    },
  );
});

describe("continuation adapter retry regressions", () => {
  const retryScheduled = (
    sessionID: string,
    assistantMessageID: string,
    attempt = 1,
    at = Date.now(),
    extra: Record<string, unknown> = {},
  ) => ({
    id: `evt-${sessionID}-${assistantMessageID}-retry-${attempt}-${Math.random()}`,
    created: Date.now(),
    type: "session.retry.scheduled",
    data: { sessionID, assistantMessageID, attempt, at, ...extra },
  });

  test(
    "rotates once when a scheduled retry replaces the same-step request after step start",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(5);
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length === 1, "activation");
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "rotates once when a scheduled retry replaces the same-step request before step start",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length === 1, "activation");
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "rotates once across multiple scheduled retry attempts on the same step",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(retryScheduled("s1", "m1", 2));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length === 1, "activation");
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps a late retry marker after a competing request ambiguous with no rotation",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "fails closed for retry markers naming a wrong step or session",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(retryScheduled("s1", "m-wrong", 1));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }

      const sessionHost = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        sessionHost.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await sessionHost.modelRequest("s1", "primary");
        sessionHost.stream.push(retryScheduled("s2", "m1", 1));
        await settle(10);
        await sessionHost.modelRequest("s1", "primary");
        await settle(10);
        sessionHost.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(sessionHost.activated, []);
      } finally {
        await teardown(sessionHost);
      }
    },
  );

  test(
    "fails closed for a retry marker across a credential switch epoch",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        host.stream.push(credentialSwitched());
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "fails closed for a duplicate retry attempt after the first replacement request",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "fails closed for a competing request after a valid retry replacement",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "ignores a late credential read from the superseded first request snapshot",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      const ctx = host.ctx as {
        integration: {
          connection: {
            active: (integrationID: string) => Promise<unknown>;
          };
        };
      };
      const originalActive = ctx.integration.connection.active;
      let firstRead = true;
      let firstStarted = false;
      let releaseFirst!: (value: unknown) => void;
      const firstGate = new Promise((resolve) => {
        releaseFirst = resolve;
      });
      ctx.integration.connection.active = async (integrationID: string) => {
        if (integrationID === "openai" && firstRead) {
          firstRead = false;
          firstStarted = true;
          return await firstGate;
        }
        return await originalActive(integrationID);
      };
      try {
        const firstRequest = host.modelRequest("s1", "primary");
        await waitFor(
          () => firstStarted,
          "first active read",
          1000,
        );
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        releaseFirst(connectionFor("c"));
        await firstRequest;
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length === 1, "activation");
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        ctx.integration.connection.active = originalActive;
        await teardown(host);
      }
    },
  );

  test(
    "rotates a fresh turn after an ambiguous turn drains and ignores old terminal replay",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m-old1"));
        await settle(10);
        host.stream.push(stepStarted("s1", "m-old2"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-old1"));
        await settle(30);
        assert.deepEqual(host.activated, []);
        host.stream.push(stepEnded("s1", "m-old2"));
        await settle(20);
        host.stream.push(stepFailed("s1", "m-old1"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        host.stream.push(sessionIdle("s1"));
        await settle(15);
        host.stream.push(stepFailed("s1", "m-old1"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m-fresh"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-fresh"));
        await waitFor(() => host.activated.length === 1, "activation");
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "ignores a retry marker scheduled before the live bound request exists",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }

      const stepHost = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        stepHost.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        stepHost.stream.push(retryScheduled("s1", "m1", 1));
        await settle(10);
        await stepHost.modelRequest("s1", "primary");
        await settle(10);
        await stepHost.modelRequest("s1", "primary");
        await settle(10);
        stepHost.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(stepHost.activated, []);
      } finally {
        await teardown(stepHost);
      }
    },
  );

  test(
    "ignores unknown extra retry marker fields while still coalescing the bound retry",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(
          retryScheduled("s1", "m1", 1, Date.now(), {
            requestID: 9999,
            unexpected: "ignored",
          }),
        );
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length === 1, "activation");
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "ignores a model request that arrives before the scheduled retry marker time",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(retryScheduled("s1", "m1", 1, Date.now() + 500));
        await settle(10);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "clamps far-future retry marker time so it expires within the snapshot TTL",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        await host.modelRequest("s1", "primary");
        host.stream.push(
          retryScheduled("s1", "m1", 1, host.clock.now() + 10_000_000),
        );
        await settle(10);
        host.clock.advance(SNAPSHOT_TTL_MS + 1);
        await host.modelRequest("s1", "primary");
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps an ambiguously drained session quarantined while a clean new session rotates",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        host.stream.push(stepStarted("s1", "m-old1"));
        await settle(10);
        host.stream.push(stepStarted("s1", "m-old2"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-old1"));
        await settle(20);
        host.stream.push(stepEnded("s1", "m-old2"));
        await settle(20);
        assert.deepEqual(host.activated, []);

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m-fresh"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m-fresh"));
        await settle(30);
        assert.deepEqual(host.activated, []);

        await host.modelRequest("s2", "primary");
        host.stream.push(stepStarted("s2", "m-s2"));
        await settle(10);
        host.stream.push(stepFailed("s2", "m-s2"));
        await waitFor(() => host.activated.length === 1, "clean session activation");
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );
});

describe("continuation adapter pending snapshot regressions", () => {
  function delayFirstActive(
    host: Awaited<ReturnType<typeof setupAdapter>>,
  ) {
    const ctx = host.ctx as {
      integration: {
        connection: {
          active: (integrationID: string) => Promise<unknown>;
        };
      };
    };
    const original = ctx.integration.connection.active;
    let first = true;
    let started = false;
    let release!: (value: unknown) => void;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    ctx.integration.connection.active = async (integrationID: string) => {
      if (integrationID === "openai" && first) {
        first = false;
        started = true;
        return await gate;
      }
      return await original(integrationID);
    };
    return {
      started: () => started,
      release: (value: unknown) => release(value),
      restore: () => {
        ctx.integration.connection.active = original;
      },
    };
  }

  test(
    "defers a pending quota failure until the deferred active snapshot resolves and rotates once",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      const delay = delayFirstActive(host);
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        const firstRequest = host.modelRequest("s1", "primary");
        await waitFor(
          () => delay.started(),
          "deferred active lookup",
          1000,
        );
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(40);
        assert.deepEqual(host.activated, []);
        assert.equal(
          reports.some(
            (event) =>
              (event as { reason?: string }).reason === "quota" ||
              ((event as { reason?: string }).reason ?? "").startsWith(
                "unmatched",
              ),
          ),
          false,
        );
        delay.release(connectionFor("a"));
        await firstRequest;
        await settle(10);
        await waitFor(
          () => host.activated.length === 1,
          "deferred rotation",
          1000,
        );
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        delay.restore();
        await teardown(host);
      }
    },
  );

  test(
    "preserves the original failure time for goal recovery after a deferred pending quota",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const delay = delayFirstActive(host);
      try {
        await armHealthyRecovery(host);
        const firstRequest = host.modelRequest("s1", "primary");
        await waitFor(
          () => delay.started(),
          "deferred active lookup",
          1000,
        );
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(20);
        host.clock.advance(100);
        host.stream.push(
          goalChanged(
            "s1",
            pausedFailureGoal(host.clock.now() + 10),
          ),
        );
        await settle(15);
        host.clock.advance(100);
        delay.release(connectionFor("a"));
        await firstRequest;
        await waitFor(() => host.activated.length === 1, "deferred rotation");
        await waitFor(
          () => host.commands.length === 1,
          "goal resume after deferred quota",
        );
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
        assert.deepEqual(host.commands, [
          { sessionID: "s1", name: "goal", text: "resume" },
        ]);
        assert.equal(host.prompts.length, 0);
      } finally {
        delay.restore();
        await teardown(host);
      }
    },
  );

  test(
    "does not rotate when a pending quota snapshot resolves after a credential switch",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      const delay = delayFirstActive(host);
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        const firstRequest = host.modelRequest("s1", "primary");
        await waitFor(
          () => delay.started(),
          "deferred active lookup",
          1000,
        );
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(20);
        host.stream.push(credentialSwitched());
        await settle(15);
        delay.release(connectionFor("a"));
        await firstRequest;
        await settle(40);
        assert.deepEqual(host.activated, []);
        assert.equal(
          reports.some(
            (event) => (event as { reason?: string }).reason === "quota",
          ),
          false,
        );
      } finally {
        delay.restore();
        await teardown(host);
      }
    },
  );

  test(
    "does not pair a post-epoch step with a pre-epoch pending request and reports unmatched-no-request",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      const delay = delayFirstActive(host);
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        const firstRequest = host.modelRequest("s1", "primary");
        await waitFor(
          () => delay.started(),
          "deferred active lookup",
          1000,
        );
        await host.modelRequest("s2", "primary");
        host.stream.push(stepStarted("s2", "m2"));
        await settle(10);
        host.stream.push(stepFailed("s2", "m2"));
        await waitFor(() => host.activated.length === 1, "first rotation");
        assert.deepEqual(host.activated, ["b"]);

        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
        // The step started after the rotation cannot pair with the older
        // pending request, so the quota failure is never bound at all.
        assert.ok(
          reports.some(
            (event) =>
              (event as { reason?: string }).reason ===
              "unmatched-no-request",
          ),
          "expected unmatched-no-request for a never-bound old request",
        );
        delay.release(connectionFor("a"));
        await firstRequest;
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        delay.restore();
        await teardown(host);
      }
    },
  );

  test(
    "reports unmatched-epoch for a step bound before the epoch change and does not rotate",
    { timeout: 5000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        // Bind the step and request to each other on the old epoch.
        host.stream.push(stepStarted("s-old", "m-old"));
        await settle(10);
        await host.modelRequest("s-old", "primary");
        await settle(10);

        // A rotation in another session advances the epoch while the old pair
        // remains bound, so the failure has an epoch mismatch to report.
        await triggerQuotaFailure(host, "s-rotate", "m-rotate");
        assert.deepEqual(host.activated, ["b"]);

        host.stream.push(stepFailed("s-old", "m-old"));
        await settle(30);
        assert.deepEqual(host.activated, ["b"]);
        assert.ok(
          reports.some(
            (event) =>
              (event as { reason?: string }).reason === "unmatched-epoch",
          ),
          "expected unmatched-epoch for a pre-epoch bound pair",
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "reports fixed unmatched-missing and unmatched-no-request diagnostic reasons without rotating",
    { timeout: 3000 },
    async () => {
      const reports: unknown[] = [];
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        host.stream.push(stepFailed("s-missing", "m-missing"));
        await waitFor(
          () =>
            reports.some(
              (event) =>
                (event as { reason?: string }).reason === "unmatched-missing",
            ),
          "unmatched-missing report",
        );
        assert.deepEqual(host.activated, []);
      } finally {
        await teardown(host);
      }

      const noRequestHost = await setupAdapter(
        connectionsFor(["a", "b", "c"]),
        "a",
      );
      const noRequestReports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          noRequestReports.push(event);
        });
        noRequestHost.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        noRequestHost.stream.push(stepFailed("s1", "m1"));
        await waitFor(
          () =>
            noRequestReports.some(
              (event) =>
                (event as { reason?: string }).reason ===
                "unmatched-no-request",
            ),
          "unmatched-no-request report",
        );
        assert.deepEqual(noRequestHost.activated, []);
      } finally {
        await teardown(noRequestHost);
      }
    },
  );

  test(
    "does not later rotate or leak a deferred pending quota after step.ended, idle, or cleanup",
    { timeout: 3000 },
    async () => {
      async function runDeferredCase(
        cancel: (
          host: Awaited<ReturnType<typeof setupAdapter>>,
        ) => Promise<void> | void,
      ) {
        const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
        const delay = delayFirstActive(host);
        try {
          const request = host.modelRequest("s1", "primary");
          await waitFor(
            () => delay.started(),
            "deferred active lookup",
            1000,
          );
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1"));
          await settle(20);
          assert.deepEqual(host.activated, []);
          await cancel(host);
          await settle(15);
          delay.release(connectionFor("a"));
          await request;
          await settle(40);
          assert.deepEqual(host.activated, []);
        } finally {
          delay.restore();
          await teardown(host);
        }
      }

      await runDeferredCase((host) => {
        host.stream.push(stepEnded("s1", "m1"));
      });
      await runDeferredCase((host) => {
        host.stream.push(sessionIdle("s1"));
      });
      await runDeferredCase(async (host) => {
        await host.cleanup();
      });
    },
  );
});

describe("continuation adapter missed recovery regressions", () => {
  const busyRecord = (sessionID = "s1") =>
    recoverySessionRecord(sessionID, { time: { busy: 2000, idle: 1000 } });
  const idleRecord = (sessionID = "s1") => recoverySessionRecord(sessionID);

  const recoveryEvents = (reports: unknown[]) =>
    reports.filter(
      (event) => (event as { reason?: string }).reason === "recovery",
    ) as Array<{ reason: string; code: string }>;

  const recoveryCodes = (reports: unknown[]) =>
    recoveryEvents(reports).map((event) => event.code);

  const quotaEvidence = (reports: unknown[]) =>
    reports.filter(
      (event) => (event as { reason?: string }).reason === "quota",
    ) as Array<{ reason: string; result?: { outcome?: string } }>;

  // Delay the second recovery inspection (its session.get call) so a test can
  // interleave an event with the second snapshot read.
  function gateSecondSessionGet(
    host: Awaited<ReturnType<typeof setupAdapter>>,
    idleFirst = true,
  ) {
    let calls = 0;
    let started = false;
    let release!: (value: unknown) => void;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    host.sessionConfig.get = () => {
      calls += 1;
      if (calls === 2) {
        started = true;
        return gate;
      }
      return idleFirst ? idleRecord() : busyRecord();
    };
    return {
      started: () => started,
      calls: () => calls,
      release: (value: unknown) => release(value),
    };
  }

  test(
    "submits once without further events when the session is busy at the next inspection, then idle",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await armHealthyRecovery(host, {
          session: { time: { busy: 2000, idle: 1000 } },
        });
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        host.clock.advance(600);
        await waitFor(
          () => host.sessionGetCalls >= 1,
          "busy inspection",
          1500,
        );
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);

        // Recovered session reports idle again; no stream event is pushed.
        host.sessionConfig.get = () => idleRecord();
        await waitFor(
          () => host.prompts.length === 1,
          "rechecked submission without events",
          2000,
        );
        await settle(50);
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
        assert.deepEqual(host.activated, ["b"]);
        assert.deepEqual(
          quotaEvidence(reports).map((event) => event.result?.outcome),
          ["activated"],
        );
        const codes = recoveryCodes(reports);
        assert.ok(
          codes.includes("waiting-idle"),
          `expected a waiting-idle recovery code, got ${codes.join(",")}`,
        );
        assert.equal(codes.filter((code) => code === "prompt-attempt").length, 1);
        for (const event of recoveryEvents(reports)) {
          assert.deepEqual(Object.keys(event).sort(), ["code", "reason"]);
          assert.equal(event.reason, "recovery");
        }
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "submits once when only the second inspection reports busy",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        let calls = 0;
        host.sessionConfig.get = () => {
          calls += 1;
          return calls === 2 ? busyRecord() : idleRecord();
        };
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        await waitFor(() => host.prompts.length === 1, "rechecked submission");
        await settle(60);
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
        assert.ok(
          calls >= 4,
          `expected a recheck after the busy second inspection, got ${calls} inspections`,
        );
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "submits once when session.idle arrives during the second inspection",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      try {
        await armHealthyRecovery(host);
        const gate = gateSecondSessionGet(host);
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        await waitFor(() => gate.started(), "second inspection", 1500);
        assert.equal(host.prompts.length, 0);
        host.stream.push(sessionIdle("s1"));
        await settle(20);
        gate.release(idleRecord());
        await waitFor(
          () => host.prompts.length === 1,
          "submission after the second inspection rechecked",
          2000,
        );
        await settle(60);
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
        assert.ok(gate.calls() >= 3);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "resumes a paused failure-related goal that arrives during the second inspection instead of prompting",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await armHealthyRecovery(host);
        const gate = gateSecondSessionGet(host);
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        await waitFor(() => gate.started(), "second inspection", 1500);
        host.stream.push(
          goalChanged("s1", pausedFailureGoal(host.clock.now() + 10)),
        );
        await settle(20);
        gate.release(idleRecord());
        await waitFor(
          () => host.commands.length === 1,
          "goal resume after the second inspection",
          2000,
        );
        await settle(60);
        assert.deepEqual(host.commands, [
          { sessionID: "s1", name: "goal", text: "resume" },
        ]);
        assert.equal(host.commands.length, 1);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
        assert.deepEqual(
          quotaEvidence(reports).map((event) => event.result?.outcome),
          ["activated"],
        );
        const codes = recoveryCodes(reports);
        assert.ok(
          codes.includes("goal-attempt"),
          `expected a goal-attempt recovery code, got ${codes.join(",")}`,
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "cancels the pending recovery when new activity arrives during the second inspection",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await armHealthyRecovery(host);
        const gate = gateSecondSessionGet(host);
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        await waitFor(() => gate.started(), "second inspection", 1500);
        host.stream.push(stepStarted("s1", "m-activity"));
        await settle(20);
        gate.release(idleRecord());
        await settle(80);
        host.clock.advance(600);
        host.stream.push(sessionIdle("s1"));
        await settle(50);
        assert.equal(host.prompts.length, 0);
        assert.equal(host.sessionPromptCalls, 0);
        assert.equal(host.commands.length, 0);
        assert.deepEqual(host.activated, ["b"]);
        assert.ok(
          recoveryCodes(reports).includes("activity"),
          `expected an activity recovery code, got ${recoveryCodes(reports).join(",")}`,
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "never repeats a submission whose prompt was rejected",
    { timeout: 3000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await armHealthyRecovery(host, {
          session: { time: { busy: 2000, idle: 1000 } },
        });
        host.sessionConfig.prompt = () => {
          throw new Error("prompt rejected");
        };
        await triggerQuotaFailure(host);
        host.clock.advance(600);
        await waitFor(
          () => host.sessionGetCalls >= 1,
          "busy inspection",
          1500,
        );
        host.sessionConfig.get = () => idleRecord();
        await waitFor(
          () => host.sessionPromptCalls === 1,
          "rejected submission attempt",
          2000,
        );
        await waitFor(
          () => recoveryCodes(reports).includes("prompt-error"),
          "prompt-error recovery code",
          2000,
        );
        await settle(40);
        host.clock.advance(400);
        host.stream.push(sessionIdle("s1"));
        await settle(60);
        host.clock.advance(400);
        host.stream.push(sessionIdle("s1"));
        await settle(60);
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
        assert.equal(
          recoveryCodes(reports).filter((code) => code === "prompt-attempt")
            .length,
          1,
        );
        assert.deepEqual(host.activated, ["b"]);
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "recovers once when settle elapses between the early return and timer rearm",
    { timeout: 4000 },
    async () => {
      const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
        fakeClock: true,
      });
      const realNow = Date.now;
      const realSetTimeout = globalThis.setTimeout;
      // Freeze the clock so the settle boundary is exactly T + GOAL_SETTLE_MS.
      let frozen = realNow() + 600_000;
      Date.now = () => frozen;
      const capture: Array<{ delay: number; fire: () => void }> = [];
      let capturing = false;
      const patched = ((
        cb: () => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        if (!capturing) return realSetTimeout(cb, delay, ...args);
        capture.push({ delay: Number(delay ?? 0), fire: cb });
        if (capture.length === 1) {
          // The settle arm at T+499 registers a 1ms timer. Cross T+500 two
          // microtask ticks later: after runPendingCheck returns 'settling' and
          // before checkPending rearms the timer in its finally block.
          queueMicrotask(() => {
            queueMicrotask(() => {
              frozen += 1;
            });
          });
        }
        return { unref: () => undefined } as unknown as ReturnType<
          typeof setTimeout
        >;
      }) as unknown as typeof setTimeout;
      globalThis.setTimeout = patched;
      const reports: unknown[] = [];
      try {
        setReporterCollector((event) => {
          reports.push(event);
        });
        await armHealthyRecovery(host);
        // failureAt is frozen, so the settle boundary is T + 500.
        await triggerQuotaFailure(host);
        assert.deepEqual(host.activated, ["b"]);
        frozen += GOAL_SETTLE_MS - 1;

        capturing = true;
        host.stream.push(sessionIdle("s1"));
        await new Promise<void>((resolve) => {
          realSetTimeout(resolve, 20);
        });
        capturing = false;

        assert.equal(
          capture.length,
          2,
          `expected one settle arm and one rearm, got ${capture.length}`,
        );
        assert.equal(capture[0]?.delay, 1);
        // The rearm must be immediate even though the clock crossed the settle
        // boundary first: a deadline arm would strand the recovery.
        assert.equal(
          capture[1]?.delay,
          0,
          `expected an immediate wake, got ${capture[1]?.delay}ms`,
        );
        assert.ok(
          !recoveryCodes(reports).includes("expired"),
          `expected no expiry before the wake, got ${recoveryCodes(reports).join(",")}`,
        );

        capturing = true;
        capture[1]?.fire();
        capturing = false;
        await waitFor(
          () => host.prompts.length === 1,
          "submission after the settle rearm",
        );
        await settle(50);
        // The same arm without the settling flag picks the 5s deadline wake:
        // that contrast is what the 0ms rearm above rules out.
        assert.equal(
          capture[2]?.delay,
          RECOVERY_TIMEOUT_MS - GOAL_SETTLE_MS,
          `expected the deadline arm without the settling flag, got ${capture[2]?.delay}ms`,
        );
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
        assert.deepEqual(
          host.prompts[0],
          expectedRecoveryAdmission("s1", "u1", "m1"),
        );
        const codes = recoveryCodes(reports);
        assert.equal(
          codes.filter((code) => code === "prompt-attempt").length,
          1,
          `expected exactly one prompt-attempt, got ${codes.join(",")}`,
        );
        assert.ok(
          !codes.includes("expired"),
          `expected no expiry after the wake, got ${codes.join(",")}`,
        );
        assert.ok(
          !codes.includes("check-error"),
          `expected no check-error, got ${codes.join(",")}`,
        );

        // No further events: the completed recovery must not arm another wake.
        capturing = true;
        const afterPrompt = capture.length;
        frozen += RECOVERY_TIMEOUT_MS;
        await new Promise<void>((resolve) => {
          realSetTimeout(resolve, 60);
        });
        capturing = false;
        assert.equal(
          capture.length,
          afterPrompt,
          "expected no recovery wake after the prompt",
        );
        assert.equal(host.sessionPromptCalls, 1);
        assert.equal(host.prompts.length, 1);
      } finally {
        globalThis.setTimeout = realSetTimeout;
        Date.now = realNow;
        await teardown(host);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Rename contract
//
// The plugin moved from `plugins/openai-oauth-rotation` to
// `plugins/opencode-gpt-rotation` and its id was renamed, while the shared gate
// symbol stays frozen at `openai-oauth-rotation.v1` so a running instance is
// adopted instead of duplicated. These tests cover exactly that contract: the
// exported id, the loader interposition the rest of the suite depends on, and
// reuse of the live gate object.
// ---------------------------------------------------------------------------

const LOADED_KEY = Symbol.for("opencode-gpt-rotation.test.loaded");

function makeSharedGate(overrides: Partial<Gate> = {}): Gate {
  return {
    busy: false,
    epoch: 0,
    cooldownUntil: 0,
    excludedUntil: new Map(),
    ...overrides,
  };
}

// Seeds the frozen shared-gate symbol before setup(), so the adapter's
// sharedGate() adoption path is exercised instead of fresh construction.
async function setupWithSeededGate(
  gate: Gate,
  connections: unknown[],
  activeID: string,
) {
  resetSharedEventDedup();
  setReporterCollector(undefined);
  setUsageCollector(undefined);
  setNumberLookup(undefined);
  Reflect.set(globalThis, GATE_KEY, gate);
  const host = createHost(connections, activeID);
  const plugin = await loadAdapter();
  const cleanup = await plugin.setup(host.ctx);
  return Object.assign(host, { cleanup });
}

describe("rename contract", () => {
  test(
    "exports the renamed plugin id and not the legacy id",
    { timeout: 3000 },
    async () => {
      const plugin = await loadAdapter();
      assert.equal(plugin?.id, "opencode-gpt-rotation");
      assert.notEqual(plugin?.id, "openai-oauth-rotation");
    },
  );

  test(
    "intercepts the renamed plugin's reporting and usage modules through the loader",
    { timeout: 3000 },
    async () => {
      await loadAdapter();
      const loaded = Reflect.get(globalThis, LOADED_KEY);
      assert.ok(
        Array.isArray(loaded),
        "expected the loader stubs to record their own evaluation",
      );
      assert.deepEqual([...new Set(loaded as string[])].sort(), [
        "reporting",
        "usage",
      ]);
    },
  );

  test(
    "adopts a legacy shared gate in place, preserves its live 30m exclusions and rotates through it",
    { timeout: 3000 },
    async () => {
      const t = Date.now();
      const legacy = makeSharedGate({
        epoch: 4,
        excludedUntil: new Map<string, number>([["a", t + 1_800_000]]),
      });
      const host = await setupWithSeededGate(
        legacy,
        connectionsFor(["a", "b", "c"]),
        "a",
      );
      try {
        assert.equal(
          Reflect.get(globalThis, GATE_KEY),
          legacy,
          "the legacy gate object must be adopted, not replaced",
        );
        assert.equal(
          legacy.excludedUntil.size,
          1,
          "legacy live exclusions must be preserved on adoption",
        );
        assert.equal(legacy.excludedUntil.has("a"), true);
        assert.equal(legacy.epoch, 4, "adoption must not bump the epoch");

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length > 0, "activation");

        assert.deepEqual(host.activated, ["b"]);
        assert.equal(
          Reflect.get(globalThis, GATE_KEY),
          legacy,
          "rotation must keep operating on the adopted gate object",
        );
        assert.equal(legacy.epoch, 5);
        assert.ok(
          legacy.excludedUntil.has("a"),
          "the failed credential must be excluded on the adopted gate",
        );
      } finally {
        await teardown(host);
      }
    },
  );

  test(
    "keeps chain metadata and live exclusions when reusing a gate from the previous run",
    { timeout: 3000 },
    async () => {
      const t = Date.now();
      const seeded = makeSharedGate({
        epoch: 7,
        lastActivatedID: "a",
        excludedUntil: new Map<string, number>([
          ["a", t + EXCLUSION_MS],
          ["b", t + EXCLUSION_MS],
        ]),
      });
      seeded.chainExpiresAt = t + 120_000;
      const host = await setupWithSeededGate(
        seeded,
        connectionsFor(["a", "b", "c"]),
        "a",
      );
      try {
        assert.equal(
          Reflect.get(globalThis, GATE_KEY),
          seeded,
          "a live gate must be reused, not replaced",
        );
        assert.equal(
          seeded.excludedUntil.has("b"),
          true,
          "a live chain keeps its exclusions",
        );
        assert.equal(seeded.epoch, 7);
        assert.equal(seeded.chainExpiresAt, t + 120_000);

        await host.modelRequest("s1", "primary");
        host.stream.push(stepStarted("s1", "m1"));
        await settle(10);
        host.stream.push(stepFailed("s1", "m1"));
        await waitFor(() => host.activated.length > 0, "activation");

        assert.deepEqual(
          host.activated,
          ["c"],
          "the live chain's carried-over exclusion must be honored",
        );
        assert.equal(seeded.epoch, 8);
      } finally {
        await teardown(host);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Narrowed fallback rotation
//
// The fallback layer no longer rotates on any non-quota type: it needs an
// explicit account-rejection marker in the failure text. These tests pin both
// halves — the marker rotates, its absence and the master switch off do not.
// Every case sets its flags through `withEnv`, because a present environment
// variable beats the machine's `rotation-flags.json`.
// ---------------------------------------------------------------------------

describe("narrowed fallback rotation", () => {
  const SHARING_MESSAGE =
    "AI.Error: subscription_sharing_usage_limit_exceeded: The ChatGPT user has reached their Subscription Sharing usage limit.";

  const PATCHED_ENV = {
    OPENAI_OAUTH_PATCHES: "1",
    OPENAI_OAUTH_FALLBACK_ROTATION: "1",
    OPENAI_OAUTH_WIN32_STORAGE: "1",
    OPENAI_OAUTH_CODEX_POOL: "0",
    OPENAI_OAUTH_EXCLUDE_IDS: "",
  };

  // `stepFailed` fixes a quota message, so the rejection text is written over
  // the event it returns instead of duplicating the event shape here.
  const failStepWith = (
    host: Awaited<ReturnType<typeof setupAdapter>>,
    sessionID: string,
    assistantMessageID: string,
    type: string,
    message: string,
  ) => {
    const event = stepFailed(sessionID, assistantMessageID, type);
    event.data.error.message = message;
    host.stream.push(event);
  };

  const fallbackReports = (reports: unknown[]) =>
    reports.filter(
      (event) => (event as { reason?: string }).reason === "fallback",
    );

  // `stepStarted` carries no credential id, so the ambiguity fixtures add one
  // to the step payload the plugin reads.
  const stepStartedOn = (
    sessionID: string,
    assistantMessageID: string,
    credentialID: string,
  ) => {
    const event = stepStarted(sessionID, assistantMessageID);
    return { ...event, data: { ...event.data, credentialID } };
  };

  test(
    "rotates a sharing-limit rejection when the fallback layer is enabled",
    { timeout: 3000 },
    async () => {
      await withEnv(PATCHED_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          failStepWith(host, "s1", "m1", "provider.error", SHARING_MESSAGE);
          await waitFor(() => host.activated.length > 0, "activation");
          assert.deepEqual(host.activated, ["b"]);
          await settle(15);
          assert.equal(
            fallbackReports(reports).length >= 1,
            true,
            `expected a fallback report, got ${JSON.stringify(reports)}`,
          );
        } finally {
          await teardown(host);
        }
      });
    },
  );

  // The marker text is not proof on its own: the same `SHARING_MESSAGE` rides
  // on every refusal below and the primary classifier still denies each one.
  // The shapes are the exact ones from `failure.ts` and
  // `tests/opencode-gpt-rotation-failure.test.ts`: a bare 403, a country/region
  // denial, a generic 429, a transport failure, a timeout and an unconfirmed
  // `provider.auth`. The narrowed fallback must stay inert for all of them: no
  // activation and no `fallback` report.
  const REFUSALS: ReadonlyArray<{
    name: string;
    error: Record<string, unknown>;
    decision: "stop" | "confirm-account";
    cause: string;
  }> = [
    {
      name: "a 403 denial",
      error: {
        providerID: "openai",
        type: "provider.error",
        message: SHARING_MESSAGE,
        status: 403,
        response: { status: 403 },
      },
      decision: "stop",
      cause: "forbidden",
    },
    {
      name: "a country/region denial",
      error: {
        providerID: "openai",
        type: "provider.region-restricted",
        message: SHARING_MESSAGE,
      },
      decision: "stop",
      cause: "region-restricted",
    },
    {
      name: "a generic 429",
      error: {
        providerID: "openai",
        type: "provider.error",
        message: SHARING_MESSAGE,
        status: 429,
      },
      decision: "stop",
      cause: "rate-limit",
    },
    {
      name: "a network/transport failure",
      error: {
        providerID: "openai",
        type: "provider.transport",
        message: SHARING_MESSAGE,
      },
      decision: "stop",
      cause: "transport",
    },
    {
      name: "a timeout",
      error: {
        providerID: "openai",
        type: "provider.timeout",
        message: SHARING_MESSAGE,
      },
      decision: "stop",
      cause: "timeout",
    },
    {
      name: "an unconfirmed provider.auth failure",
      error: {
        providerID: "openai",
        type: "provider.auth",
        message: SHARING_MESSAGE,
      },
      decision: "confirm-account",
      cause: "auth-unconfirmed",
    },
  ];

  type StepFailureEvent = ReturnType<typeof stepFailed>;

  // `failStepWith` fixes the error shape, so these cases replace the whole
  // `error` record to carry a status, a response or another type.
  const failStepWithError = (
    host: Awaited<ReturnType<typeof setupAdapter>>,
    sessionID: string,
    assistantMessageID: string,
    error: Record<string, unknown>,
  ) => {
    const event = stepFailed(sessionID, assistantMessageID, String(error.type));
    event.data.error = error as unknown as StepFailureEvent["data"]["error"];
    host.stream.push(event);
  };

  for (const refusal of REFUSALS) {
    test(
      `does not switch on ${refusal.name} despite the sharing marker text`,
      { timeout: 3000 },
      async () => {
        // The primary classification is the premise of the negative case: the
        // refusal is recognised before the fallback layer ever sees it.
        const classified = classifyFailure(refusal.error);
        assert.equal(classified.decision, refusal.decision);
        assert.equal(classified.cause, refusal.cause);
        await withEnv(PATCHED_ENV, async () => {
          const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
          const reports: unknown[] = [];
          try {
            setReporterCollector((event) => {
              reports.push(event);
            });
            await host.modelRequest("s1", "primary");
            host.stream.push(stepStarted("s1", "m1"));
            await settle(10);
            failStepWithError(host, "s1", "m1", refusal.error);
            await settle(80);
            assert.deepEqual(host.activated, []);
            assert.deepEqual(fallbackReports(reports), []);
          } finally {
            await teardown(host);
          }
        });
      },
    );
  }

  test(
    "does not switch when the step credential disagrees with the observed request",
    { timeout: 3000 },
    async () => {
      const error = {
        providerID: "openai",
        type: "provider.error",
        message: SHARING_MESSAGE,
      };
      assert.deepEqual(classifyFailure(error), {
        decision: "stop",
        cause: "provider-error",
      });
      await withEnv(PATCHED_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          // `model.request` observes the active credential `a`, then the step
          // announces `b`: the two records disagree on the author of the turn.
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStartedOn("s1", "m1", "b"));
          await settle(10);
          failStepWithError(host, "s1", "m1", error);
          await settle(80);
          assert.deepEqual(host.activated, []);
          assert.deepEqual(fallbackReports(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "does not rotate an unrelated provider.error with the fallback layer enabled",
    { timeout: 3000 },
    async () => {
      await withEnv(PATCHED_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          failStepWith(host, "s1", "m1", "provider.error", "some random server error");
          await settle(80);
          assert.deepEqual(host.activated, []);
          assert.deepEqual(fallbackReports(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "does not rotate a provider.rate-limit failure without the sharing marker",
    { timeout: 3000 },
    async () => {
      await withEnv(PATCHED_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          failStepWith(
            host,
            "s1",
            "m1",
            "provider.rate-limit",
            "AI.Error: rate limit reached for this workspace",
          );
          await settle(80);
          assert.deepEqual(host.activated, []);
          assert.deepEqual(fallbackReports(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  // The synthetic `codex-pool` profile is the one place where a pool-wide
  // `all_accounts_rate_limited` reaches the host as a plain `provider.rate-limit`.
  // That promotion needs an exact structured code in the parsed `response.body`;
  // a bare generic 429 carries no confirmation, so the host gave none, the
  // failure stops and nothing is activated. Members `a` and `b` collapse into the
  // synthetic row, which leaves `c` as the only candidate behind it.
  const POOL_ENV = {
    OPENAI_OAUTH_PATCHES: "1",
    OPENAI_OAUTH_CODEX_POOL: "1",
    OPENAI_OAUTH_CODEX_POOL_IDS: "a,b",
    OPENAI_OAUTH_FALLBACK_ROTATION: undefined,
    OPENAI_OAUTH_WIN32_STORAGE: "1",
    OPENAI_OAUTH_EXCLUDE_IDS: "",
  };

  test(
    "does not promote a generic 429 on the synthetic pool profile to a quota switch",
    { timeout: 3000 },
    async () => {
      const generic429 = {
        providerID: "openai",
        type: "provider.rate-limit",
        message: "AI.Error: 429 Too Many Requests",
      };
      // The premise: the generic rate limit is a denial before any promotion.
      assert.deepEqual(classifyFailure(generic429), {
        decision: "stop",
        cause: "rate-limit",
      });
      await withEnv(POOL_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
        try {
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          failStepWith(host, "s1", "m1", generic429.type, generic429.message);
          await settle(80);
          assert.deepEqual(host.activated, []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps upstream parity for a sharing-limit rejection while the patches are off",
    { timeout: 3000 },
    async () => {
      await withEnv(
        {
          OPENAI_OAUTH_PATCHES: undefined,
          OPENAI_OAUTH_FALLBACK_ROTATION: undefined,
          // The variable really has to be absent here, and an absent variable
          // would be filled from this machine's `rotation-flags.json` (which
          // enables the patches). Point the data directory at an absent path
          // so the unset case stays the documented upstream one.
          LOCALAPPDATA: join(
            dataDirectory(),
            "test-absent-rotation-flags",
            String(Math.random()),
          ),
        },
        async () => {
          const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
          try {
            await host.modelRequest("s1", "primary");
            host.stream.push(stepStarted("s1", "m1"));
            await settle(10);
            failStepWith(host, "s1", "m1", "provider.error", SHARING_MESSAGE);
            await settle(80);
            assert.deepEqual(host.activated, []);
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  test(
    "rotates a sharing-limit rejection from an ambiguous session whose requests drained",
    { timeout: 3000 },
    async () => {
      await withEnv(PATCHED_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          // A second non-terminal step marks the session ambiguous.
          host.stream.push(stepStartedOn("s1", "m2", "a"));
          await settle(10);
          // Ending the bound step drains the request, so the ambiguous failure
          // still has an attributable credential and no live request.
          host.stream.push(stepEnded("s1", "m1"));
          await settle(10);
          failStepWith(host, "s1", "m2", "provider.error", SHARING_MESSAGE);
          await waitFor(() => host.activated.length > 0, "activation");
          assert.deepEqual(host.activated, ["b"]);
          await settle(15);
          assert.equal(
            fallbackReports(reports).length >= 1,
            true,
            `expected a fallback report, got ${JSON.stringify(reports)}`,
          );
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps an ambiguous failure with a live request from rotating",
    { timeout: 3000 },
    async () => {
      await withEnv(PATCHED_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(stepStartedOn("s1", "m2", "a"));
          await settle(10);
          // No `stepEnded`: the bound request is still non-terminal here.
          failStepWith(host, "s1", "m2", "provider.error", SHARING_MESSAGE);
          await settle(80);
          assert.deepEqual(host.activated, []);
          assert.deepEqual(fallbackReports(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  // -------------------------------------------------------------------------
  // Draining a session that once became ambiguous
  //
  // `ambiguous` is sticky on the session record, so one overload of two live
  // steps used to suppress every later quota failure for as long as the record
  // lived. The exception under test clears the flag only while the live state
  // is provably unique again — exactly one live step, exactly one bound and
  // ready request, an accepted and agreeing credential, a fresh step, a shared
  // epoch and a fresh session — and only for quota and workspace-quota. Every
  // other classification and every imprecise shape keeps the old suppression.
  // -------------------------------------------------------------------------

  // Only the reason is compared: the old ambiguous path logs `ambiguous`, the
  // reopened path logs the quota outcome instead.
  const loggedReasons = (reports: unknown[]) =>
    reports
      .map((event) => (event as { reason?: string }).reason)
      .filter((reason): reason is string => typeof reason === "string");

  const quotaOutcomes = (reports: unknown[]) =>
    reports
      .filter((event) => (event as { reason?: string }).reason === "quota")
      .map(
        (event) =>
          (event as { result?: { outcome?: string } }).result?.outcome,
      );

  // The exception belongs to the ordinary quota path, not to the patch layer,
  // so the fallback flag is explicitly unset here.
  const QUOTA_ENV = {
    ...PATCHED_ENV,
    OPENAI_OAUTH_FALLBACK_ROTATION: undefined,
  };

  test(
    "rotates a quota failure once an ambiguous session drains to one exact step",
    { timeout: 3000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await armHealthyRecovery(host);
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          // The second step starts over the live one: the session is now
          // ambiguous and the flag used to stay for the whole record.
          host.stream.push(stepStartedOn("s1", "m2", "a"));
          await settle(10);
          // Its end drains the extra shape, leaving one live step with the one
          // request that is still bound to it.
          host.stream.push(stepEnded("s1", "m2"));
          await settle(10);
          const failure = stepFailed("s1", "m1", "provider.chatgpt-limit");
          host.stream.push(failure);
          await waitFor(() => host.activated.length > 0, "quota activation");
          assert.deepEqual(host.activated, ["b"]);
          assert.equal(host.activeID, "b");
          // The exception fired: the old suppression is absent and the quota
          // path owns the outcome.
          assert.equal(loggedReasons(reports).includes("ambiguous"), false);
          assert.deepEqual(quotaOutcomes(reports), ["activated"]);
          // The ordinary continuation still runs once for the interrupted turn.
          await waitFor(() => host.prompts.length === 1, "recovery prompt");
          await settle(50);
          assert.equal(host.prompts.length, 1);
          assert.deepEqual(host.prompts[0], expectedRecoveryAdmission());
          // A redelivery of the same event neither rotates nor prompts again.
          host.stream.push(failure);
          await settle(120);
          assert.deepEqual(host.activated, ["b"]);
          assert.equal(host.prompts.length, 1);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  // The drained-ambiguity exception is a local patch: with the master switch
  // off the very same shape keeps the sticky upstream suppression.
  test(
    "keeps the drained ambiguous quota failure suppressed while the patches are off",
    { timeout: 3000 },
    async () => {
      await withEnv(
        {
          OPENAI_OAUTH_PATCHES: undefined,
          OPENAI_OAUTH_FALLBACK_ROTATION: undefined,
          OPENAI_OAUTH_CODEX_POOL: undefined,
          OPENAI_OAUTH_WIN32_STORAGE: undefined,
          OPENAI_OAUTH_EXCLUDE_IDS: undefined,
          // An absent variable would be filled from this machine's
          // `rotation-flags.json` (which enables the patches). Point the data
          // directory at an absent path so the unset case stays upstream.
          LOCALAPPDATA: join(
            dataDirectory(),
            "test-absent-rotation-flags",
            String(Math.random()),
          ),
        },
        async () => {
          const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
          const reports: unknown[] = [];
          try {
            setReporterCollector((event) => {
              reports.push(event);
            });
            await host.modelRequest("s1", "primary");
            host.stream.push(stepStarted("s1", "m1"));
            await settle(10);
            host.stream.push(stepStartedOn("s1", "m2", "a"));
            await settle(10);
            host.stream.push(stepEnded("s1", "m2"));
            await settle(10);
            host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
            await settle(120);
            assert.deepEqual(host.activated, []);
            assert.equal(loggedReasons(reports).includes("ambiguous"), true);
            assert.deepEqual(quotaOutcomes(reports), []);
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  test(
    "keeps a quota failure suppressed while two live steps and requests remain",
    { timeout: 3000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          // A second live request binds to a second live step, so the live
          // shape stays ambiguous and the exception must not fire.
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStartedOn("s1", "m2", "a"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await settle(120);
          assert.deepEqual(host.activated, []);
          assert.equal(loggedReasons(reports).includes("ambiguous"), true);
          assert.deepEqual(quotaOutcomes(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps a quota failure suppressed when the step names another credential",
    { timeout: 3000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          // The step announces `b` while the bound request observed `a`: an
          // agreeing credential is mandatory, so the pair is refused instead
          // of one side being preferred.
          host.stream.push(stepStartedOn("s1", "m1", "b"));
          await settle(10);
          host.stream.push(stepStartedOn("s1", "m2", "b"));
          await settle(10);
          host.stream.push(stepEnded("s1", "m2"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await settle(120);
          assert.deepEqual(host.activated, []);
          assert.equal(loggedReasons(reports).includes("ambiguous"), true);
          assert.deepEqual(quotaOutcomes(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps a quota failure suppressed when the bound request has no accepted credential",
    { timeout: 3000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          // The host reports no active profile, so the observed credential of
          // the request stays unknown and the attribution is not exact.
          host.setActive("unknown");
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(stepStartedOn("s1", "m2", "a"));
          await settle(10);
          host.stream.push(stepEnded("s1", "m2"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await settle(120);
          assert.deepEqual(host.activated, []);
          assert.equal(loggedReasons(reports).includes("ambiguous"), true);
          assert.deepEqual(quotaOutcomes(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  // -------------------------------------------------------------------------
  // Re-attributing a drained ambiguous session without a unique live request
  //
  // The drained exception above required exactly one live request. A stray
  // request that no step claims — what a repeated `model.request` used to add —
  // then kept the session suppressing a quota failure forever. The refined
  // condition attributes through the bound `step.request` only, and a bound
  // `pending` request is handed to the ordinary deferred quota path instead of
  // being suppressed. Neither relaxation may leak outside the master switch.
  // -------------------------------------------------------------------------

  // The deferred-snapshot tests hold `integration.connection.active`, which
  // keeps a freshly reserved request `pending` until the test releases it. This
  // is the same mechanism, local to this describe.
  const holdActiveRead = (host: Awaited<ReturnType<typeof setupAdapter>>) => {
    const ctx = host.ctx as {
      integration: {
        connection: {
          active: (integrationID: string) => Promise<unknown>;
        };
      };
    };
    const original = ctx.integration.connection.active;
    let held = false;
    let release!: (value: unknown) => void;
    ctx.integration.connection.active = async (integrationID: string) => {
      if (integrationID === "openai" && !held) {
        held = true;
        return await new Promise<unknown>((resolve) => {
          release = resolve;
        });
      }
      return await original(integrationID);
    };
    return {
      started: () => held,
      release: (value: unknown) => release(value),
      restore: () => {
        ctx.integration.connection.active = original;
      },
    };
  };

  test(
    "rotates a drained ambiguous quota failure while a stray live request remains",
    { timeout: 5000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          // A second step over the live one makes the session ambiguous.
          host.stream.push(stepStartedOn("s1", "m2", "a"));
          await settle(10);
          // Ending it drains that shape and leaves the sticky flag behind.
          host.stream.push(stepEnded("s1", "m2"));
          await settle(10);
          // A later request claims no step at all: two live requests remain and
          // only one of them is bound, which the old condition refused.
          await host.modelRequest("s1", "primary");
          await settle(10);
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await waitFor(() => host.activated.length > 0, "quota activation");
          // Exactly one profile, attributed through the bound request.
          assert.deepEqual(host.activated, ["b"]);
          assert.equal(host.activeID, "b");
          assert.equal(loggedReasons(reports).includes("ambiguous"), false);
          assert.deepEqual(quotaOutcomes(reports), ["activated"]);
          // The stray request buys no second activation on redelivery.
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await settle(120);
          assert.deepEqual(host.activated, ["b"]);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "defers a drained ambiguous quota failure on its bound pending request",
    { timeout: 5000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        const hold = holdActiveRead(host);
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          // The request stays `pending`: its credential snapshot is unresolved
          // until the hold is released below.
          const bound = host.modelRequest("s1", "primary");
          await waitFor(() => hold.started(), "pending binding read");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(stepStartedOn("s1", "m2", "a"));
          await settle(10);
          host.stream.push(stepEnded("s1", "m2"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          // Deferred, not dropped: nothing activates before the credential of
          // the bound request is known.
          await settle(40);
          assert.deepEqual(host.activated, []);
          assert.equal(loggedReasons(reports).includes("ambiguous"), false);
          hold.release(connectionFor("a"));
          await bound;
          await waitFor(
            () => host.activated.length === 1,
            "deferred quota activation",
          );
          assert.deepEqual(host.activated, ["b"]);
          assert.deepEqual(quotaOutcomes(reports), ["activated"]);
        } finally {
          hold.restore();
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps the stray-request drained quota failure suppressed while the patches are off",
    { timeout: 5000 },
    async () => {
      await withEnv(
        {
          OPENAI_OAUTH_PATCHES: undefined,
          OPENAI_OAUTH_FALLBACK_ROTATION: undefined,
          OPENAI_OAUTH_CODEX_POOL: undefined,
          OPENAI_OAUTH_WIN32_STORAGE: undefined,
          OPENAI_OAUTH_EXCLUDE_IDS: undefined,
          // An absent variable would be filled from this machine's
          // `rotation-flags.json`. Point the data directory at an absent path
          // so the unset case stays the documented upstream one.
          LOCALAPPDATA: join(
            dataDirectory(),
            "test-absent-rotation-flags",
            String(Math.random()),
          ),
        },
        async () => {
          const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
          const reports: unknown[] = [];
          try {
            setReporterCollector((event) => {
              reports.push(event);
            });
            await host.modelRequest("s1", "primary");
            host.stream.push(stepStarted("s1", "m1"));
            await settle(10);
            host.stream.push(stepStartedOn("s1", "m2", "a"));
            await settle(10);
            host.stream.push(stepEnded("s1", "m2"));
            await settle(10);
            await host.modelRequest("s1", "primary");
            await settle(10);
            host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
            await settle(120);
            assert.deepEqual(host.activated, []);
            assert.equal(loggedReasons(reports).includes("ambiguous"), true);
            assert.deepEqual(quotaOutcomes(reports), []);
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  test(
    "supersedes the bound request of a repeated model.request in an ambiguous session",
    { timeout: 5000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          // One overloaded live step leaves a sticky ambiguous session with a
          // single bound, ready request.
          host.stream.push(stepStartedOn("s1", "m2", "a"));
          await settle(10);
          host.stream.push(stepEnded("s1", "m2"));
          await settle(10);
          // The host repeats `model.request` for the very same assistant
          // message: the bound, ready request is superseded and the new one
          // takes over the step. The hold keeps the new request pending.
          const hold = holdActiveRead(host);
          try {
            const bound = host.modelRequest("s1", "primary", "openai", "m1");
            await waitFor(() => hold.started(), "superseding binding read");
            host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
            await settle(40);
            // The first binding no longer attributes: were it still the owner,
            // the quota would have activated here on its ready credential
            // instead of waiting for the superseding request.
            assert.deepEqual(host.activated, []);
            hold.release(connectionFor("a"));
            await bound;
            await waitFor(
              () => host.activated.length === 1,
              "superseded quota activation",
            );
            assert.deepEqual(host.activated, ["b"]);
            assert.deepEqual(quotaOutcomes(reports), ["activated"]);
          } finally {
            hold.restore();
          }
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "re-attributes a quota failure across accumulated unbound requests sharing one credential",
    { timeout: 5000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          // The V2 `model.request` payload carries no `assistantMessageID`:
          // retries accumulate three live, unbound requests with the same
          // observed credential before the single step is tracked.
          await host.modelRequest("s1", "primary");
          await host.modelRequest("s1", "primary");
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await waitFor(() => host.activated.length > 0, "quota activation");
          assert.deepEqual(host.activated, ["b"]);
          assert.equal(host.activeID, "b");
          assert.equal(loggedReasons(reports).includes("ambiguous"), false);
          assert.deepEqual(quotaOutcomes(reports), ["activated"]);
          // A redelivery buys no second activation.
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await settle(120);
          assert.deepEqual(host.activated, ["b"]);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps a quota failure suppressed when live unbound requests disagree on the credential",
    { timeout: 5000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          // The next live request observes another credential without an
          // activation; two distinct accepted ids fail closed.
          host.setActive("b");
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await settle(120);
          assert.deepEqual(host.activated, []);
          assert.equal(loggedReasons(reports).includes("ambiguous"), true);
          assert.deepEqual(quotaOutcomes(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "supersedes the bound request of a repeated model.request without assistantMessageID",
    { timeout: 5000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          // One overloaded live step leaves a sticky ambiguous session with a
          // single bound, ready request.
          host.stream.push(stepStartedOn("s1", "m2", "a"));
          await settle(10);
          host.stream.push(stepEnded("s1", "m2"));
          await settle(10);
          const hold = holdActiveRead(host);
          try {
            const bound = host.modelRequest("s1", "primary");
            await waitFor(() => hold.started(), "superseding binding read");
            host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
            await settle(40);
            // The old ready request no longer owns the step: the quota waits
            // for the superseding request instead of activating on it.
            assert.deepEqual(host.activated, []);
            hold.release(connectionFor("a"));
            await bound;
            await waitFor(
              () => host.activated.length === 1,
              "superseded quota activation",
            );
            assert.deepEqual(host.activated, ["b"]);
            assert.deepEqual(quotaOutcomes(reports), ["activated"]);
          } finally {
            hold.restore();
          }
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps a quota failure suppressed when a live unbound request has no accepted credential",
    { timeout: 5000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          // The second live request resolves no active profile, so it is
          // ready but carries no accepted credential id.
          host.setActive("unknown");
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await settle(120);
          assert.deepEqual(host.activated, []);
          assert.equal(loggedReasons(reports).includes("ambiguous"), true);
          assert.deepEqual(quotaOutcomes(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps a quota failure suppressed when one live unbound request is stale",
    { timeout: 5000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a", {
          fakeClock: true,
        });
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          // A first 100 s keeps the session alive; the second request refreshes
          // it, then another 30 s moves only the first request outside the
          // snapshot TTL while the second one, the step and the session stay
          // fresh.
          host.clock.advance(100_000);
          await host.modelRequest("s1", "primary");
          host.clock.advance(30_000);
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await settle(120);
          assert.deepEqual(host.activated, []);
          assert.equal(loggedReasons(reports).includes("ambiguous"), true);
          assert.deepEqual(quotaOutcomes(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "does not supersede the live bound request when assistantMessageID names a finished step",
    { timeout: 5000 },
    async () => {
      await withEnv(QUOTA_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          // One overloaded live step leaves a sticky ambiguous session with a
          // single bound, ready request on m1.
          host.stream.push(stepStartedOn("s1", "m2", "a"));
          await settle(10);
          host.stream.push(stepEnded("s1", "m2"));
          await settle(10);
          const hold = holdActiveRead(host);
          try {
            // The supplied id names the finished m2, not the live m1: this
            // must not fall back to the unique live step and supersede m1's
            // bound request. The hold keeps the new request pending.
            const repeated = host.modelRequest("s1", "primary", "openai", "m2");
            await waitFor(() => hold.started(), "non-superseding binding read");
            host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
            await waitFor(
              () => host.activated.length === 1,
              "quota activation on the bound request",
            );
            // The old ready request still owns m1, so the quota activates even
            // though the unrelated repeated request is pending.
            assert.deepEqual(host.activated, ["b"]);
            assert.deepEqual(quotaOutcomes(reports), ["activated"]);
            hold.release(connectionFor("a"));
            await repeated;
            await settle(20);
            assert.deepEqual(host.activated, ["b"]);
          } finally {
            hold.restore();
          }
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps a stale old-profile sharing-limit rejection suppressed while the gate is quarantined",
    { timeout: 30000 },
    async () => {
      await withEnv(PATCHED_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
          fakeClock: true,
        });
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          // No clock advance: every completed step stays inside the same 120s
          // window, so the tombstone bound is genuinely exceeded and the gate
          // enters its global quarantine.
          for (let i = 0; i < 257; i += 1) {
            await host.modelRequest("s-dense", "primary");
            host.stream.push(stepStarted("s-dense", `m${i}`));
            await settle(0);
            host.stream.push(stepEnded("s-dense", `m${i}`));
            await settle(0);
          }
          // The fake host moves the active profile to `b` on its own:
          // `setActive` only rewrites the host state, so nothing reaches
          // `ctx.credential.activate` and `host.activated` stays empty. From
          // here every inventory read reports `b` as the active profile.
          host.setActive("b");
          await settle(10);
          assert.deepEqual(host.activated, []);
          assert.equal(host.activeID, "b");
          // A later event of the old profile: the session is untracked and the
          // quarantined gate cannot attribute the failure to a live request, so
          // the sharing marker must not switch anything — the profile the host
          // activated stays active and no fallback is attempted, even though
          // `c` is still eligible.
          failStepWith(host, "s-unknown", "m1", "provider.error", SHARING_MESSAGE);
          await settle(80);
          // A stop-classified `provider.error` is not a reportable failure, so
          // the suppression itself emits nothing: the absence of a switch is
          // the whole observable contract here.
          assert.deepEqual(host.activated, []);
          assert.deepEqual(fallbackReports(reports), []);
          assert.equal(host.activeID, "b");
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "ignores a repeat of the original rejection event after a successful fallback switch",
    { timeout: 3000 },
    async () => {
      await withEnv(PATCHED_ENV, async () => {
        // `c` stays eligible after `a` -> `b`, so a second attempt would have a
        // target and its absence cannot be explained by an exhausted inventory.
        const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          const rejection = stepFailed("s1", "m1", "provider.error");
          rejection.data.error.message = SHARING_MESSAGE;
          host.stream.push(rejection);
          await waitFor(() => host.activated.length > 0, "activation");
          await waitFor(
            () => fallbackReports(reports).length >= 1,
            "fallback report",
          );
          assert.deepEqual(host.activated, ["b"]);
          assert.equal(host.activeID, "b");
          const fallbackCount = fallbackReports(reports).length;
          // The very same event is delivered once more after the rotation
          // finished: no second activation and no second fallback attempt.
          host.stream.push(rejection);
          await settle(80);
          assert.deepEqual(host.activated, ["b"]);
          assert.equal(fallbackReports(reports).length, fallbackCount);
          assert.equal(host.activeID, "b");
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps an untracked non-marker failure suppressed while the gate is quarantined",
    { timeout: 30000 },
    async () => {
      await withEnv(PATCHED_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a", {
          fakeClock: true,
        });
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          for (let i = 0; i < 257; i += 1) {
            await host.modelRequest("s-dense", "primary");
            host.stream.push(stepStarted("s-dense", `m${i}`));
            await settle(0);
            host.stream.push(stepEnded("s-dense", `m${i}`));
            await settle(0);
          }
          failStepWith(
            host,
            "s-unknown",
            "m1",
            "provider.error",
            "some random server error",
          );
          await settle(80);
          assert.deepEqual(host.activated, []);
          assert.deepEqual(fallbackReports(reports), []);
        } finally {
          await teardown(host);
        }
      });
    },
  );

  // -------------------------------------------------------------------------
  // Pool-wide `all_accounts_rate_limited`
  //
  // The Codex pool answers a pool-wide exhaustion with a plain `429` whose
  // parsed `response.body` carries the structured `all_accounts_rate_limited`
  // code. On the merged synthetic pool profile that exact code is the only
  // confirmation that may promote the generic rate-limit stop; a bare `429`,
  // the same text without a code, another profile, the pool patch off, a
  // contradictory status or code set and an unattributed event all keep
  // stopping with no activation. Every case drives the real V2 event handler.
  // -------------------------------------------------------------------------

  const POOL_EXHAUSTED_MESSAGE =
    "All 7 enabled account(s) are rate-limited or quota-exhausted upstream. Try again in 1h 32m 19s.";

  const poolExhaustedBody = (): string =>
    JSON.stringify({
      error: {
        code: "all_accounts_rate_limited",
        message: POOL_EXHAUSTED_MESSAGE,
      },
    });

  // The structured pool refusal as the pool plugin reports it: a generic
  // `provider.rate-limit` with a `429` and the pool code in the parsed body.
  const poolError = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    providerID: "openai",
    type: "provider.rate-limit",
    message: "AI.Error: 429 Too Many Requests",
    status: 429,
    response: { body: poolExhaustedBody() },
    ...overrides,
  });

  const poolFailure = () => {
    const event = stepFailed("s1", "m1", "provider.rate-limit");
    event.data.error = poolError() as unknown as StepFailureEvent["data"]["error"];
    return event;
  };

  test(
    "rotates the merged pool row to the token-sharing profile on an explicit quota failure",
    { timeout: 5000 },
    async () => {
      // Control for the promotion below: the pipeline that observes the
      // synthetic pool profile, searches a successor and activates it works;
      // only the generic-`429` gate is under test there.
      await withEnv(POOL_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
        try {
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1", "provider.chatgpt-limit"));
          await waitFor(() => host.activated.length > 0, "pool quota activation");
          assert.deepEqual(host.activated, ["c"]);
          assert.equal(host.activeID, "c");
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "promotes a structured pool-wide 429 to exactly one activation of the token-sharing profile",
    { timeout: 8000 },
    async () => {
      // The premise: the primary classifier stops the generic rate limit, so
      // the switch below can only come from the pool promotion layer.
      assert.deepEqual(classifyFailure(poolError()), {
        decision: "stop",
        cause: "rate-limit",
      });
      await withEnv(POOL_ENV, async () => {
        // `a` is the live member of the merged `a,b` pool row, so the observed
        // profile is the synthetic pool; `c` stays an ordinary token-sharing
        // profile behind it.
        const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
        try {
          await armHealthyRecovery(host);
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          const failure = poolFailure();
          host.stream.push(failure);
          await waitFor(() => host.activated.length > 0, "pool activation");
          // Exactly one activation, on the token-sharing profile: the pool
          // partner `b` belongs to the failed pool and is never handed to the
          // host on its own.
          assert.deepEqual(host.activated, ["c"]);
          assert.equal(host.activated.includes("b"), false);
          assert.equal(host.activeID, "c");

          // The merged pool is excluded for the patched window, so `b` cannot
          // return through a later candidate search either.
          const gate = Reflect.get(globalThis, GATE_KEY) as Gate | undefined;
          assert.ok(gate !== undefined, "expected the live rotation gate");
          const poolUntil = gate.excludedUntil.get(CODEX_POOL_ID);
          assert.ok(poolUntil !== undefined, "the failed pool must be excluded");
          assert.ok(
            poolUntil > Date.now(),
            "the pool exclusion must still be open",
          );

          // The ordinary continuation fires once for the interrupted turn and
          // targets the profile that was actually activated.
          await waitFor(() => host.prompts.length === 1, "recovery prompt");
          assert.deepEqual(
            host.prompts[0],
            buildRecoveryAdmission({
              sessionID: "s1",
              userMessageID: "u1",
              assistantMessageID: "m1",
              agent: "build",
              model: { providerID: "openai", id: "gpt-5" },
              targetConnectionID: "c",
              deadline: 0,
            }),
          );

          // Delivering the very same event again neither switches a second
          // time nor queues a second recovery.
          host.stream.push(failure);
          await settle(120);
          assert.deepEqual(host.activated, ["c"]);
          assert.equal(host.prompts.length, 1);
          assert.equal(host.activeID, "c");
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "keeps the failed pool out of the successor search after the promoted switch",
    { timeout: 5000 },
    async () => {
      await withEnv(POOL_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
        try {
          host.stream.push(poolFailure());
          // The event is unattributed at this point, which must not switch.
          await settle(60);
          assert.deepEqual(host.activated, []);
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(poolFailure());
          await waitFor(() => host.activated.length > 0, "pool activation");
          assert.deepEqual(host.activated, ["c"]);

          // A later quota failure of the new active profile has no successor:
          // the pool is still excluded, so neither `a` nor `b` is activated.
          await host.modelRequest("s2", "primary");
          host.stream.push(stepStarted("s2", "m2"));
          await settle(10);
          host.stream.push(stepFailed("s2", "m2"));
          await settle(120);
          assert.deepEqual(host.activated, ["c"]);
          assert.equal(host.activeID, "c");
        } finally {
          await teardown(host);
        }
      });
    },
  );

  // Exclusions apply to the logical inventory after the pool members collapse.
  // Filtering the raw host rows first would drop the member rows the synthetic
  // pool is built from and hide `codex-pool` from rotation altogether.
  test(
    "excludes the synthetic pool when all member ids are excluded and rotates to the next token-sharing profile",
    { timeout: 5000 },
    async () => {
      await withEnv(
        { ...POOL_ENV, OPENAI_OAUTH_EXCLUDE_IDS: "a,b" },
        async () => {
          const host = await setupAdapter(
            connectionsFor(["a", "b", "c", "d"]),
            "c",
          );
          try {
            await host.modelRequest("s1", "primary");
            host.stream.push(stepStarted("s1", "m1"));
            await settle(10);
            host.stream.push(stepFailed("s1", "m1"));
            await waitFor(
              () => host.activated.length > 0,
              "token-sharing activation",
            );
            assert.deepEqual(host.activated, ["d"]);
            assert.equal(host.activeID, "d");
            assert.equal(host.activated.includes(CODEX_POOL_ID), false);
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  test(
    "suppresses rotation with no token-sharing successor when the excluded member ids remove the pool",
    { timeout: 5000 },
    async () => {
      await withEnv(
        { ...POOL_ENV, OPENAI_OAUTH_EXCLUDE_IDS: "a,b" },
        async () => {
          const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "c");
          const reports: unknown[] = [];
          try {
            setReporterCollector((event) => {
              reports.push(event);
            });
            await host.modelRequest("s1", "primary");
            host.stream.push(stepStarted("s1", "m1"));
            await settle(10);
            host.stream.push(stepFailed("s1", "m1"));
            await waitFor(
              () => quotaOutcomes(reports).length > 0,
              "quota report",
            );
            await settle(30);
            assert.deepEqual(host.activated, []);
            assert.equal(host.activeID, "c");
            assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  test(
    "selects the synthetic pool from a token-sharing quota failure when the pool is not excluded",
    { timeout: 5000 },
    async () => {
      await withEnv(POOL_ENV, async () => {
        const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "c");
        const reports: unknown[] = [];
        try {
          setReporterCollector((event) => {
            reports.push(event);
          });
          await host.modelRequest("s1", "primary");
          host.stream.push(stepStarted("s1", "m1"));
          await settle(10);
          host.stream.push(stepFailed("s1", "m1"));
          await waitFor(() => host.activated.length > 0, "pool activation");
          // The synthetic row is selected, not a raw member: activation goes
          // through the pool representative and the gate records the pool id.
          assert.deepEqual(host.activated, ["a"]);
          assert.equal(host.activeID, "a");
          const gate = Reflect.get(globalThis, GATE_KEY) as Gate | undefined;
          assert.ok(gate !== undefined, "expected the live rotation gate");
          assert.equal(gate.lastActivatedID, CODEX_POOL_ID);
          assert.equal(quotaOutcomes(reports).at(-1), "activated");
        } finally {
          await teardown(host);
        }
      });
    },
  );

  test(
    "does not activate the synthetic pool when its member ids are excluded and the pool is active",
    { timeout: 5000 },
    async () => {
      await withEnv(
        { ...POOL_ENV, OPENAI_OAUTH_EXCLUDE_IDS: "a,b" },
        async () => {
          const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
          const reports: unknown[] = [];
          try {
            setReporterCollector((event) => {
              reports.push(event);
            });
            await host.modelRequest("s1", "primary");
            host.stream.push(stepStarted("s1", "m1"));
            await settle(10);
            host.stream.push(stepFailed("s1", "m1"));
            await waitFor(
              () => quotaOutcomes(reports).length > 0,
              "quota report",
            );
            await settle(30);
            assert.deepEqual(host.activated, []);
            assert.equal(host.activeID, "a");
            assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
            const quotaEvent = reports
              .filter(
                (event) => (event as { reason?: string }).reason === "quota",
              )
              .at(-1) as { result?: { why?: string } } | undefined;
            assert.equal(quotaEvent?.result?.why, "unavailable-observed");
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  test(
    "excludes the whole synthetic pool when any single member id is excluded",
    { timeout: 5000 },
    async () => {
      await withEnv(
        { ...POOL_ENV, OPENAI_OAUTH_EXCLUDE_IDS: "a" },
        async () => {
          const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "c");
          const reports: unknown[] = [];
          try {
            setReporterCollector((event) => {
              reports.push(event);
            });
            await host.modelRequest("s1", "primary");
            host.stream.push(stepStarted("s1", "m1"));
            await settle(10);
            host.stream.push(stepFailed("s1", "m1"));
            await waitFor(
              () => quotaOutcomes(reports).length > 0,
              "quota report",
            );
            await settle(30);
            assert.deepEqual(host.activated, []);
            assert.equal(host.activeID, "c");
            assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  test(
    "excludes the whole synthetic pool when a single member label is excluded",
    { timeout: 5000 },
    async () => {
      await withEnv(
        {
          ...POOL_ENV,
          OPENAI_OAUTH_CODEX_POOL_IDS: "alpha",
          OPENAI_OAUTH_EXCLUDE_IDS: "Alpha",
        },
        async () => {
          const connections = [
            { type: "credential", id: "x", label: "Alpha", method: "oauth" },
            connectionFor("c"),
          ];
          const host = await setupAdapter(connections, "c");
          const reports: unknown[] = [];
          try {
            setReporterCollector((event) => {
              reports.push(event);
            });
            await host.modelRequest("s1", "primary");
            host.stream.push(stepStarted("s1", "m1"));
            await settle(10);
            host.stream.push(stepFailed("s1", "m1"));
            await waitFor(
              () => quotaOutcomes(reports).length > 0,
              "quota report",
            );
            await settle(30);
            assert.deepEqual(host.activated, []);
            assert.equal(host.activeID, "c");
            assert.equal(quotaOutcomes(reports).at(-1), "unavailable");
          } finally {
            await teardown(host);
          }
        },
      );
    },
  );

  const POOL_NEGATIVES: ReadonlyArray<{
    name: string;
    error: Record<string, unknown>;
    decision: "stop" | "confirm-account" | "eligible";
    cause: string;
    env?: Readonly<Record<string, string | undefined>>;
    observe?: boolean;
  }> = [
    {
      name: "a bare 429 without any structured code",
      error: {
        providerID: "openai",
        type: "provider.rate-limit",
        message: "AI.Error: 429 Too Many Requests",
        status: 429,
      },
      decision: "stop",
      cause: "rate-limit",
    },
    {
      name: "the pool message without a code",
      error: poolError({
        response: {
          body: JSON.stringify({ error: { message: POOL_EXHAUSTED_MESSAGE } }),
        },
      }),
      decision: "stop",
      cause: "rate-limit",
    },
    {
      name: "the structured code on an ordinary token-sharing profile",
      env: { ...POOL_ENV, OPENAI_OAUTH_CODEX_POOL: "0" },
      error: poolError(),
      decision: "stop",
      cause: "rate-limit",
    },
    {
      name: "the structured code while the master switch is off",
      env: {
        OPENAI_OAUTH_PATCHES: undefined,
        OPENAI_OAUTH_CODEX_POOL: undefined,
        OPENAI_OAUTH_CODEX_POOL_IDS: undefined,
        OPENAI_OAUTH_FALLBACK_ROTATION: undefined,
        OPENAI_OAUTH_WIN32_STORAGE: undefined,
        OPENAI_OAUTH_EXCLUDE_IDS: undefined,
        // An absent variable would otherwise be filled from this machine's
        // `rotation-flags.json`; point the data directory at an absent path.
        LOCALAPPDATA: join(
          dataDirectory(),
          "test-absent-rotation-flags",
          String(Math.random()),
        ),
      },
      error: poolError(),
      decision: "stop",
      cause: "rate-limit",
    },
    {
      name: "the structured code behind a 403 denial",
      error: poolError({ status: 403 }),
      decision: "stop",
      cause: "forbidden",
    },
    {
      name: "the structured code behind a country/region denial",
      error: poolError({ type: "provider.region-restricted" }),
      decision: "stop",
      cause: "region-restricted",
    },
    {
      name: "a status that disagrees with the response status",
      error: poolError({ status: 429, response: { status: 403, body: poolExhaustedBody() } }),
      decision: "stop",
      cause: "invalid-error",
    },
    {
      name: "conflicting codes in one body",
      error: poolError({
        response: {
          body: JSON.stringify({
            code: "all_accounts_rate_limited",
            error: { code: "insufficient_quota" },
          }),
        },
      }),
      decision: "stop",
      cause: "invalid-error",
    },
    {
      name: "the structured code without any attribution",
      error: poolError(),
      observe: false,
      decision: "stop",
      cause: "rate-limit",
    },
  ];

  for (const negative of POOL_NEGATIVES) {
    test(
      `does not promote ${negative.name}`,
      { timeout: 5000 },
      async () => {
        assert.deepEqual(classifyFailure(negative.error), {
          decision: negative.decision,
          cause: negative.cause,
        });
        await withEnv(negative.env ?? POOL_ENV, async () => {
          const host = await setupAdapter(connectionsFor(["a", "b", "c"]), "a");
          try {
            if (negative.observe !== false) {
              await host.modelRequest("s1", "primary");
              host.stream.push(stepStarted("s1", "m1"));
              await settle(10);
            }
            const event = stepFailed("s1", "m1", "provider.rate-limit");
            event.data.error = negative.error as unknown as StepFailureEvent["data"]["error"];
            host.stream.push(event);
            await settle(120);
            assert.deepEqual(host.activated, []);
            assert.equal(host.prompts.length, 0);
          } finally {
            await teardown(host);
          }
        });
      },
    );
  }
});
