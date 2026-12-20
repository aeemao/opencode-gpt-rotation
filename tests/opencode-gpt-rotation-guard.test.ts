import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The guard owns one file in the platform data directory, so every test runs
 * against a temporary profile: no real profile location is ever read or
 * written, and every inherited `OPENAI_OAUTH_*` value is dropped before the
 * module graph is loaded. The run root is created under the OS temporary
 * directory (`os.tmpdir()` plus `mkdtemp`), never inside the repository working
 * tree, so no profile state can be left next to the sources. Private storage is
 * then enabled explicitly per test, which keeps the flag gate covered as well.
 */
const ROOT = mkdtempSync(join(tmpdir(), "opencode-gpt-rotation-guard-"));

const LOCAL = join(ROOT, "local");
const APPDATA = join(ROOT, "roaming");
const HOME = join(ROOT, "home");
const XDG_STATE = join(ROOT, "state");
const XDG_DATA = join(ROOT, "data");

for (const directory of [LOCAL, APPDATA, HOME, XDG_STATE, XDG_DATA]) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
}

for (const name of Object.keys(process.env)) {
  if (name.startsWith("OPENAI_OAUTH_")) delete process.env[name];
}

process.env.LOCALAPPDATA = LOCAL;
process.env.APPDATA = APPDATA;
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.XDG_STATE_HOME = XDG_STATE;
process.env.XDG_DATA_HOME = XDG_DATA;

after(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

const { blockAuthCredential, loadBlockedAuth, unblockAuthCredential } =
  await import("../plugins/opencode-gpt-rotation/guard.ts");
// Only the POSIX branches below inspect the resolver directly: they need to
// prove what "private storage supported" and "data directory available" mean on
// the host that is actually running, before any id is blocked.
const { dataDirectory, privateStorageSupported } =
  await import("../plugins/opencode-gpt-rotation/paths.ts");

const GUARD_MODULE_URL = pathToFileURL(
  resolve("plugins/opencode-gpt-rotation/guard.ts"),
).href;

/** Well above the 64 KB bound the guard accepts for `guard.json`. */
const OVERSIZED_BYTES = 256 * 1024;

type Profile = Readonly<{
  root: string;
  local: string;
  home: string;
  /** `XDG_STATE_HOME`, where POSIX keeps the data directory. */
  state: string;
  /** The platform data directory the guard is expected to write into. */
  directory: string;
  /** The state file inside that directory. */
  file: string;
}>;

const WINDOWS_ONLY =
  process.platform === "win32"
    ? false
    : "win32-only: OPENAI_OAUTH_WIN32_STORAGE gates the win32 branch only";
const POSIX_ONLY =
  process.platform === "win32"
    ? "posix-only: win32 private storage is flag-gated, POSIX is not"
    : false;

/**
 * Data directory `paths.ts` picks for one profile on this platform, spelled out
 * instead of imported so the test states the expected layout itself:
 * `LOCALAPPDATA/OpenCodeRotation` on win32, `~/Library/Logs` on darwin and
 * `$XDG_STATE_HOME/OpenCodeRotation` on the other POSIX systems.
 */
function stateDirectory(
  roots: Pick<Profile, "local" | "home" | "state">,
): string {
  if (process.platform === "win32") return join(roots.local, "OpenCodeRotation");
  if (process.platform === "darwin") {
    return join(roots.home, "Library", "Logs", "OpenCodeRotation");
  }
  return join(roots.state, "OpenCodeRotation");
}

/** Every `guard.json` below `directory`, so "nothing was written" is provable. */
async function stateFiles(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await stateFiles(path)));
    else if (entry.name === "guard.json") found.push(path);
  }
  return found.sort();
}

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

function profileEnv(root: string): Record<string, string> {
  return {
    LOCALAPPDATA: join(root, "local"),
    APPDATA: join(root, "roaming"),
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_DATA_HOME: join(root, "data"),
  };
}

/**
 * Run one test inside an isolated profile with private storage enabled, which
 * is the only way the guard touches the disk.
 */
