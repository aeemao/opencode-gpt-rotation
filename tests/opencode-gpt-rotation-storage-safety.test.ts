/**
 * Win32 storage-safety regression for the private rotation directory.
 *
 * The scenarios are the ones exercised manually against a temporary profile:
 * a plain local write, a junction in place of the data directory, a second hard
 * link on a log or state file, the descriptor identity check, the `ENOENT`
 * contract of the shared guard and the flag-off silence. Everything runs in a
 * fresh directory under `os.tmpdir()`; the environment is restored afterwards
 * and no ambient profile state is read or written.
 *
 * The junction, reparse-point and hard-link expectations are claimed for win32
 * only. On POSIX the same end-to-end refusal is asserted through the descriptor
 * checks that platform really uses (`O_NOFOLLOW`, owner uid, `nlink !== 1`),
 * and the win32 guard itself is asserted to be a no-op there instead of
 * pretending it protects anything.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { constants as fsConstants, type Stats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { privateStorageSupported } from "../plugins/opencode-gpt-rotation/paths.ts";
import { createReporter } from "../plugins/opencode-gpt-rotation/reporting.ts";
import { assertWindowsPath } from "../plugins/opencode-gpt-rotation/storage-safety.ts";
import { createUsage } from "../plugins/opencode-gpt-rotation/usage.ts";

const FIXED_AT = 1_700_000_000_000;
const ALPHA = "cred-alpha-storage-safety-111";
const BETA = "cred-beta-storage-safety-222";
const LOCAL_PLATFORM = process.platform === "win32" ? "win32" : "linux";
const STORAGE_ON = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_WIN32_STORAGE: "1",
} as const;
const STORAGE_OFF = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_WIN32_STORAGE: undefined,
} as const;
const WINDOWS_ONLY =
  process.platform === "win32"
    ? false
    : "win32-only: junctions, reparse points and the identity check";
const POSIX_ONLY =
  process.platform === "win32"
    ? "posix-only: the win32 guard is a documented no-op off win32"
    : false;
const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

async function withTempDir<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "opencode-gpt-rotation-safety-"));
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

/** Descriptor view of a path, used as the `opened` argument of the guard. */
async function openedStats(path: string): Promise<Stats> {
  const handle = await open(path, fsConstants.O_RDONLY);
  try {
    return await handle.stat();
  } finally {
    await handle.close();
  }
}

function reporterFor(directory: string) {
  return createReporter({
    directory,
    platform: LOCAL_PLATFORM,
    now: () => FIXED_AT,
    execute: async () => undefined,
  });
}

describe("private storage writes", () => {
  test("writes rotation.log and usage.json into a fresh local directory", async () => {
    await withTempDir(async (root) =>
      withEnv(STORAGE_ON, async () => {
        const directory = join(root, "state");
        await mkdir(directory, { mode: 0o700 });

        await reporterFor(directory)({
          reason: "quota",
          result: { outcome: "ignored" },
        });
        const log = await readFile(join(directory, "rotation.log"), "utf8");
        assert.match(log, /quota suppressed reason=ignored/);

        const usage = createUsage(directory, () => FIXED_AT);
        usage.inventory([ALPHA], ALPHA);
        await usage.flush();
        const state = await readFile(join(directory, "usage.json"), "utf8");
        assert.match(state, /"version":1/);
        assert.equal(state.includes(ALPHA), false);
      }),
    );
  });

  test("writes nothing when the win32 storage flag is off", async () => {
    await withTempDir(async (root) =>
      withEnv(STORAGE_OFF, async () => {
        const directory = join(root, "state");
        await mkdir(directory, { mode: 0o700 });
        assert.equal(privateStorageSupported("win32"), false);

        const reporter = createReporter({
          directory,
          platform: "win32",
          now: () => FIXED_AT,
          execute: async () => undefined,
        });
        await reporter({ reason: "quota", result: { outcome: "ignored" } });

        // The observer gates on the host platform; simulate win32 so this
        // assertion exercises the flag-off branch on every host.
        const platformDescriptor = Object.getOwnPropertyDescriptor(
          process,
          "platform",
        );
        let usage;
        try {
          Object.defineProperty(process, "platform", {
            value: "win32",
            configurable: true,
          });
          usage = createUsage(directory, () => FIXED_AT);
        } finally {
          if (platformDescriptor !== undefined) {
            Object.defineProperty(process, "platform", platformDescriptor);
          }
        }
        usage.inventory([ALPHA], ALPHA);
        await usage.flush();

        await assert.rejects(stat(join(directory, "rotation.log")), {
          code: "ENOENT",
        });
        await assert.rejects(stat(join(directory, "usage.json")), {
          code: "ENOENT",
        });
      }),
    );
  });
});

