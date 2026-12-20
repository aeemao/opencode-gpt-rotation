import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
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
const BETA = "cred-beta-storage-222";

/** The host this suite runs on; every storage branch below follows it. */
const HOST_WINDOWS = process.platform === "win32";

/**
 * Variable the real `os.homedir()` reads on this host: `USERPROFILE` on
 * Windows, `HOME` everywhere else. A Windows run therefore never "passes" by
 * writing `HOME`, which `os.homedir()` ignores there.
 */
const HOME_VARIABLE = HOST_WINDOWS ? "USERPROFILE" : "HOME";

/** Platform whose private-storage branch this host can really exercise. */
const STORAGE_PLATFORM = HOST_WINDOWS ? "win32" : "linux";

/**
 * win32 private persistence exists only behind the documented opt-in pair
 * (`OPENAI_OAUTH_PATCHES` plus `OPENAI_OAUTH_WIN32_STORAGE`); POSIX hosts need
 * no flag, so both stay unset while the write paths below run there.
 */
const STORAGE_ENV: Readonly<Record<string, string | undefined>> = HOST_WINDOWS
  ? { OPENAI_OAUTH_PATCHES: "1", OPENAI_OAUTH_WIN32_STORAGE: "1" }
  : { OPENAI_OAUTH_PATCHES: undefined, OPENAI_OAUTH_WIN32_STORAGE: undefined };

/** Windows with default settings: no opt-in at all. */
const WIN32_DEFAULT_SETTINGS: Readonly<Record<string, string | undefined>> = {
  OPENAI_OAUTH_PATCHES: undefined,
  OPENAI_OAUTH_WIN32_STORAGE: undefined,
};

/** Windows with the explicit opt-in pair. */
const WIN32_OPT_IN: Readonly<Record<string, string | undefined>> = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_WIN32_STORAGE: "1",
};

/**
 * Whether this host really provides the primitives `privateStorageSupported`
 * needs for a POSIX platform argument: an owner uid and the descriptor flags.
 * Windows provides neither, so a POSIX platform cannot be supported there.
 */
const HOST_POSIX_PRIMITIVES: boolean =
  (typeof process.geteuid === "function" ||
    typeof process.getuid === "function") &&
  typeof fsConstants.O_NOFOLLOW === "number" &&
  fsConstants.O_NOFOLLOW > 0 &&
  typeof fsConstants.O_NONBLOCK === "number" &&
  fsConstants.O_NONBLOCK > 0 &&
  typeof fsConstants.O_DIRECTORY === "number" &&
  fsConstants.O_DIRECTORY > 0;

/** `chmod` only toggles the read-only bit on Windows, so those tests are POSIX-only. */
const POSIX_MODES_ONLY: false | string = HOST_WINDOWS
  ? "chmod cannot set owner-only or group-readable modes on Windows"
  : false;

/** The win32 storage gate does not exist off Windows, where POSIX storage is used. */
const WIN32_GATE_ONLY: false | string = HOST_WINDOWS
  ? false
  : "the win32 storage gate only exists on a win32 process";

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

/** Env patch that sets the home where this host's `os.homedir()` reads it. */
function homeEnv(
  value: string | undefined,
): Record<string, string | undefined> {
  return { [HOME_VARIABLE]: value };
}

/**
 * POSIX-absolute path for `name`: a real temporary directory on POSIX hosts, a
 * placeholder on Windows, where a drive path is not POSIX-absolute and no
 * POSIX home can be created.
 */
async function posixPath(root: string, name: string): Promise<string> {
  if (HOST_WINDOWS) return `/virtual/opencode-gpt-rotation/${name}`;
  const path = join(root, name);
  await mkdir(path, { mode: 0o700 });
  return path;
}

/**
 * Keep the plugin's `rotation-flags.json` lookup inside the test: a developer's
 * real data directory must not set a flag behind the assertions below.
 */
function isolatedDataRoot(
  root: string,
): Readonly<Record<string, string | undefined>> {
  return {
    LOCALAPPDATA: join(root, "localappdata"),
    XDG_STATE_HOME: HOST_WINDOWS ? undefined : join(root, "xdg"),
    ...homeEnv(join(root, "home")),
  };
}

/**
 * Directory redirect used by the refusal tests: a symbolic link on POSIX, and
 * a directory junction on Windows, where an unprivileged process can always
 * create a junction but not necessarily a directory symlink.
 */
async function linkDirectory(target: string, path: string): Promise<void> {
  if (HOST_WINDOWS) await symlink(target, path, "junction");
  else await symlink(target, path);
}

function reportTo(directory: string, platform: string): Promise<void> {
  return createReporter({
    directory,
    platform,
    now: () => FIXED_AT,
    execute: async () => undefined,
  })({ reason: "unmatched" });
}

