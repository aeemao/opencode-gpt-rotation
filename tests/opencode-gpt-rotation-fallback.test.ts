import test, { describe } from "node:test";
import assert from "node:assert/strict";

import { validateConfirmed } from "../plugins/opencode-gpt-rotation/policy.ts";
import type { Failure } from "../plugins/opencode-gpt-rotation/policy.ts";

// Minimal fixture, copied locally so this file never loads the large policy
// suite (or the plugin SDK it stubs).

function failureAt(overrides: Partial<Failure> = {}): Failure {
  return {
    providerID: "openai",
    type: "provider.server-error",
    observedCredentialID: "a",
    observedEpoch: 0,
    observedAt: 10_000,
    ...overrides,
  };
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

// The fallback path needs both the master switch and its own flag, and the
// fallback is dispatched under the `quota` cause. Every block lists all env
// keys the test depends on, so an ambient value cannot leak in.
const FALLBACK_ON = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_FALLBACK_ROTATION: "1",
  OPENAI_OAUTH_WIN32_STORAGE: "0",
} as const;
const FALLBACK_OFF = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_FALLBACK_ROTATION: "0",
  OPENAI_OAUTH_WIN32_STORAGE: "0",
} as const;
const UPSTREAM = {
  OPENAI_OAUTH_PATCHES: undefined,
  OPENAI_OAUTH_FALLBACK_ROTATION: "1",
  OPENAI_OAUTH_WIN32_STORAGE: "0",
} as const;

describe("fallback confirmation", () => {
  test("accepts a provider rejection on a known credential", async () => {
    await withEnv(FALLBACK_ON, () => {
      const failure = failureAt();
      assert.deepEqual(validateConfirmed({ failure, cause: "quota" }), {
        failure,
        cause: "quota",
      });
    });
  });

  test("never takes provider.auth from the fallback path", async () => {
    await withEnv(FALLBACK_ON, () => {
      const failure = failureAt({ type: "provider.auth" });
      assert.equal(validateConfirmed({ failure, cause: "quota" }), undefined);
    });
  });

  test("rejects a rejection without an observed credential id", async () => {
    await withEnv(FALLBACK_ON, () => {
      const failure = failureAt({ observedCredentialID: "" });
      assert.equal(validateConfirmed({ failure, cause: "quota" }), undefined);
    });
  });

  test("stays upstream with the master switch off", async () => {
    await withEnv(UPSTREAM, () => {
      const failure = failureAt();
      assert.equal(validateConfirmed({ failure, cause: "quota" }), undefined);
    });
  });

  test("stays exact when only the fallback flag is off", async () => {
    await withEnv(FALLBACK_OFF, () => {
      const failure = failureAt();
      assert.equal(validateConfirmed({ failure, cause: "quota" }), undefined);
    });
  });
});