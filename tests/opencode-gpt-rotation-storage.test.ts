import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  link,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

import {
  dataDirectory,
  privateStorageSupported,
} from "../plugins/opencode-gpt-rotation/paths.ts";
import { createReporter } from "../plugins/opencode-gpt-rotation/reporting.ts";
import { createUsage } from "../plugins/opencode-gpt-rotation/usage.ts";

const FIXED_AT = 1_700_000_000_000;
const ALPHA = "cred-alpha-storage-111";

async function withTempDir<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "opencode-gpt-rotation-storage-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Replace the given environment variables for one call and restore them
 * afterwards, including variables that were previously unset.
 */
async function withEnv<T>(
  values: Readonly<Record<string, string | undefined>>,
  run: () => Promise<T> | T,
): Promise<T> {
  const names = Object.keys(values);
  const saved = new Map<string, string | undefined>(
    names.map((name) => [name, process.env[name]]),
  );
  try {
    for (const name of names) {
      const value = values[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    return await run();
  } finally {
    for (const name of names) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function positiveMode(value: number): number {
  return value & 0o777;
}

describe("dataDirectory", () => {
  test("uses the absolute macOS home under Library/Logs", async () => {
    await withTempDir(async (root) => {
      const home = join(root, "home");
      await mkdir(home, { mode: 0o700 });
      await withEnv({ HOME: home, LOCALAPPDATA: undefined }, () => {
        const directory = dataDirectory("darwin");
        assert.equal(
          directory,
          posix.join(home, "Library", "Logs", "OpenCodeRotation"),
        );
        assert.equal(posix.isAbsolute(directory), true);
      });
    });
  });

  test("prefers an absolute XDG state home on POSIX platforms", async () => {
    await withTempDir(async (root) => {
      const xdg = join(root, "xdg");
      await withEnv({ HOME: join(root, "home"), XDG_STATE_HOME: xdg }, () => {
        assert.equal(
          dataDirectory("linux"),
          posix.join(xdg, "OpenCodeRotation"),
        );
      });
    });
  });

  test("falls back to the absolute home when XDG is unset or empty", async () => {
    await withTempDir(async (root) => {
      const home = join(root, "home");
      const expected = posix.join(
        home,
        ".local",
        "state",
        "OpenCodeRotation",
      );
      await withEnv({ HOME: home, XDG_STATE_HOME: undefined }, () => {
        assert.equal(dataDirectory("linux"), expected);
      });
      await withEnv({ HOME: home, XDG_STATE_HOME: "" }, () => {
        assert.equal(dataDirectory("linux"), expected);
      });
    });
  });

  test("rejects a relative XDG value and never resolves it against cwd", async () => {
    await withTempDir(async (root) => {
      const home = join(root, "home");
      await withEnv(
        { HOME: home, XDG_STATE_HOME: "relative-state" },
        () => {
          const directory = dataDirectory("linux");
          assert.equal(
            directory,
            posix.join(home, ".local", "state", "OpenCodeRotation"),
          );
          assert.equal(posix.isAbsolute(directory), true);
          assert.equal(directory.includes("relative-state"), false);
        },
      );
    });
  });

  test("returns no directory for a relative home instead of using cwd", async () => {
    await withTempDir(async (root) => {
      await withEnv(
        { HOME: "relative-home", XDG_STATE_HOME: undefined },
        () => {
          assert.equal(dataDirectory("linux"), "");
        },
      );
    });
  });

  test("accepts a drive-qualified Windows LOCALAPPDATA root", async () => {
    await withTempDir(async (root) => {
      const local = `C:\\Users\\tester\\${root.length}\\AppData\\Local`;
      await withEnv({ LOCALAPPDATA: local, HOME: undefined }, () => {
        const directory = dataDirectory("win32");
        assert.equal(directory, win32.join(local, "OpenCodeRotation"));
        assert.equal(win32.isAbsolute(directory), true);
      });
    });
  });

  test("rejects drive-relative Windows roots and falls back to the home root", async () => {
    await withTempDir(async (root) => {
      const home = "C:\\Users\\tester";
      await withEnv({ LOCALAPPDATA: "C:relative-state", HOME: home }, () => {
        const directory = dataDirectory("win32");
        assert.equal(
          directory,
          win32.join(home, "AppData", "Local", "OpenCodeRotation"),
        );
        assert.equal(directory.includes("relative-state"), false);
      });
    });
  });

  test("rejects a root-relative Windows value without a drive", async () => {
    await withTempDir(async (root) => {
      const home = "C:\\Users\\tester";
      await withEnv({ LOCALAPPDATA: "\\root-only", HOME: home }, () => {
        assert.equal(
          dataDirectory("win32"),
          win32.join(home, "AppData", "Local", "OpenCodeRotation"),
        );
      });
    });
  });

  test("returns no directory when every Windows root is relative", async () => {
    await withTempDir(async (root) => {
      await withEnv({ LOCALAPPDATA: "C:relative", HOME: "relative" }, () => {
        assert.equal(dataDirectory("win32"), "");
      });
    });
  });
});

describe("privateStorageSupported", () => {
  test("is false on Windows because owner-only protections are missing", () => {
    assert.equal(privateStorageSupported("win32"), false);
  });

  test("is false for an unknown platform", () => {
    assert.equal(privateStorageSupported("wasm32"), false);
    assert.equal(privateStorageSupported(""), false);
  });

  test("is true on POSIX platforms with the required protection primitives", () => {
    assert.equal(privateStorageSupported("darwin"), true);
    assert.equal(privateStorageSupported("linux"), true);
  });
});

describe("reporting private storage", () => {
  test("refuses a symlinked data directory and writes nothing through it", async () => {
    await withTempDir(async (root) => {
      const outside = join(root, "outside");
      await mkdir(outside, { mode: 0o700 });
      const directory = join(root, "state");
      await symlink(outside, directory);

      const reporter = createReporter({
        directory,
        platform: "linux",
        now: () => FIXED_AT,
        execute: async () => undefined,
      });
      await reporter({ reason: "unmatched" });

      assert.equal((await lstat(directory)).isSymbolicLink(), true);
      await assert.rejects(stat(join(outside, "rotation.log")), {
        code: "ENOENT",
      });
      await assert.rejects(stat(join(outside, "rotation.log.1")), {
        code: "ENOENT",
      });
    });
  });

  test("refuses a directory with unsafe permissions and creates no log", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      await chmod(directory, 0o755);

      const reporter = createReporter({
        directory,
        platform: "linux",
        now: () => FIXED_AT,
        execute: async () => undefined,
      });
      await reporter({ reason: "unmatched" });

      assert.equal(positiveMode((await stat(directory)).mode), 0o755);
      await assert.rejects(stat(join(directory, "rotation.log")), {
        code: "ENOENT",
      });
    });
  });

  test("refuses an existing log with unsafe permissions without appending", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const logPath = join(directory, "rotation.log");
      await writeFile(logPath, "ORIGINAL\n", { mode: 0o600 });
      await chmod(logPath, 0o644);

      const reporter = createReporter({
        directory,
        platform: "linux",
        now: () => FIXED_AT,
        execute: async () => undefined,
      });
      await reporter({ reason: "unmatched" });

      assert.equal(await readFile(logPath, "utf8"), "ORIGINAL\n");
      assert.equal(positiveMode((await stat(logPath)).mode), 0o644);
    });
  });
});