/** Report through the platform branch this host really exercises. */
function reportOnce(directory: string): Promise<void> {
  return reportTo(directory, STORAGE_PLATFORM);
}

async function driveUsage(
  directory: string,
  active: string = ALPHA,
): Promise<ReturnType<typeof createUsage>> {
  const usage = createUsage(directory, () => FIXED_AT);
  usage.inventory([ALPHA, BETA], active);
  usage.terminal("session-1", "message-1", active, false, { input: 5 });
  await usage.flush();
  return usage;
}

describe("dataDirectory", () => {
  test("uses the absolute macOS home under Library/Logs", async () => {
    await withTempDir(async (root) => {
      const home = await posixPath(root, "home");
      await withEnv(homeEnv(home), () => {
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
      const xdg = await posixPath(root, "xdg");
      const home = await posixPath(root, "home");
      await withEnv({ ...homeEnv(home), XDG_STATE_HOME: xdg }, () => {
        assert.equal(
          dataDirectory("linux"),
          posix.join(xdg, "OpenCodeRotation"),
        );
      });
    });
  });

  test("falls back to the absolute home when XDG is unset or empty", async () => {
    await withTempDir(async (root) => {
      const home = await posixPath(root, "home");
      const expected = posix.join(
        home,
        ".local",
        "state",
        "OpenCodeRotation",
      );
      await withEnv({ ...homeEnv(home), XDG_STATE_HOME: undefined }, () => {
        assert.equal(dataDirectory("linux"), expected);
      });
      await withEnv({ ...homeEnv(home), XDG_STATE_HOME: "" }, () => {
        assert.equal(dataDirectory("linux"), expected);
      });
    });
  });

  test("rejects a relative XDG value and never resolves it against cwd", async () => {
    await withTempDir(async (root) => {
      const home = await posixPath(root, "home");
      await withEnv(
        { ...homeEnv(home), XDG_STATE_HOME: "relative-state" },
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
    await withTempDir(async () => {
      await withEnv({ ...homeEnv("relative-home"), XDG_STATE_HOME: undefined }, () => {
        assert.equal(dataDirectory("linux"), "");
      });
    });
  });

  test("reads the home source the host really resolves", async () => {
    const real = "/virtual/opencode-gpt-rotation/real-home";
    const decoy = "relative-decoy";
    await withEnv({ HOME: decoy, USERPROFILE: decoy, ...homeEnv(real) }, () => {
      assert.equal(
        dataDirectory("darwin"),
        posix.join(real, "Library", "Logs", "OpenCodeRotation"),
      );
    });
  });

  test("accepts a drive-qualified Windows LOCALAPPDATA root", async () => {
    const local = "C:\\Users\\tester\\AppData\\Local";
    await withEnv({ LOCALAPPDATA: local, ...homeEnv(undefined) }, () => {
      const directory = dataDirectory("win32");
      assert.equal(directory, win32.join(local, "OpenCodeRotation"));
      assert.equal(win32.isAbsolute(directory), true);
    });
  });

  test("rejects drive-relative Windows roots and falls back to the home root", async () => {
    const home = "C:\\Users\\tester";
    await withEnv({ LOCALAPPDATA: "C:relative-state", ...homeEnv(home) }, () => {
      const directory = dataDirectory("win32");
      assert.equal(
        directory,
        win32.join(home, "AppData", "Local", "OpenCodeRotation"),
      );
      assert.equal(directory.includes("relative-state"), false);
    });
  });

  test("rejects a root-relative Windows value without a drive", async () => {
    const home = "C:\\Users\\tester";
    await withEnv({ LOCALAPPDATA: "\\root-only", ...homeEnv(home) }, () => {
      assert.equal(
        dataDirectory("win32"),
        win32.join(home, "AppData", "Local", "OpenCodeRotation"),
      );
    });
  });

  test("returns no directory when every Windows root is relative", async () => {
    await withEnv({ LOCALAPPDATA: "C:relative", ...homeEnv("relative") }, () => {
      assert.equal(dataDirectory("win32"), "");
    });
  });
});

describe("privateStorageSupported", () => {
  test("is false on Windows with the default settings", async () => {
    await withTempDir(async (root) => {
      await withEnv(
        { ...WIN32_DEFAULT_SETTINGS, ...isolatedDataRoot(root) },
        () => {
          assert.equal(privateStorageSupported("win32"), false);
        },
      );
      // The master switch or the storage flag alone is not enough.
      await withEnv(
        {
          OPENAI_OAUTH_PATCHES: undefined,
          OPENAI_OAUTH_WIN32_STORAGE: "1",
          ...isolatedDataRoot(root),
        },
        () => {
          assert.equal(privateStorageSupported("win32"), false);
        },
      );
      await withEnv(
        {
          OPENAI_OAUTH_PATCHES: "1",
          OPENAI_OAUTH_WIN32_STORAGE: undefined,
          ...isolatedDataRoot(root),
        },
        () => {
          assert.equal(privateStorageSupported("win32"), false);
        },
      );
    });
  });

  test("is true on Windows only with the explicit opt-in pair", async () => {
    await withTempDir(async (root) => {
      await withEnv({ ...WIN32_OPT_IN, ...isolatedDataRoot(root) }, () => {
        assert.equal(privateStorageSupported("win32"), true);
      });
    });
  });

  test("is false for an unknown platform", () => {
    assert.equal(privateStorageSupported("wasm32"), false);
    assert.equal(privateStorageSupported(""), false);
  });

  test("reports POSIX support only when the host provides uid and flags", async () => {
    await withTempDir(async (root) => {
      await withEnv(
        { ...WIN32_DEFAULT_SETTINGS, ...isolatedDataRoot(root) },
        () => {
          // True on Linux/macOS, false on a win32 host whose process has no
          // owner uid and no O_NOFOLLOW/O_NONBLOCK/O_DIRECTORY.
          assert.equal(privateStorageSupported("darwin"), HOST_POSIX_PRIMITIVES);
          assert.equal(privateStorageSupported("linux"), HOST_POSIX_PRIMITIVES);
        },
      );
    });
  });
});

describe("reporting private storage", () => {
  test("appends one allowlisted line inside the private directory", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await withEnv(STORAGE_ENV, async () => {
        await reportOnce(directory);
        assert.equal(
          await readFile(join(directory, "rotation.log"), "utf8"),
          `${new Date(FIXED_AT).toISOString()} quota suppressed reason=unmatched\n`,
        );
      });
    });
  });

  test("writes nothing while the win32 gate is closed", { skip: WIN32_GATE_ONLY }, async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await withEnv(
        { ...WIN32_DEFAULT_SETTINGS, ...isolatedDataRoot(root) },
        async () => {
          await reportTo(directory, "win32");
          await assert.rejects(stat(directory), { code: "ENOENT" });
        },
      );
    });
  });

  test("refuses a symlinked data directory and writes nothing through it", async () => {
    await withTempDir(async (root) => {
      const outside = join(root, "outside");
      await mkdir(outside, { mode: 0o700 });
      const directory = join(root, "state");
      await linkDirectory(outside, directory);

      await withEnv(STORAGE_ENV, async () => {
        await reportOnce(directory);
      });

      assert.equal((await lstat(directory)).isSymbolicLink(), true);
      await assert.rejects(stat(join(outside, "rotation.log")), {
        code: "ENOENT",
      });
      await assert.rejects(stat(join(outside, "rotation.log.1")), {
        code: "ENOENT",
      });
    });
  });

  test("refuses a hard-linked log file without appending through the link", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const target = join(root, "target.log");
      const original = "ORIGINAL\n";
      await writeFile(target, original, { mode: 0o600 });
      const before = await stat(target);
      await link(target, join(directory, "rotation.log"));

      await withEnv(STORAGE_ENV, async () => {
        await reportOnce(directory);
      });

      const after = await stat(target);
      assert.equal(await readFile(target, "utf8"), original);
      assert.equal(after.ino, before.ino);
      assert.equal(after.nlink, 2);
      if (!HOST_WINDOWS) {
        assert.equal(positiveMode(after.mode), 0o600);
      }
    });
  });

  test("refuses a data directory that is a regular file", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      const original = "sentinel";
      await writeFile(directory, original, { mode: 0o600 });

      await withEnv(STORAGE_ENV, async () => {
        await reportOnce(directory);
      });

      assert.equal(await readFile(directory, "utf8"), original);
    });
  });

  test("refuses a log path that is a directory", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const logPath = join(directory, "rotation.log");
      await mkdir(logPath, { mode: 0o700 });

      await withEnv(STORAGE_ENV, async () => {
        await reportOnce(directory);
      });

      assert.equal((await lstat(logPath)).isDirectory(), true);
      assert.deepEqual(await readdir(logPath), []);
      assert.deepEqual(await readdir(directory), ["rotation.log"]);
    });
  });

  test("refuses a directory with unsafe permissions and creates no log", { skip: POSIX_MODES_ONLY }, async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      await chmod(directory, 0o755);

      await withEnv(STORAGE_ENV, async () => {
        await reportOnce(directory);
      });

      assert.equal(positiveMode((await stat(directory)).mode), 0o755);
      await assert.rejects(stat(join(directory, "rotation.log")), {
        code: "ENOENT",
      });
    });
  });

  test("refuses an existing log with unsafe permissions without appending", { skip: POSIX_MODES_ONLY }, async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const logPath = join(directory, "rotation.log");
      await writeFile(logPath, "ORIGINAL\n", { mode: 0o600 });
      await chmod(logPath, 0o644);

      await withEnv(STORAGE_ENV, async () => {
        await reportOnce(directory);
      });

      assert.equal(await readFile(logPath, "utf8"), "ORIGINAL\n");
      assert.equal(positiveMode((await stat(logPath)).mode), 0o644);
    });
  });
});

