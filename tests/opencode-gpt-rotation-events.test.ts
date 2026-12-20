/**
 * Failure events -> the private `error-history.json` observer.
 *
 * Contract under test (`usage.ts`):
 * - `recordError(entry)` returns a monotonic handle and appends one row;
 *   `updateError(handle, entry)` amends that row in place; `history()` reads a
 *   copy; `exhausted(entry)` appends an exhaustion row.
 * - Only the closed enum shape of `dashboard-history.ts` is accepted: an entry
 *   carrying message text or a raw id is rejected, never sanitised silently,
 *   and the sidecar keeps exactly the allowlisted keys.
 * - History stays bounded, survives a restart, and is independent of the
 *   `usage.json` counters.
 *
 * Appends are asynchronous, so every read is taken after `flush()`.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_HISTORY_ENTRIES,
  parseDashboardHistory,
} from "../plugins/opencode-gpt-rotation/dashboard-history.ts";
import type {
  ErrorEntry,
  ExhaustionEntry,
  HistoryEntry,
} from "../plugins/opencode-gpt-rotation/dashboard-history.ts";
import { createUsage } from "../plugins/opencode-gpt-rotation/usage.ts";
import type { UsageObserver } from "../plugins/opencode-gpt-rotation/usage.ts";
import {
  SNAPSHOT_TTL_MS,
  rotateDetailed,
} from "../plugins/opencode-gpt-rotation/policy.ts";
import type {
  Failure,
  Gate,
  Port,
} from "../plugins/opencode-gpt-rotation/policy.ts";

const NOW = 1_700_000_000_000;
const SENTINEL = "RAW-SECRET-7f4c1d";

const entry = (over: Partial<ErrorEntry> = {}): ErrorEntry => ({
  kind: "error",
  at: NOW,
  profile: 1,
  cause: "quota",
  sources: ["step"],
  disposition: "observed",
  ...over,
});

/** Win32 keeps private storage strictly opt-in; POSIX needs no flag at all. */
const STORAGE_FLAGS = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_WIN32_STORAGE: "1",
} as const;

/**
 * Enable the opt-in private storage for a test that performs real writes and
 * restore the previous environment in `finally`. A no-op on POSIX.
 */