describe("usage private storage", () => {
  test("refuses a symlinked data directory and writes no state through it", async () => {
    await withTempDir(async (root) => {
      const outside = join(root, "outside");
      await mkdir(outside, { mode: 0o700 });
      const directory = join(root, "state");
      await symlink(outside, directory);

      const usage = createUsage(directory, () => FIXED_AT);
      usage.inventory([ALPHA], ALPHA);
      usage.terminal("session-1", "message-1", ALPHA, false, { input: 5 });
      await usage.flush();

      assert.equal(usage.profileNumbers([ALPHA]), undefined);
      assert.equal((await lstat(directory)).isSymbolicLink(), true);
      await assert.rejects(stat(join(outside, "usage.json")), {
        code: "ENOENT",
      });
      await assert.rejects(stat(join(outside, "usage.html")), {
        code: "ENOENT",
      });
    });
  });

  test("refuses a hard-linked state file without overwriting its target", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const target = join(root, "target.json");
      const original = '{"sentinel":"keep-me"}';
      await writeFile(target, original, { mode: 0o600 });
      const targetBefore = await stat(target);
      await link(target, join(directory, "usage.json"));

      const usage = createUsage(directory, () => FIXED_AT);
      usage.inventory([ALPHA], ALPHA);
      usage.terminal("session-1", "message-1", ALPHA, false, { input: 5 });
      await usage.flush();

      assert.equal(await readFile(target, "utf8"), original);
      const targetAfter = await stat(target);
      assert.equal(targetAfter.ino, targetBefore.ino);
      assert.equal(targetAfter.nlink, 2);
      assert.equal(positiveMode(targetAfter.mode), 0o600);
    });
  });

  test("refuses an existing state file with unsafe permissions unchanged", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const statePath = join(directory, "usage.json");
      const original = '{"sentinel":"keep-me"}';
      await writeFile(statePath, original, { mode: 0o600 });
      await chmod(statePath, 0o644);

      const usage = createUsage(directory, () => FIXED_AT);
      usage.inventory([ALPHA], ALPHA);
      usage.terminal("session-1", "message-1", ALPHA, false, { input: 5 });
      await usage.flush();

      assert.equal(await readFile(statePath, "utf8"), original);
      assert.equal(positiveMode((await stat(statePath)).mode), 0o644);
    });
  });

  test("refuses a directory with unsafe permissions and creates no state", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      await chmod(directory, 0o755);

      const usage = createUsage(directory, () => FIXED_AT);
      usage.inventory([ALPHA], ALPHA);
      usage.terminal("session-1", "message-1", ALPHA, false, { input: 5 });
      await usage.flush();

      assert.equal(usage.profileNumbers([ALPHA]), undefined);
      assert.equal(positiveMode((await stat(directory)).mode), 0o755);
      await assert.rejects(stat(join(directory, "usage.json")), {
        code: "ENOENT",
      });
      await assert.rejects(stat(join(directory, "usage.html")), {
        code: "ENOENT",
      });
    });
  });
});