describe("link substitution of the data directory", () => {
  test("refuses a junction or symlink and writes nothing through it", async () => {
    await withTempDir(async (root) =>
      withEnv(STORAGE_ON, async () => {
        const outside = join(root, "outside");
        await mkdir(outside, { mode: 0o700 });
        const directory = join(root, "state");
        await symlink(outside, directory, LINK_TYPE);

        await reporterFor(directory)({ reason: "unmatched" });
        const usage = createUsage(directory, () => FIXED_AT);
        usage.inventory([ALPHA], ALPHA);
        await usage.flush();

        assert.equal((await lstat(directory)).isSymbolicLink(), true);
        for (const name of ["rotation.log", "usage.json", "usage.html"]) {
          await assert.rejects(stat(join(outside, name)), { code: "ENOENT" });
        }
      }),
    );
  });

  test("refuses a log file with a second hard link and keeps it unchanged", async () => {
    await withTempDir(async (root) =>
      withEnv(STORAGE_ON, async () => {
        const directory = join(root, "state");
        await mkdir(directory, { mode: 0o700 });
        const logPath = join(directory, "rotation.log");
        await writeFile(logPath, "SEED\n", { mode: 0o600 });
        const keeper = join(root, "keeper.log");
        await link(logPath, keeper);

        await reporterFor(directory)({
          reason: "quota",
          result: { outcome: "ignored" },
        });

        assert.equal(await readFile(logPath, "utf8"), "SEED\n");
        assert.equal((await stat(keeper)).nlink, 2);
      }),
    );
  });

  test("refuses a state file with a second hard link and keeps it unchanged", async () => {
    await withTempDir(async (root) =>
      withEnv(STORAGE_ON, async () => {
        const directory = join(root, "state");
        await mkdir(directory, { mode: 0o700 });
        const first = createUsage(directory, () => FIXED_AT);
        first.inventory([ALPHA], ALPHA);
        await first.flush();

        const statePath = join(directory, "usage.json");
        const before = await readFile(statePath, "utf8");
        const keeper = join(root, "keeper.json");
        await link(statePath, keeper);

        const second = createUsage(directory, () => FIXED_AT);
        second.inventory([BETA], BETA);
        await second.flush();

        assert.equal(await readFile(statePath, "utf8"), before);
        assert.equal((await stat(keeper)).nlink, 2);
        assert.equal(second.profileNumbers?.([BETA]), undefined);
      }),
    );
  });
});

describe("assertWindowsPath off win32", () => {
  test("is a no-op and never inspects the path", { skip: POSIX_ONLY }, async () => {
    await withTempDir(async (root) => {
      // A missing path would raise `ENOENT` if the guard stat'ed anything.
      await assertWindowsPath(join(root, "absent"), "file");
      await assertWindowsPath(join(root, "absent"), "directory");

      const target = join(root, "target.log");
      await writeFile(target, "TARGET\n", { mode: 0o600 });
      const linkPath = join(root, "link.log");
      await symlink(target, linkPath);
      // No win32 promise is made here: the POSIX descriptor checks do the work.
      await assertWindowsPath(linkPath, "file");
      assert.equal(await readFile(target, "utf8"), "TARGET\n");
    });
  });
});

describe("assertWindowsPath on win32", () => {
  test(
    "accepts a plain directory and file and rejects an identity mismatch",
    { skip: WINDOWS_ONLY },
    async () => {
      await withTempDir(async (root) => {
        const directory = join(root, "real");
        await mkdir(directory, { mode: 0o700 });
        const file = join(directory, "rotation.log");
        await writeFile(file, "x\n", { mode: 0o600 });

        await assertWindowsPath(directory, "directory", await openedStats(directory));
        await assertWindowsPath(file, "file", await openedStats(file));

        const other = join(root, "other.log");
        await writeFile(other, "y\n", { mode: 0o600 });
        await assert.rejects(
          assertWindowsPath(file, "file", await openedStats(other)),
          /Unsafe storage path identity/,
        );
      });
    },
  );

  test(
    "rejects a directory junction and a descriptor obtained through it",
    { skip: WINDOWS_ONLY },
    async () => {
      await withTempDir(async (root) => {
        const outside = join(root, "outside");
        await mkdir(outside, { mode: 0o700 });
        const junction = join(root, "junction");
        await symlink(outside, junction, "junction");

        await assert.rejects(
          assertWindowsPath(junction, "directory"),
          /Unsafe storage directory/,
        );
        await assert.rejects(
          assertWindowsPath(junction, "directory", await openedStats(junction)),
          /Unsafe storage directory/,
        );
      });
    },
  );

  test(
    "rejects a file with a second hard link",
    { skip: WINDOWS_ONLY },
    async () => {
      await withTempDir(async (root) => {
        const file = join(root, "rotation.log");
        await writeFile(file, "x\n", { mode: 0o600 });
        await link(file, join(root, "keeper.log"));
        await assert.rejects(
          assertWindowsPath(file, "file"),
          /Unsafe storage file/,
        );
      });
    },
  );

  test(
    "keeps ENOENT for an absent path",
    { skip: WINDOWS_ONLY },
    async () => {
      await withTempDir(async (root) => {
        await assert.rejects(assertWindowsPath(join(root, "absent"), "file"), {
          code: "ENOENT",
        });
        await assert.rejects(
          assertWindowsPath(join(root, "absent"), "directory"),
          { code: "ENOENT" },
        );
      });
    },
  );
});