async function withStorageFlags<T>(run: () => Promise<T>): Promise<T> {
  if (process.platform !== "win32") return run();
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(STORAGE_FLAGS)) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  try {
    return await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function withUsage<T>(
  fn: (usage: UsageObserver, dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-gpt-rotation-events-"));
  try {
    return await withStorageFlags(() => fn(createUsage(dir, () => NOW), dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("error history observer", () => {
  test("exposes the documented history surface", async () => {
    await withUsage(async (usage) => {
      assert.deepEqual(
        [
          typeof usage.recordError,
          typeof usage.updateError,
          typeof usage.exhausted,
          typeof usage.history,
        ],
        ["function", "function", "function", "function"],
      );
    });
  });

  test("records one row and returns a positive handle", async () => {
    await withUsage(async (usage) => {
      const handle = usage.recordError!(entry());
      await usage.flush();
      assert.deepEqual(
        [typeof handle, usage.history!().length],
        ["number", 1],
      );
    });
  });

  test("never reuses a handle across distinct rows", async () => {
    await withUsage(async (usage) => {
      const first = usage.recordError!(entry({ profile: 1 }));
      const second = usage.recordError!(entry({ profile: 2 }));
      assert.notEqual(second, first);
    });
  });

  test("amends the handled row in place instead of appending", async () => {
    await withUsage(async (usage) => {
      const handle = usage.recordError!(entry())!;
      await usage.flush();
      usage.updateError!(handle, entry({ disposition: "switched" }));
      await usage.flush();
      const rows = usage.history!();
      assert.deepEqual(
        [rows.length, rows.map((row) => row.kind === "error" && row.disposition)],
        [1, ["switched"]],
      );
    });
  });

  test("ignores an update for a handle it never issued", async () => {
    await withUsage(async (usage) => {
      usage.recordError!(entry());
      await usage.flush();
      usage.updateError!(999_999, entry({ disposition: "stopped" }));
      await usage.flush();
      assert.equal(
        usage.history!().map((row) => row.kind === "error" && row.disposition)[0],
        "observed",
      );
    });
  });

  test("rejects, rather than stores, an entry carrying raw payload text", async () => {
    await withUsage(async (usage) => {
      const wide = { ...entry(), message: SENTINEL, credentialID: SENTINEL };
      const handle = usage.recordError!(wide as ErrorEntry);
      await usage.flush();
      assert.deepEqual([handle, usage.history!().length], [undefined, 0]);
    });
  });

  test("persists exactly the allowlisted keys", async () => {
    await withUsage(async (usage, dir) => {
      usage.recordError!(entry());
      await usage.flush();
      const raw = await readFile(join(dir, "error-history.json"), "utf8");
      const parsed = parseDashboardHistory(JSON.parse(raw));
      assert.deepEqual(Object.keys(parsed!.entries[0]!).sort(), [
        "at",
        "cause",
        "disposition",
        "kind",
        "profile",
        "sources",
      ]);
      assert.equal(raw.includes(SENTINEL), false);
    });
  });

  test("keeps the newest rows when the bound is reached", async () => {
    await withUsage(async (usage) => {
      for (let index = 0; index < MAX_HISTORY_ENTRIES + 5; index += 1) {
        usage.recordError!(
          entry({ at: NOW + index * 1000, profile: index + 1 }),
        );
      }
      await usage.flush();
      const rows = usage.history!();
      assert.deepEqual(
        [rows.length, rows[rows.length - 1]?.at],
        [MAX_HISTORY_ENTRIES, NOW + (MAX_HISTORY_ENTRIES + 4) * 1000],
      );
    });
  });

  test("appends exhaustion as its own closed-enum row", async () => {
    await withUsage(async (usage) => {
      const exhaustion: ExhaustionEntry = {
        kind: "exhausted",
        at: NOW,
        profiles: 3,
        reason: "quota",
      };
      usage.recordError!(entry());
      usage.exhausted!(exhaustion);
      await usage.flush();
      const last = usage.history!().at(-1);
      assert.deepEqual([last?.kind, last?.kind === "exhausted" && last.reason], [
        "exhausted",
        "quota",
      ]);
    });
  });

  test("reloads its rows from the sidecar after a restart", async () => {
    await withUsage(async (usage, dir) => {
      usage.recordError!(entry());
      await usage.flush();
      const restarted = createUsage(dir, () => NOW);
      restarted.recordError!(entry({ profile: 2, at: NOW + 1000 }));
      await restarted.flush();
      assert.equal(restarted.history!().length, 2);
    });
  });

  test("hands out a copy so callers cannot mutate stored rows", async () => {
    await withUsage(async (usage) => {
      usage.recordError!(entry());
      await usage.flush();
      const rows = usage.history!() as HistoryEntry[];
      rows.push(entry({ profile: 9 }));
      assert.equal(usage.history!().length, 1);
    });
  });

  test("keeps history separate from the usage counters", async () => {
    await withUsage(async (usage) => {
      usage.inventory(["cred-alpha-111", "cred-bravo-222"], "cred-alpha-111");
      await usage.flush();
      const before = usage.snapshot!()!.profiles.map((item) => item.errors);
      usage.recordError!(entry({ profile: 1 }));
      await usage.flush();
      assert.deepEqual(
        usage.snapshot!()!.profiles.map((item) => item.errors),
        before,
      );
    });
  });
});
// Attribution gate. Classification (which payload is eligible at all) is
// covered by tests/opencode-gpt-rotation-failure.test.ts; this section only
// checks that an eligible failure still cannot activate without a single,
// fresh, unambiguous attribution.
const gate = (): Gate => ({
  busy: false,
  epoch: 0,
  cooldownUntil: 0,
  excludedUntil: new Map(),
});

function portFor(ids: readonly string[]): {
  port: Port;
  activations: string[];
} {
  const activations: string[] = [];
  // Mirror the host: `active()` reports the credential that is actually live, so
  // a successful `activate()` must move it. A fake pinned to `ids[0]` would
  // report the pre-activation credential and turn a verified switch into
  // `failed`.
  let current = ids[0] ?? "cred-alpha-111";
  const connection = (id: string) => ({
    type: "credential",
    id,
    method: "oauth",
  });
  return {
    activations,
    port: {
      active: async () => connection(current),
      connections: async () => ids.map((id) => connection(id)),
      activate: async (id: string) => {
        activations.push(id);
        // Only a completed activation changes the live credential; this fake
        // never rejects, and it still never reports an id outside the inventory.
        if (ids.includes(id)) current = id;
      },
    },
  };
}

const failure = (over: Partial<Failure> = {}): Failure => ({
  providerID: "openai",
  type: "provider.chatgpt-limit",
  observedCredentialID: "cred-alpha-111",
  observedEpoch: 0,
  observedAt: NOW,
  stepCredentialID: "cred-alpha-111",
  ...over,
});

describe("attribution gate", () => {
  test("activates the next profile on a fresh, unique attribution", async () => {
    const fake = portFor(["cred-alpha-111", "cred-bravo-222"]);
    const result = await rotateDetailed(failure(), fake.port, gate(), () => NOW);
    assert.deepEqual(
      [result.outcome, fake.activations],
      ["activated", ["cred-bravo-222"]],
    );
  });

  test("does not activate on an attribution older than the trust window", async () => {
    const fake = portFor(["cred-alpha-111", "cred-bravo-222"]);
    const result = await rotateDetailed(
      failure({ observedAt: NOW - SNAPSHOT_TTL_MS * 2 }),
      fake.port,
      gate(),
      () => NOW,
    );
    assert.deepEqual(
      [result.outcome === "activated", fake.activations.length],
      [false, 0],
    );
  });

  test("does not activate on an ambiguous duplicate inventory", async () => {
    const fake = portFor([
      "cred-alpha-111",
      "cred-alpha-111",
      "cred-bravo-222",
    ]);
    const result = await rotateDetailed(failure(), fake.port, gate(), () => NOW);
    assert.deepEqual(
      [result.outcome === "activated", fake.activations.length],
      [false, 0],
    );
  });
});
