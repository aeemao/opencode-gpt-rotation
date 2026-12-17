import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  backoffEnabled,
  codexPoolEnabled,
  codexPoolMembers,
  patchesEnabled,
  recoveryTimeoutMS,
  rotationExclusionBaseMS,
} from "../plugins/opencode-gpt-rotation/flags.ts";

// The loader resolves `rotation-flags.json` through `dataDirectory()`, which
// reads the environment on every call. Each test therefore gets a fresh temp
// root and points the platform variable at it, so the real user directory is
// never touched and no cache entry survives between tests (a new root means a
// new path).

/** Every environment variable the flags under test read. */
const FLAG_KEYS = [
  "OPENAI_OAUTH_PATCHES",
  "OPENAI_OAUTH_CODEX_POOL",
  "OPENAI_OAUTH_CODEX_POOL_IDS",
  "OPENAI_OAUTH_BACKOFF",
  "OPENAI_OAUTH_ROTATION_EXCLUSION_MS",
  "OPENAI_OAUTH_WIN32_STORAGE",
] as const;

/** Environment variable `dataDirectory()` uses on this platform. */
function platformRootKey(): string {
  if (process.platform === "win32") return "LOCALAPPDATA";
  if (process.platform === "darwin") return "HOME";
  return "XDG_STATE_HOME";
}

/** `dataDirectory()` for one root, mirroring the platform layout. */
function rotationDirectory(root: string): string {
  if (process.platform === "darwin") {
    return join(root, "Library", "Logs", "OpenCodeRotation");
  }
  return join(root, "OpenCodeRotation");
}

const ROOT_KEY = platformRootKey();

/**
 * Run one body against a private config file (or none) with every flag
 * variable cleared, restoring the environment afterwards.
 */
async function withConfigFile(
  contents: string | Buffer | undefined,
  fn: () => void | Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "rotation-flags-"));
  const keys = [...FLAG_KEYS, ROOT_KEY];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  try {
    for (const key of FLAG_KEYS) delete process.env[key];
    process.env[ROOT_KEY] = root;
    if (contents !== undefined) {
      const directory = rotationDirectory(root);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "rotation-flags.json"), contents);
    }
    await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

describe("rotation-flags.json", () => {
  test("a present environment variable beats the file", async () => {
    await withConfigFile('{"patches": true, "backoff": true}', () => {
      process.env.OPENAI_OAUTH_PATCHES = "0";
      assert.equal(patchesEnabled(), false);
    });

    await withConfigFile('{"patches": false, "backoff": false}', () => {
      process.env.OPENAI_OAUTH_PATCHES = "1";
      process.env.OPENAI_OAUTH_BACKOFF = "1";
      assert.equal(patchesEnabled(), true);
      assert.equal(backoffEnabled(), true);
    });

    // The master switch stays off while the file is absent, regardless.
    await withConfigFile(undefined, () => {
      assert.equal(patchesEnabled(), false);
      assert.equal(backoffEnabled(), false);
    });
  });

  test("falls back to the file value when the variable is absent", async () => {
    await withConfigFile(
      '{"patches": true, "codexPool": true, "codexPoolIds": " Alpha , beta "}',
      () => {
        assert.equal(patchesEnabled(), true);
        assert.equal(codexPoolEnabled(), true);
        assert.deepEqual([...codexPoolMembers()].sort(), ["alpha", "beta"]);
      },
    );

    await withConfigFile('{"patches": false}', () => {
      assert.equal(patchesEnabled(), false);
    });
  });

  test("ignores a corrupt file and keeps the defaults", async () => {
    await withConfigFile("{ this is not json", () => {
      assert.equal(patchesEnabled(), false);
      assert.equal(codexPoolEnabled(), false);
      assert.deepEqual([...codexPoolMembers()], []);
      // The unpatched base is the upstream 30 minutes.
      assert.equal(rotationExclusionBaseMS(), 1_800_000);
    });
  });

  test("ignores a leading UTF-8 BOM", async () => {
    // Windows PowerShell 5.1 `Set-Content` and `Out-File` write UTF-8 with a
    // BOM by default; the file must still be read instead of treated as absent.
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ patches: true, recoveryTimeoutMS: 7000 })),
    ]);
    await withConfigFile(bytes, () => {
      assert.equal(patchesEnabled(), true);
      assert.equal(recoveryTimeoutMS(), 7_000);
    });
  });

  test("parses booleans only from 1, 0, true and false", async () => {
    await withConfigFile('{"patches": true, "backoff": "0"}', () => {
      assert.equal(backoffEnabled(), false);
    });

    await withConfigFile('{"patches": "true", "backoff": " FALSE "}', () => {
      assert.equal(patchesEnabled(), true);
      assert.equal(backoffEnabled(), false);
    });

    await withConfigFile('{"patches": true, "backoff": false}', () => {
      assert.equal(backoffEnabled(), false);
    });

    // A number, a null and an unknown key are ignored silently: the backoff
    // default (on) survives, and an unknown key cannot turn anything on.
    await withConfigFile(
      '{"patches": true, "backoff": 1, "win32Storage": null, "unknown": true}',
      () => {
        assert.equal(backoffEnabled(), true);
        assert.equal(patchesEnabled(), true);
      },
    );

    await withConfigFile('{"patches": true, "backoff": "yes"}', () => {
      assert.equal(backoffEnabled(), true);
    });
  });

  test("honours a numeric rotationExclusionMS from the file", async () => {
    await withConfigFile('{"patches": true, "rotationExclusionMS": 123456}', () => {
      assert.equal(rotationExclusionBaseMS(), 123_456);
    });

    await withConfigFile('{"patches": true, "rotationExclusionMS": 0}', () => {
      assert.equal(rotationExclusionBaseMS(), 0);
    });

    // A string or a negative number is not a usable base: the patched default
    // (5 hours) stays in place.
    await withConfigFile(
      '{"patches": true, "rotationExclusionMS": "123456"}',
      () => {
        assert.equal(rotationExclusionBaseMS(), 18_000_000);
      },
    );

    await withConfigFile('{"patches": true, "rotationExclusionMS": -5}', () => {
      assert.equal(rotationExclusionBaseMS(), 18_000_000);
    });

    // The environment still wins over the file value.
    await withConfigFile('{"patches": true, "rotationExclusionMS": 123456}', () => {
      process.env.OPENAI_OAUTH_ROTATION_EXCLUSION_MS = "999";
      assert.equal(rotationExclusionBaseMS(), 999);
    });
  });
});