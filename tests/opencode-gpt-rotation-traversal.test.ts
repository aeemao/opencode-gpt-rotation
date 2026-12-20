import test, { describe } from "node:test";
import assert from "node:assert/strict";

import { activateNext } from "../plugins/opencode-gpt-rotation/policy.ts";
import type { Gate, ManualPort } from "../plugins/opencode-gpt-rotation/policy.ts";

// Minimal local fixtures: the plugin SDK is never loaded here.

/** Fixed clock instant for every activation below. */
const AT = 1_700_000_000_000;

function makeGate(): Gate {
  return {
    busy: false,
    epoch: 0,
    cooldownUntil: 0,
    excludedUntil: new Map(),
  };
}

type PortOptions = Readonly<{
  /** Inventory order, as the port reports it. */
  ids: readonly string[];
  /** Credential the port reports as active on every read. */
  active: string;
  /** Stable display numbers; defaults to the inventory order, one-based. */
  numbers?: Readonly<Record<string, number>>;
  /** Ids whose connection carries `status: 'needs_auth'`. */
  needsAuth?: readonly string[];
  selectable?: (credentialID: string) => boolean;
  authorized?: () => boolean;
  /** Replaces the default "the active credential really changed" effect. */
  activate?: (credentialID: string) => void;
  /** Observes the one-based number of each `active()` read. */
  onActiveRead?: (readNumber: number) => void;
}>;

/**
 * One in-memory `ManualPort` plus the evidence a test asserts on: which ids
 * were activated, which ids the selectability check was asked about, and the
 * credential the port currently reports as active.
 */
function makePort(options: PortOptions) {
  const needsAuth = new Set(options.needsAuth ?? []);
  const listing = options.ids.map((id) =>
    needsAuth.has(id)
      ? {
          type: "credential",
          id,
          label: id.toUpperCase(),
          method: "oauth",
          status: "needs_auth",
        }
      : { type: "credential", id, label: id.toUpperCase(), method: "oauth" },
  );
  const numbers =
    options.numbers ??
    Object.fromEntries(options.ids.map((id, index) => [id, index + 1]));

  const activated: string[] = [];
  const selectableCalls: string[] = [];
  let active = options.active;
  let reads = 0;

  const port: ManualPort = {
    async active() {
      reads += 1;
      options.onActiveRead?.(reads);
      return listing.find((entry) => entry.id === active);
    },
    async connections() {
      return listing;
    },
    async activate(credentialID: string) {
      activated.push(credentialID);
      if (options.activate === undefined) active = credentialID;
      else options.activate(credentialID);
    },
    profileNumbers(ids: readonly string[]) {
      return ids.map((id) => numbers[id]);
    },
    current() {
      return true;
    },
    selectable: options.selectable
      ? (credentialID: string) => {
          selectableCalls.push(credentialID);
          return options.selectable?.(credentialID) === true;
        }
      : undefined,
    authorized: options.authorized,
  };

  return { port, activated, selectableCalls, activeID: () => active };
}

describe("activateNext circular traversal", () => {
  test("walks the numbered profiles circularly from the expected active one", async () => {
    const gate = makeGate();
    const { port, activated, activeID } = makePort({
      ids: ["a", "b", "c"],
      active: "a",
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 1, to: 2 },
    );
    assert.deepEqual(activated, ["b"]);
    assert.equal(activeID(), "b");
    assert.equal(gate.lastActivatedID, "b");

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 2, expectedEpoch: 1 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 2, to: 3 },
    );

    // The last number wraps back to the first one.
    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 3, expectedEpoch: 2 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 3, to: 1 },
    );
    assert.deepEqual(activated, ["b", "c", "a"]);
    assert.equal(activeID(), "a");
  });

  test("follows the port's profile numbers instead of the inventory order", async () => {
    const gate = makeGate();
    // Inventory order is a, b, c but the stable numbering is c, a, b.
    const { port, activated } = makePort({
      ids: ["a", "b", "c"],
      active: "a",
      numbers: { a: 2, b: 3, c: 1 },
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 2, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 2, to: 3 },
    );
    assert.deepEqual(activated, ["b"]);

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 3, expectedEpoch: 1 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 3, to: 1 },
    );
    assert.deepEqual(activated, ["b", "c"]);
  });

  test("skips a live exclusion and keeps it after a verified manual reset", async () => {
    const gate = makeGate();
    gate.excludedUntil.set("b", AT + 1);
    const { port, activated } = makePort({ ids: ["a", "b", "c"], active: "a" });

    // The live exclusion still steers the choice away from b.
    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 1, to: 3 },
    );
    assert.deepEqual(activated, ["c"]);

    // A verified manual activation resets the failover chain, but only the
    // activated profile's own fixed exclusion is cleared: b's live window is
    // still in force, and c never had one.
    assert.equal(gate.excludedUntil.size, 1);
    assert.equal(gate.excludedUntil.get("b"), AT + 1);
    assert.equal(gate.excludedUntil.has("c"), false);
  });

  test("considers an expired exclusion again", async () => {
    const gate = makeGate();
    gate.excludedUntil.set("b", AT - 1);
    const { port, activated } = makePort({ ids: ["a", "b", "c"], active: "a" });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 1, to: 2 },
    );
    assert.deepEqual(activated, ["b"]);
  });

  test("skips a profile that needs a fresh sign-in", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({
      ids: ["a", "b", "c"],
      active: "a",
      needsAuth: ["b"],
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 1, to: 3 },
    );
    assert.deepEqual(activated, ["c"]);
  });
});