async function withProfile<T>(
  run: (profile: Profile) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(join(ROOT, "profile-"));
  const local = join(root, "local");
  const home = join(root, "home");
  const state = join(root, "state");
  await mkdir(local, { recursive: true, mode: 0o700 });
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(state, { recursive: true, mode: 0o700 });
  const directory = stateDirectory({ local, home, state });
  try {
    return await withEnv(
      {
        ...profileEnv(root),
        OPENAI_OAUTH_PATCHES: "1",
        OPENAI_OAUTH_WIN32_STORAGE: "1",
      },
      () =>
        run({
          root,
          local,
          home,
          state,
          directory,
          file: join(directory, "guard.json"),
        }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Run one test with win32 private storage switched off explicitly. */
async function withDisabledProfile<T>(
  run: (profile: Profile) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(join(ROOT, "disabled-"));
  const local = join(root, "local");
  const home = join(root, "home");
  const state = join(root, "state");
  await mkdir(local, { recursive: true, mode: 0o700 });
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(state, { recursive: true, mode: 0o700 });
  const directory = stateDirectory({ local, home, state });
  try {
    return await withEnv(
      {
        ...profileEnv(root),
        // The master switch stays on: only the win32 storage flag is off, so
        // the win32 and POSIX branches of `privateStorageSupported()` diverge.
        OPENAI_OAUTH_PATCHES: "1",
        OPENAI_OAUTH_WIN32_STORAGE: "0",
      },
      () =>
        run({
          root,
          local,
          home,
          state,
          directory,
          file: join(directory, "guard.json"),
        }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function entries(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
}

async function tempEntries(directory: string): Promise<string[]> {
  return (await entries(directory)).filter((name) => name.endsWith(".tmp"));
}

const PROBE = join(ROOT, "probe.mjs");

/**
 * Load the guard in a fresh process, exactly like a plugin reload would, using
 * the same redirected profile and no inherited `OPENAI_OAUTH_*` value.
 * `overrides` win over the profile environment, so a test can reproduce a host
 * that keeps win32 storage off or has no usable data directory at all.
 */
async function reloadInChildProcess(
  profile: Profile,
  overrides: Readonly<Record<string, string | undefined>> = {},
): Promise<string[]> {
  await writeFile(
    PROBE,
    [
      "const module = await import(process.env.GUARD_MODULE_URL)",
      "const ids = [...(await module.loadBlockedAuth())].sort()",
      "process.stdout.write(JSON.stringify(ids))",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("OPENAI_OAUTH_")) delete env[name];
  }
  Object.assign(env, {
    ...profileEnv(profile.root),
    OPENAI_OAUTH_PATCHES: "1",
    OPENAI_OAUTH_WIN32_STORAGE: "1",
    GUARD_MODULE_URL,
  });
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  const stdout = await new Promise<string>((settle, fail) => {
    execFile(
      process.execPath,
      ["--experimental-strip-types", PROBE],
      { env, encoding: "utf8", timeout: 60_000, windowsHide: true },
      (error, output) => {
        if (error === null) settle(output);
        else fail(error);
      },
    );
  });
  const parsed: unknown = JSON.parse(stdout);
  assert.equal(Array.isArray(parsed), true);
  return parsed as string[];
}

/** Forget the given ids so no test leaks state into the next one. */
async function forget(ids: readonly string[]): Promise<void> {
  for (const id of ids) await unblockAuthCredential(id);
}

describe("guard state file", () => {
  test("persists revoked ids in an id-only file and restores them on reload", async () => {
    const alpha = "synthetic-guard-persist-alpha";
    const beta = "synthetic-guard-persist-beta";
    await withProfile(async (profile) => {
      try {
        await mkdir(profile.directory, { mode: 0o700, recursive: true });
        const foreignTemp = join(profile.directory, ".guard.json.999.foreign.tmp");
        const otherTemp = join(profile.directory, "unrelated.tmp");
        await writeFile(foreignTemp, "foreign-temp\n", { mode: 0o600 });
        await writeFile(otherTemp, "other-temp\n", { mode: 0o600 });

        await blockAuthCredential(alpha);
        await blockAuthCredential(beta);

        const ids = await loadBlockedAuth();
        assert.equal(ids.has(alpha), true);
        assert.equal(ids.has(beta), true);

        const text = await readFile(profile.file, "utf8");
        const state = JSON.parse(text) as {
          version: number;
          blocked: Record<string, { at: number; reason: string }>;
        };
        assert.deepEqual(Object.keys(state).sort(), ["blocked", "version"]);
        assert.equal(state.version, 1);
        assert.deepEqual(Object.keys(state.blocked).sort(), [alpha, beta]);
        for (const id of [alpha, beta]) {
          const entry = state.blocked[id];
          assert.deepEqual(Object.keys(entry).sort(), ["at", "reason"]);
          assert.equal(entry.reason, "auth-revoked");
          assert.equal(Number.isFinite(entry.at), true);
        }

        const reloaded = await reloadInChildProcess(profile);
        assert.equal(reloaded.includes(alpha), true);
        assert.equal(reloaded.includes(beta), true);

        // The guard only touches its own exclusive temporary file.
        assert.deepEqual(await tempEntries(profile.directory), [
          ".guard.json.999.foreign.tmp",
          "unrelated.tmp",
        ]);
        assert.equal(await readFile(foreignTemp, "utf8"), "foreign-temp\n");
        assert.equal(await readFile(otherTemp, "utf8"), "other-temp\n");
      } finally {
        await forget([alpha, beta]);
      }
    });
  });

  test(
    "keeps interleaved block and unblock calls consistent and survives a reload",
    { timeout: 60_000 },
    async () => {
      const flapping = "synthetic-guard-interleaved-flapping";
      const settled = "synthetic-guard-interleaved-settled";
      await withProfile(async (profile) => {
        try {
          for (let round = 0; round < 4; round += 1) {
            await blockAuthCredential(flapping);
            await unblockAuthCredential(flapping);
            await blockAuthCredential(settled);
          }
          // Concurrent calls are serialized in call order: the last one wins.
          await Promise.all([
            blockAuthCredential(flapping),
            unblockAuthCredential(flapping),
            blockAuthCredential(flapping),
            unblockAuthCredential(flapping),
          ]);
          await Promise.all([
            blockAuthCredential(settled),
            unblockAuthCredential(settled),
            blockAuthCredential(settled),
          ]);

          const ids = await loadBlockedAuth();
          assert.equal(ids.has(flapping), false);
          assert.equal(ids.has(settled), true);

          const state = JSON.parse(await readFile(profile.file, "utf8")) as {
            blocked: Record<string, unknown>;
          };
          assert.equal(
            Object.prototype.hasOwnProperty.call(state.blocked, flapping),
            false,
          );
          assert.equal(
            Object.prototype.hasOwnProperty.call(state.blocked, settled),
            true,
          );

          const reloaded = await reloadInChildProcess(profile);
          assert.equal(reloaded.includes(flapping), false);
          assert.equal(reloaded.includes(settled), true);
          assert.deepEqual(await tempEntries(profile.directory), []);
        } finally {
          await forget([flapping, settled]);
        }
      });
    },
  );

  test("ignores a corrupt state file and rewrites it on the next change", async () => {
    const kept = "synthetic-guard-corrupt-kept";
    const fresh = "synthetic-guard-corrupt-fresh";
    await withProfile(async (profile) => {
      try {
        await mkdir(profile.directory, { mode: 0o700, recursive: true });
        await blockAuthCredential(kept);

        await writeFile(profile.file, "not json {{{\n", { mode: 0o600 });
        const afterGarbage = await loadBlockedAuth();
        assert.equal(afterGarbage.has(kept), true);

        await writeFile(profile.file, '{"version":2,"blocked":{}}\n', {
          mode: 0o600,
        });
        assert.equal((await loadBlockedAuth()).has(kept), true);

        await writeFile(profile.file, '{"version":1,"blocked":[]}\n', {
          mode: 0o600,
        });
        assert.equal((await loadBlockedAuth()).has(kept), true);

        await blockAuthCredential(fresh);
        const state = JSON.parse(await readFile(profile.file, "utf8")) as {
          version: number;
          blocked: Record<string, { reason: string }>;
        };
        assert.equal(state.version, 1);
        assert.equal(state.blocked[fresh]?.reason, "auth-revoked");
        assert.equal(state.blocked[kept]?.reason, "auth-revoked");
        assert.deepEqual(await tempEntries(profile.directory), []);
      } finally {
        await forget([kept, fresh]);
      }
    });
  });

  test("refuses an oversized state file and leaves it untouched", async () => {
    const blockedId = "synthetic-guard-oversized-blocked";
    await withProfile(async (profile) => {
      try {
        await mkdir(profile.directory, { mode: 0o700, recursive: true });
        const junk = `{"version":1,"blocked":{"${"x".repeat(OVERSIZED_BYTES)}":1}}`;
        await writeFile(profile.file, junk, { mode: 0o600 });

        const ids = await loadBlockedAuth();
        assert.equal(ids.has(blockedId), false);

        await blockAuthCredential(blockedId);
        assert.equal((await loadBlockedAuth()).has(blockedId), true);
        assert.equal(await readFile(profile.file, "utf8"), junk);
        assert.equal((await stat(profile.file)).size, junk.length);
        assert.deepEqual(await tempEntries(profile.directory), []);
      } finally {
        await forget([blockedId]);
      }
    });
  });

  test(
    "settles every queued write after a failure and recovers once the path is usable",
    { timeout: 60_000 },
    async () => {
      const queued = [
        "synthetic-guard-writefail-a",
        "synthetic-guard-writefail-b",
        "synthetic-guard-writefail-c",
        "synthetic-guard-writefail-d",
        "synthetic-guard-writefail-e",
        "synthetic-guard-writefail-f",
      ];
      const later = "synthetic-guard-writefail-later";
      await withProfile(async (profile) => {
        try {
          // A directory where the state file belongs makes every write fail
          // after the in-memory update, without touching anything outside the
          // profile.
          await mkdir(profile.directory, { mode: 0o700, recursive: true });
          await mkdir(profile.file, { mode: 0o700 });

          await Promise.all(queued.map((id) => blockAuthCredential(id)));
          const ids = await loadBlockedAuth();
          for (const id of queued) assert.equal(ids.has(id), true);
          assert.deepEqual(await entries(profile.directory), ["guard.json"]);

          await rm(profile.file, { recursive: true, force: true });
          await blockAuthCredential(later);

          const state = JSON.parse(await readFile(profile.file, "utf8")) as {
            blocked: Record<string, unknown>;
          };
          assert.equal(
            Object.prototype.hasOwnProperty.call(state.blocked, later),
            true,
          );
          assert.equal(
            Object.prototype.hasOwnProperty.call(state.blocked, queued[0]),
            true,
          );
          assert.deepEqual(await tempEntries(profile.directory), []);
        } finally {
          await forget([...queued, later]);
        }
      });
    },
  );

  test("refuses a substituted data directory instead of writing through it", async (t) => {
    const linked = "synthetic-guard-linked-directory";
    const outside = join(ROOT, "outside-directory");
    await mkdir(outside, { recursive: true, mode: 0o700 });
    await withProfile(async (profile) => {
      try {
        try {
          await symlink(
            outside,
            profile.directory,
            process.platform === "win32" ? "junction" : "dir",
          );
        } catch (error) {
          t.skip(
            `directory links unavailable: ${(error as { code?: string }).code}`,
          );
          return;
        }

        await blockAuthCredential(linked);
        assert.equal((await loadBlockedAuth()).has(linked), true);
        assert.deepEqual(await entries(outside), []);
        assert.equal((await lstat(profile.directory)).isSymbolicLink(), true);
      } finally {
        await forget([linked]);
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  test("refuses a hard-linked state file and leaves the target intact", async () => {
    const linked = "synthetic-guard-linked-file";
    const target = join(ROOT, "hardlink-target.json");
    const original = '{"sentinel":"keep-me"}';
    await writeFile(target, original, { mode: 0o600 });
    const before = await stat(target);
    await withProfile(async (profile) => {
      try {
        await mkdir(profile.directory, { mode: 0o700, recursive: true });
        await link(target, profile.file);

        await blockAuthCredential(linked);
        assert.equal((await loadBlockedAuth()).has(linked), true);

        assert.equal(await readFile(target, "utf8"), original);
        const after = await stat(target);
        assert.equal(after.ino, before.ino);
        assert.equal(after.nlink, 2);
        assert.deepEqual(await entries(profile.directory), ["guard.json"]);
        assert.deepEqual(await tempEntries(profile.directory), []);
      } finally {
        await forget([linked]);
        await rm(target, { force: true });
      }
    });
  });

  test("refuses a symbolic link at the state file path", async (t) => {
    const linked = "synthetic-guard-symlink-file";
    const target = join(ROOT, "symlink-target.json");
    const original = '{"sentinel":"keep-me"}';
    await writeFile(target, original, { mode: 0o600 });
    await withProfile(async (profile) => {
      try {
        await mkdir(profile.directory, { mode: 0o700, recursive: true });
        try {
          await symlink(target, profile.file, "file");
        } catch (error) {
          t.skip(
            `file links unavailable: ${(error as { code?: string }).code}`,
          );
          return;
        }

        await blockAuthCredential(linked);
        assert.equal((await loadBlockedAuth()).has(linked), true);
        assert.equal(await readFile(target, "utf8"), original);
        assert.equal((await lstat(profile.file)).isSymbolicLink(), true);
        assert.deepEqual(await tempEntries(profile.directory), []);
      } finally {
        await forget([linked]);
        await rm(target, { force: true });
      }
    });
  });

  test(
    "keeps ids in memory only while the win32 storage flag is off",
    { skip: WINDOWS_ONLY },
    async () => {
      const offline = "synthetic-guard-disabled-storage";
      await withDisabledProfile(async (profile) => {
        try {
          await blockAuthCredential(offline);
          assert.equal((await loadBlockedAuth()).has(offline), true);
          // With `OPENAI_OAUTH_WIN32_STORAGE=0` win32 private storage stays off,
          // so neither the state file nor its directory may appear.
          await assert.rejects(stat(profile.file), { code: "ENOENT" });
          assert.deepEqual(await entries(profile.local), []);
          await unblockAuthCredential(offline);
          assert.equal((await loadBlockedAuth()).has(offline), false);
        } finally {
          await forget([offline]);
        }
      });
    },
  );

  test(
    "persists ids on POSIX although the win32 storage flag is off",
    { skip: POSIX_ONLY },
    async () => {
      const persisted = "synthetic-guard-posix-flag-off";
      await withDisabledProfile(async (profile) => {
        try {
          await blockAuthCredential(persisted);
          assert.equal((await loadBlockedAuth()).has(persisted), true);

          // `privateStorageSupported()` ignores the win32 flag off win32, so the
          // POSIX branch still writes its state file at the XDG location.
          assert.equal(privateStorageSupported(), true);
          const directory = stateDirectory(profile);
          assert.equal(dataDirectory(), directory);
          const file = join(directory, "guard.json");
          const state = JSON.parse(await readFile(file, "utf8")) as {
            version: number;
            blocked: Record<string, { reason: string }>;
          };
          assert.equal(state.version, 1);
          assert.deepEqual(Object.keys(state.blocked), [persisted]);
          assert.equal(state.blocked[persisted]?.reason, "auth-revoked");
          assert.deepEqual(await tempEntries(directory), []);

          // A fresh process with the same flag-off host still finds the id.
          const reloaded = await reloadInChildProcess(profile, {
            OPENAI_OAUTH_WIN32_STORAGE: "0",
          });
          assert.equal(reloaded.includes(persisted), true);
        } finally {
          await forget([persisted]);
        }
      });
    },
  );

  test(
    "keeps ids in memory only while no POSIX data directory is available",
    { skip: POSIX_ONLY },
    async () => {
      const offline = "synthetic-guard-no-data-directory";
      // `dataDirectory()` returns `''` only when the XDG state root and the home
      // directory are both unusable, and a relative value is rejected instead of
      // being resolved against cwd - so a relative home is the POSIX way to make
      // private storage unreachable without naming a real location.
      const relativeHome = "relative-guard-home";
      const relativeState = "relative-guard-state";
      const root = await mkdtemp(join(ROOT, "nodir-"));
      const roots = {
        local: join(root, "local"),
        home: join(root, "home"),
        state: join(root, "state"),
      };
      const directory = stateDirectory(roots);
      const profile: Profile = {
        root,
        ...roots,
        directory,
        file: join(directory, "guard.json"),
      };
      try {
        await withEnv(
          {
            ...profileEnv(root),
            HOME: relativeHome,
            USERPROFILE: relativeHome,
            XDG_STATE_HOME: relativeState,
            OPENAI_OAUTH_PATCHES: "1",
            OPENAI_OAUTH_WIN32_STORAGE: "0",
          },
          async () => {
            try {
              // The premise: storage is supported, only the location is
              // missing. Asserted before any id is blocked, so a host that
              // resolves `homedir()` to a real path fails here instead of
              // writing into the user profile.
              assert.equal(privateStorageSupported(), true);
              assert.equal(dataDirectory(), "");
              await blockAuthCredential(offline);
              assert.equal((await loadBlockedAuth()).has(offline), true);
              // Memory-only: nothing is written anywhere below the run root and
              // the relative roots are never resolved into the working tree.
              assert.deepEqual(await stateFiles(root), []);
              await assert.rejects(stat(join(process.cwd(), relativeHome)), {
                code: "ENOENT",
              });
              await assert.rejects(stat(join(process.cwd(), relativeState)), {
                code: "ENOENT",
              });
              const reloaded = await reloadInChildProcess(profile, {
                HOME: relativeHome,
                USERPROFILE: relativeHome,
                XDG_STATE_HOME: relativeState,
                OPENAI_OAUTH_WIN32_STORAGE: "0",
              });
              assert.equal(reloaded.includes(offline), false);

              await unblockAuthCredential(offline);
              assert.equal((await loadBlockedAuth()).has(offline), false);
            } finally {
              await forget([offline]);
            }
          },
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("writes owner-only state where the platform supports modes", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX permission modes do not exist on win32");
      return;
    }
    const ownerOnly = "synthetic-guard-owner-only";
    await withProfile(async (profile) => {
      try {
        await blockAuthCredential(ownerOnly);
        assert.equal((await stat(profile.directory)).mode & 0o777, 0o700);
        assert.equal((await stat(profile.file)).mode & 0o777, 0o600);
      } finally {
        await forget([ownerOnly]);
      }
    });
  });
});