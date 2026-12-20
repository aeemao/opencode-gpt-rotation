import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

/** Prefix every flag variable shares. */
const ENV_PREFIX = "OPENAI_OAUTH_";

/**
 * Snapshot and clear every ambient `OPENAI_OAUTH_*` value. The user
 * environment sets several of them, so a fixed list of keys would let the rest
 * leak into the test.
 */
function clearFlagEnv(): Array<readonly [string, string | undefined]> {
  const saved = Object.keys(process.env)
    .filter((key) => key.startsWith(ENV_PREFIX))
    .map((key) => [key, process.env[key]] as const);
  for (const [key] of saved) delete process.env[key];
  return saved;
}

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
 * Run one body against a fresh private root with every `OPENAI_OAUTH_*`
 * variable cleared. The body receives the root and the platform rotation
 * directory inside it, so it can prepare the config path itself — a link, a
 * hard link or an oversized file. The root is removed afterwards, so nothing
 * outside the isolated temp directory is touched.
 */
async function withRoot(
  fn: (root: string, directory: string) => void | Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "rotation-flags-"));
  const savedEnv = clearFlagEnv();
  const savedRoot = process.env[ROOT_KEY];
  try {
    process.env[ROOT_KEY] = root;
    await fn(root, rotationDirectory(root));
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (savedRoot === undefined) delete process.env[ROOT_KEY];
    else process.env[ROOT_KEY] = savedRoot;
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Run one body against a private config file (or none) with every
 * `OPENAI_OAUTH_*` variable cleared, restoring the environment afterwards.
 */
async function withConfigFile(
  contents: string | Buffer | undefined,
  fn: () => void | Promise<void>,
): Promise<void> {
  await withRoot(async (_root, directory) => {
    if (contents !== undefined) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "rotation-flags.json"), contents);
    }
    await fn();
  });
}

/**
 * Cross a synchronous pass boundary and let the clock advance. The loader
 * shares one file probe per synchronous pass, so a test that rewrites the
 * config file has to wait for the next pass — and for a later modification
 * time, which is what the loader compares.
 */
function nextPass(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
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

// ---------------------------------------------------------------------------
// Bounded, no-follow read of `rotation-flags.json`
//
// The loader refuses anything that is not a plain single-link regular file
// inside a plain directory: a symbolic link, a directory junction, a hard link
// or an oversized file keeps the built-in defaults instead of being followed or
// read. Every case lives in its own temp root and is removed afterwards.
// ---------------------------------------------------------------------------

/** The documented upper bound of the config file. */
const CONFIG_LIMIT_BYTES = 64 * 1024;

/** Valid flag JSON padded with `size` filler characters. */
function paddedConfig(size: number): string {
  return JSON.stringify({ patches: true, padding: "x".repeat(size) });
}

describe("rotation-flags.json file safety", () => {
  test("reads a plain single-link file and refuses a hard-linked one", async () => {
    // The documented case: one name, one link, read as before.
    await withConfigFile('{"patches": true, "backoff": true}', () => {
      assert.equal(patchesEnabled(), true);
      assert.equal(backoffEnabled(), true);
    });

    // A second name for the same content would share the file with an
    // unrelated path, so the loader refuses it and keeps the defaults.
    await withRoot((root, directory) => {
      const target = join(root, "hardlink-target.json");
      writeFileSync(target, '{"patches": true}');
      mkdirSync(directory, { recursive: true });
      linkSync(target, join(directory, "rotation-flags.json"));
      assert.equal(statSync(target).nlink, 2);

      assert.equal(patchesEnabled(), false);
      assert.equal(backoffEnabled(), false);
      assert.equal(rotationExclusionBaseMS(), 1_800_000);
    });
  });

  test("refuses an oversized file and keeps the defaults", async () => {
    // Below the bound the file is still honoured.
    const below = paddedConfig(CONFIG_LIMIT_BYTES - 128);
    assert.ok(Buffer.byteLength(below) <= CONFIG_LIMIT_BYTES);
    await withConfigFile(below, () => {
      assert.equal(patchesEnabled(), true);
    });

    // Above the bound the file is not read at all: no partial value, no throw.
    const above = paddedConfig(CONFIG_LIMIT_BYTES);
    assert.ok(Buffer.byteLength(above) > CONFIG_LIMIT_BYTES);
    await withConfigFile(above, () => {
      assert.equal(patchesEnabled(), false);
      assert.equal(backoffEnabled(), false);
      assert.equal(rotationExclusionBaseMS(), 1_800_000);
    });
  });

  test("picks up a changed file on the next read pass", async () => {
    await withRoot(async (_root, directory) => {
      mkdirSync(directory, { recursive: true });
      const file = join(directory, "rotation-flags.json");

      writeFileSync(file, '{"patches": true, "backoff": "1"}');
      assert.equal(patchesEnabled(), true);
      assert.equal(backoffEnabled(), true);

      // Same length, different content, so only the modification time can tell
      // the two versions apart.
      writeFileSync(file, '{"patches": true, "backoff": "0"}');
      assert.equal(
        statSync(file).size,
        Buffer.byteLength('{"patches": true, "backoff": "1"}'),
      );
      await nextPass();
      assert.equal(patchesEnabled(), true);
      assert.equal(backoffEnabled(), false);

      // A different file is picked up as a whole, numbers included.
      writeFileSync(file, '{"patches": true, "recoveryTimeoutMS": 7000}');
      await nextPass();
      assert.equal(recoveryTimeoutMS(), 7_000);

      // A corrupt version replaces the previous values instead of keeping them.
      writeFileSync(file, "{ not json");
      await nextPass();
      assert.equal(patchesEnabled(), false);
      assert.equal(recoveryTimeoutMS(), 5_000);
    });
  });

  test("refuses a config file behind a substituted data directory", async (t) => {
    await withRoot((root, directory) => {
      const outside = join(root, "outside-directory");
      mkdirSync(outside, { recursive: true });
      const payload = '{"patches": true}';
      writeFileSync(join(outside, "rotation-flags.json"), payload);

      try {
        symlinkSync(
          outside,
          directory,
          process.platform === "win32" ? "junction" : "dir",
        );
      } catch (error) {
        t.skip(
          `directory links unavailable: ${(error as { code?: string }).code}`,
        );
        return;
      }

      // The link is refused instead of followed, so nothing behind it is read.
      assert.equal(patchesEnabled(), false);
      assert.equal(backoffEnabled(), false);
      assert.equal(lstatSync(directory).isSymbolicLink(), true);
      assert.equal(
        readFileSync(join(outside, "rotation-flags.json"), "utf8"),
        payload,
      );
    });
  });

  test("refuses a symbolic link at the config path", async (t) => {
    await withRoot((root, directory) => {
      const target = join(root, "symlink-target.json");
      const payload = '{"patches": true}';
      writeFileSync(target, payload);
      mkdirSync(directory, { recursive: true });
      const file = join(directory, "rotation-flags.json");

      try {
        symlinkSync(target, file, "file");
      } catch (error) {
        t.skip(`file links unavailable: ${(error as { code?: string }).code}`);
        return;
      }

      assert.equal(patchesEnabled(), false);
      assert.equal(lstatSync(file).isSymbolicLink(), true);
      assert.equal(readFileSync(target, "utf8"), payload);
    });
  });
});