describe("activateNext selectable membership", () => {
  test("skips a credential the port does not select", async () => {
    const gate = makeGate();
    const { port, activated, selectableCalls } = makePort({
      ids: ["a", "b", "c"],
      active: "a",
      selectable: (credentialID) => credentialID !== "b",
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 1, to: 3 },
    );
    assert.deepEqual(activated, ["c"]);
    // The frozen membership is consulted on the inventoried credential ids.
    assert.equal(selectableCalls.includes("b"), true);
  });

  test("allows every inventoried credential when no selectability check exists", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({ ids: ["a", "b", "c"], active: "a" });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 1, to: 2 },
    );
    assert.deepEqual(activated, ["b"]);
  });

  test("denies the whole selection when the selectability check throws", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({
      ids: ["a", "b"],
      active: "a",
      selectable: () => {
        throw new Error("pool membership unavailable");
      },
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "no-candidate" },
    );
    assert.deepEqual(activated, []);
  });
});

describe("activateNext rejected selections", () => {
  test("reports no-candidate when the active profile is the only one", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({ ids: ["a"], active: "a" });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "no-candidate" },
    );
    assert.deepEqual(activated, []);
    assert.equal(gate.epoch, 0);
    assert.equal(gate.lastActivatedID, undefined);
    assert.equal(gate.busy, false);
  });

  test("reports no-candidate when every other profile is excluded or unselectable", async () => {
    const gate = makeGate();
    gate.excludedUntil.set("b", AT + 1);
    const { port, activated } = makePort({
      ids: ["a", "b", "c"],
      active: "a",
      selectable: (credentialID) => credentialID !== "c",
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "no-candidate" },
    );
    assert.deepEqual(activated, []);
    assert.equal(gate.excludedUntil.get("b"), AT + 1);
    assert.equal(gate.epoch, 0);
  });

  test("refuses a duplicate inventory without activating", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({
      ids: ["a", "b", "b"],
      active: "a",
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "unavailable" },
    );
    assert.deepEqual(activated, []);
    assert.equal(gate.busy, false);
  });

  test("refuses a duplicate display number without activating", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({
      ids: ["a", "b", "c"],
      active: "a",
      numbers: { a: 1, b: 1, c: 3 },
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "unavailable" },
    );
    assert.deepEqual(activated, []);
  });

  test("rejects a stale epoch or an unknown expected active number", async () => {
    const gate = makeGate();
    gate.epoch = 1;
    const { port, activated } = makePort({ ids: ["a", "b"], active: "a" });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "stale", why: "expected-epoch" },
    );

    const fresh = makeGate();
    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 9, expectedEpoch: 0 },
        port,
        fresh,
        () => AT,
      ),
      { outcome: "stale", why: "expected-entry" },
    );
    assert.deepEqual(activated, []);
    assert.equal(gate.excludedUntil.size, 0);
  });

  test("reports busy while another activation holds the lock", async () => {
    const gate = makeGate();
    gate.busy = true;
    const { port, activated } = makePort({ ids: ["a", "b"], active: "a" });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "busy" },
    );
    assert.deepEqual(activated, []);
    assert.equal(gate.busy, true);
  });

  test("rejects a selection carrying a manual target number", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({ ids: ["a", "b"], active: "a" });

    const selection = {
      targetNumber: 2,
      expectedActiveNumber: 1,
      expectedEpoch: 0,
    } as unknown as Parameters<typeof activateNext>[0];

    assert.deepEqual(
      await activateNext(selection, port, gate, () => AT),
      { outcome: "stale", why: "target-missing" },
    );
    assert.deepEqual(activated, []);
    assert.equal(gate.busy, false);
  });
});

describe("activateNext verified activation", () => {
  test("reports the switch only when the post-activation read confirms it", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({ ids: ["a", "b"], active: "a" });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 1, to: 2 },
    );
    assert.deepEqual(activated, ["b"]);
    assert.equal(gate.lastActivatedID, "b");
    assert.equal(gate.epoch, 1);
  });

  test("fails when the port did not really change the active credential", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({
      ids: ["a", "b"],
      active: "a",
      activate: () => {
        // Accepted the call but kept a as the active credential.
      },
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "failed", from: 1, to: 2 },
    );
    assert.deepEqual(activated, ["b"]);
    assert.equal(gate.lastActivatedID, undefined);
  });
});

describe("activateNext authority", () => {
  test("denies the switch when authority is revoked during the final read", async () => {
    const gate = makeGate();
    let revoked = false;
    const { port, activated } = makePort({
      ids: ["a", "b"],
      active: "a",
      // The last read before the activation revokes the authority.
      onActiveRead: (readNumber) => {
        if (readNumber >= 2) revoked = true;
      },
      authorized: () => !revoked,
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "stale", why: "owner-unauthorized" },
    );
    assert.deepEqual(activated, []);
    assert.equal(gate.epoch, 0);
    assert.equal(gate.lastActivatedID, undefined);
    assert.equal(gate.busy, false);
  });

  test("denies the switch when the authority check throws", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({
      ids: ["a", "b"],
      active: "a",
      authorized: () => {
        throw new Error("authority unavailable");
      },
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "stale", why: "owner-unauthorized" },
    );
    assert.deepEqual(activated, []);
    assert.equal(gate.busy, false);
  });

  test("switches when the authority check allows it", async () => {
    const gate = makeGate();
    const { port, activated } = makePort({
      ids: ["a", "b"],
      active: "a",
      authorized: () => true,
    });

    assert.deepEqual(
      await activateNext(
        { expectedActiveNumber: 1, expectedEpoch: 0 },
        port,
        gate,
        () => AT,
      ),
      { outcome: "activated", from: 1, to: 2 },
    );
    assert.deepEqual(activated, ["b"]);
  });
});