describe("usage private storage", () => {
  test("writes numbered state and the report pages into the private directory", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await withEnv(STORAGE_ENV, async () => {
        const usage = await driveUsage(directory);
        assert.deepEqual(usage.profileNumbers([ALPHA, BETA]), [1, 2]);
        assert.equal((await stat(join(directory, "usage.json"))).isFile(), true);
        assert.equal((await stat(join(directory, "usage.html"))).isFile(), true);
      });
    });
  });

  test("writes nothing while the win32 gate is closed", { skip: WIN32_GATE_ONLY }, async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await withEnv(
        { ...WIN32_DEFAULT_SETTINGS, ...isolatedDataRoot(root) },
        async () => {
          const usage = await driveUsage(directory);
          assert.equal(usage.profileNumbers([ALPHA]), undefined);
          await assert.rejects(stat(directory), { code: "ENOENT" });
        },
      );
    });
  });

  test("refuses a symlinked data directory and writes no state through it", async () => {
    await withTempDir(async (root) => {
      const outside = join(root, "outside");
      await mkdir(outside, { mode: 0o700 });
      const directory = join(root, "state");
      await linkDirectory(outside, directory);

      await withEnv(STORAGE_ENV, async () => {
        const usage = await driveUsage(directory);
        assert.equal(usage.profileNumbers([ALPHA]), undefined);
      });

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
      // A valid state file, so only the extra link can cause the refusal.
      const seedDirectory = join(root, "seed");
      await withEnv(STORAGE_ENV, async () => {
        await driveUsage(seedDirectory);
      });
      const original = await readFile(join(seedDirectory, "usage.json"), "utf8");

      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const target = join(root, "target.json");
      await writeFile(target, original, { mode: 0o600 });
      const targetBefore = await stat(target);
      await link(target, join(directory, "usage.json"));

      await withEnv(STORAGE_ENV, async () => {
        const usage = await driveUsage(directory, BETA);
        assert.equal(usage.profileNumbers([ALPHA, BETA]), undefined);
      });

      assert.equal(await readFile(target, "utf8"), original);
      const targetAfter = await stat(target);
      assert.equal(targetAfter.ino, targetBefore.ino);
      assert.equal(targetAfter.nlink, 2);
      assert.equal(await readFile(join(directory, "usage.json"), "utf8"), original);
      if (!HOST_WINDOWS) {
        assert.equal(positiveMode(targetAfter.mode), 0o600);
      }
    });
  });

  test("refuses an existing state file with unsafe permissions unchanged", { skip: POSIX_MODES_ONLY }, async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const statePath = join(directory, "usage.json");
      const original = '{"sentinel":"keep-me"}';
      await writeFile(statePath, original, { mode: 0o600 });
      await chmod(statePath, 0o644);

      await withEnv(STORAGE_ENV, async () => {
        await driveUsage(directory);
      });

      assert.equal(await readFile(statePath, "utf8"), original);
      assert.equal(positiveMode((await stat(statePath)).mode), 0o644);
    });
  });

  test("refuses a state path that is a directory", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const statePath = join(directory, "usage.json");
      await mkdir(statePath, { mode: 0o700 });

      await withEnv(STORAGE_ENV, async () => {
        const usage = await driveUsage(directory);
        assert.equal(usage.profileNumbers([ALPHA]), undefined);
      });

      assert.equal((await lstat(statePath)).isDirectory(), true);
      assert.deepEqual(await readdir(directory), ["usage.json"]);
    });
  });

  test("refuses a data directory that is a regular file", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      const original = "sentinel";
      await writeFile(directory, original, { mode: 0o600 });

      await withEnv(STORAGE_ENV, async () => {
        const usage = await driveUsage(directory);
        assert.equal(usage.profileNumbers([ALPHA]), undefined);
      });

      assert.equal(await readFile(directory, "utf8"), original);
    });
  });

  test("refuses a directory with unsafe permissions and creates no state", { skip: POSIX_MODES_ONLY }, async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      await chmod(directory, 0o755);

      await withEnv(STORAGE_ENV, async () => {
        const usage = await driveUsage(directory);
        assert.equal(usage.profileNumbers([ALPHA]), undefined);
      });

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