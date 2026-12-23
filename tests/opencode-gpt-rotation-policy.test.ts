/**
 * TEMPORARY diagnostics: an `unavailable` verdict from `rotateCore` must name
 * the check that produced it with a fixed allowlisted code, so the suppression
 * can be attributed from `rotation.log` alone. No profile, log directory or
 * real file is touched.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";

import { rotateConfirmed } from "../plugins/opencode-gpt-rotation/policy.ts";
import type { Gate, Port } from "../plugins/opencode-gpt-rotation/policy.ts";
import { isStaleReason } from "../plugins/opencode-gpt-rotation/stale-reasons.ts";

/** Fixed clock instant for every call below. */
const AT = 1_700_000_000_000;

function makeGate(): Gate {
  return {
    busy: false,
    epoch: 0,
    cooldownUntil: 0,
    excludedUntil: new Map(),
  };
}

function connectionFor(id: string): unknown {
  return { type: "credential", id, label: id.toUpperCase(), method: "oauth" };
}

function makePort(
  entries: readonly unknown[],
  active: string | undefined,
): Port & { readonly activated: string[] } {
  const activated: string[] = [];
  return {
    activated,
    async active() {
      return entries.find(
        (entry) => (entry as { id?: unknown }).id === active,
      );
    },
    async connections() {
      return entries;
    },
    async activate(credentialID: string) {
      activated.push(credentialID);
    },
  };
}

function quotaFailureAt(
  observedCredentialID: string,
  observedEpoch: number,
): {
  failure: {
    providerID: string
    type: string
    observedCredentialID: string
    observedEpoch: number
    observedAt: number
  }
  cause: 'quota'
} {
  return {
    failure: {
      providerID: "openai",
      type: "provider.chatgpt-limit",
      observedCredentialID,
      observedEpoch,
      observedAt: AT,
    },
    cause: "quota",
  };
}

describe("rotateConfirmed unavailable diagnostics", () => {
  test("names the check behind an unavailable verdict with an allowlisted code", async () => {
    const gate = makeGate();
    const port = makePort([connectionFor("a")], "a");

    const result = await rotateConfirmed(
      quotaFailureAt("a", gate.epoch),
      port,
      gate,
      () => AT,
    );

    assert.equal(result.outcome, "unavailable");
    assert.deepEqual(port.activated, []);
    assert.equal(typeof result.why, "string");
    assert.match(result.why ?? "", /^[a-z][a-z0-9-]*$/);
    assert.ok(
      isStaleReason(result.why),
      `why ${String(result.why)} must be in the stale-reason allowlist`,
    );
  });

  test("names the unreadable active read as unavailable-active", async () => {
    const gate = makeGate();
    const entries = [connectionFor("a"), connectionFor("b")];
    const port: Port = {
      async active() {
        throw new Error("active unavailable");
      },
      async connections() {
        return entries;
      },
      async activate() {},
    };

    const result = await rotateConfirmed(
      quotaFailureAt("a", gate.epoch),
      port,
      gate,
      () => AT,
    );

    assert.equal(result.outcome, "unavailable");
    assert.equal(result.why, "unavailable-active");
  });
});
