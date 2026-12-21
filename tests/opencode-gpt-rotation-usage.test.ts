import test from "node:test";
import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createUsage,
  localUsage,
} from "../plugins/opencode-gpt-rotation/usage.ts";
import { dataDirectory } from "../plugins/opencode-gpt-rotation/paths.ts";

const ALPHA = "cred-alpha-111";
const BRAVO = "cred-bravo-222";
const CHARLIE = "cred-charlie-333";
const DELTA = "cred-delta-444";

const ZERO_TOKENS = {
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

/** Win32 keeps private storage strictly opt-in; POSIX needs no flag at all. */
const STORAGE_FLAGS = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_WIN32_STORAGE: "1",
} as const;

/**
 * Enable the opt-in private storage for a test that performs real writes and
 * restore the previous environment in `finally`. A no-op on POSIX, where the
 * observer persists without any flag.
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

/**
 * Assert the portable storage invariant of a published file: owner-only on
 * POSIX, and on win32 — where modes are not a POSIX concept — a regular,
 * single-link file that is not a link.
 */
async function assertPrivateFile(file: string, label: string): Promise<void> {
  const info = await lstat(file);
  if (process.platform === "win32") {
    assert.equal(info.isFile(), true, `${label} must be a regular file`);
    assert.equal(info.isSymbolicLink(), false, `${label} must not be a link`);
    assert.equal(info.nlink, 1, `${label} must have a single link`);
    return;
  }
  assert.equal(info.mode & 0o777, 0o600, `${label} must be owner-only`);
}

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-gpt-rotation-usage-"));
  try {
    return await withStorageFlags(() => fn(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readState(dir: string) {
  return JSON.parse(await readFile(join(dir, "usage.json"), "utf8"));
}

type ProfileNumbersFn = (
  ids: readonly string[],
) => readonly (number | undefined)[] | undefined;

function requireProfileNumbers(usage: object): ProfileNumbersFn {
  const fn = (usage as { profileNumbers?: unknown }).profileNumbers;
  assert.equal(
    typeof fn,
    "function",
    "UsageObserver.profileNumbers must be implemented",
  );
  return fn as ProfileNumbersFn;
}

function identityCount(identities: unknown): number {
  if (Array.isArray(identities)) return identities.length;
  if (identities !== null && typeof identities === "object") {
    return Object.keys(identities).length;
  }
  return -1;
}

test("writes versioned state with salted identities and stable numbers across reorder, restart and new credentials", async () => {
  await withDir(async (dir) => {
    let now = 1_700_000_000_000;
    const usage = createUsage(dir, () => now);
    usage.inventory([ALPHA, BRAVO, CHARLIE], ALPHA);
    await usage.flush();
    let state = await readState(dir);
    assert.equal(state.version, 1);
    assert.equal(state.startedAt, 1_700_000_000_000);
    assert.equal(state.updatedAt, 1_700_000_000_000);
    assert.equal(state.active, 1);
    assert.deepEqual(
      state.profiles.map((p: { number: number }) => p.number),
      [1, 2, 3],
    );
    assert.equal(state.nextNumber, 4);
    assert.equal(typeof state.salt, "string");
    assert.ok(state.salt.length >= 16);
    assert.equal(identityCount(state.identities), 3);
    assert.ok(!JSON.stringify(state.identities).includes("cred-"));

    now += 1000;
    usage.inventory([CHARLIE, ALPHA, DELTA, BRAVO], BRAVO);
    await usage.flush();
    state = await readState(dir);
    assert.equal(state.active, 2);
    assert.deepEqual(
      state.profiles.map((p: { number: number }) => p.number),
      [1, 2, 3, 4],
    );
    assert.equal(state.nextNumber, 5);

    now += 1000;
    const restarted = createUsage(dir, () => now);
    restarted.inventory([DELTA, CHARLIE, BRAVO], CHARLIE);
    await restarted.flush();
    state = await readState(dir);
    assert.equal(state.active, 3);
    restarted.inventory([DELTA, CHARLIE, BRAVO], DELTA);
    await restarted.flush();
    state = await readState(dir);
    assert.equal(state.active, 4);
    assert.equal(state.nextNumber, 5);
    assert.equal(state.startedAt, 1_700_000_000_000);
    assert.equal(state.updatedAt, now);
  });
});

test("preserves an observed credential when an earlier automatic attempt verifies late", async () => {
  await withDir(async (dir) => {
    let now = 1000;
    const usage = createUsage(dir, () => now);
    usage.inventory([ALPHA], ALPHA);
    const attempt = usage.beginAuto(ALPHA, BRAVO);
    now = 2000;
    usage.inventory([CHARLIE], CHARLIE);
    await usage.flush();
    let state = await readState(dir);
    assert.equal(state.active, 3);

    now = 3000;
    usage.finishAuto(attempt, true);
    await usage.flush();
    state = await readState(dir);
    assert.equal(state.active, 3);
    assert.ok(
      !state.switches.some(
        (entry: { kind: string; to: number | null }) =>
          entry.kind === "auto" && entry.to === 2,
      ),
    );
  });
});

test("does not create a spurious null when an unknown credential exceeds the 512 identity cap", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    const ids = Array.from({ length: 512 }, (_, i) => `cred-cap-${i}`);
    usage.inventory(ids, ids[0]);
    await usage.flush();
    let state = await readState(dir);
    assert.equal(state.profiles.length, 512);
    assert.equal(state.active, 1);

    usage.inventory([...ids, "cred-cap-over-512"], "cred-cap-over-512");
    await usage.flush();
    state = await readState(dir);
    assert.equal(state.profiles.length, 512);
    assert.equal(state.nextNumber, 513);
    assert.equal(state.active, 1);
    assert.deepEqual(state.switches, []);
  });
});

test("dedups terminal reports by session and assistant message", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 10_000);
    usage.inventory([ALPHA, BRAVO], ALPHA);
    usage.terminal("sess-1", "msg-1", ALPHA, false, { input: 10, output: 4 });
    usage.terminal("sess-1", "msg-1", ALPHA, false, { input: 10, output: 4 });
    usage.terminal("sess-1", "msg-2", ALPHA, false, { input: 1, output: 2 });
    usage.terminal("sess-2", "msg-1", ALPHA, false, undefined);
    await usage.flush();
    const state = await readState(dir);
    assert.equal(state.profiles[0].requests, 3);
    assert.equal(state.profiles[0].tokens.input, 11);
    assert.equal(state.profiles[0].tokens.output, 6);
    assert.equal(state.profiles[1].requests, 0);
  });
});

test("accumulates input, output, reasoning and cache read/write independently", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA], ALPHA);
    usage.terminal("s", "m1", ALPHA, false, { input: 1 });
    usage.terminal("s", "m2", ALPHA, false, { output: 2 });
    usage.terminal("s", "m3", ALPHA, false, { reasoning: 3 });
    usage.terminal("s", "m4", ALPHA, false, { cache: { read: 4 } });
    usage.terminal("s", "m5", ALPHA, false, { cache: { write: 5 } });
    await usage.flush();
    const profile = (await readState(dir)).profiles[0];
    assert.deepEqual(profile.tokens, {
      input: 1,
      output: 2,
      reasoning: 3,
      cacheRead: 4,
      cacheWrite: 5,
    });
    assert.equal(profile.withTokens, 5);
  });
});

test("ignores invalid or missing token fields without discarding valid ones", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA], ALPHA);
    usage.terminal("s", "m1", ALPHA, false, { input: 6, output: 7 });
    usage.terminal("s", "m2", ALPHA, false, {
      input: -1,
      output: "9",
      reasoning: Number.NaN,
      cache: { read: null, write: {} },
    });
    usage.terminal("s", "m3", ALPHA, false, {
      input: Number.POSITIVE_INFINITY,
      output: 8,
      cache: null,
    });
    usage.terminal("s", "m4", ALPHA, false, undefined);
    usage.terminal("s", "m5", ALPHA, false, null);
    usage.terminal("s", "m6", ALPHA, false, "junk");
    usage.terminal("s", "m7", ALPHA, false, { cache: {} });
    await usage.flush();
    const state = await readState(dir);
    assert.deepEqual(state.profiles[0].tokens, {
      input: 6,
      output: 15,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    assert.equal(state.profiles[0].requests, 7);
  });
});

test("counts no token-bearing requests when tokens are missing or not an object", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA], ALPHA);
    usage.terminal("s", "m1", ALPHA, false, undefined);
    usage.terminal("s", "m2", ALPHA, false, null);
    usage.terminal("s", "m3", ALPHA, false, "junk");
    await usage.flush();
    const profile = (await readState(dir)).profiles[0];
    assert.equal(profile.withTokens, 0);
    assert.deepEqual(profile.tokens, ZERO_TOKENS);
  });
});

test("attributes ended and failed terminals, counts unattributed ones and tracks lastUsedAt", async () => {
  await withDir(async (dir) => {
    let now = 5000;
    const usage = createUsage(dir, () => now);
    usage.inventory([ALPHA, BRAVO], ALPHA);
    now = 6000;
    usage.terminal("s", "m1", ALPHA, false, undefined);
    now = 7000;
    usage.terminal("s", "m2", ALPHA, true, undefined);
    now = 8000;
    usage.terminal("s", "m3", BRAVO, false, { input: 3 });
    now = 9000;
    usage.terminal("s", "m4", undefined, false, undefined);
    await usage.flush();
    const state = await readState(dir);
    assert.equal(state.updatedAt, 9000);
    assert.equal(state.active, 1);
    assert.equal(state.profiles.length, 2);
    assert.equal(state.profiles[0].requests, 2);
    assert.equal(state.profiles[0].errors, 1);
    assert.equal(state.profiles[0].lastUsedAt, 7000);
    assert.equal(state.profiles[1].requests, 1);
    assert.equal(state.profiles[1].errors, 0);
    assert.equal(state.profiles[1].tokens.input, 3);
    assert.equal(state.profiles[1].lastUsedAt, 8000);
    assert.equal(state.unattributed, 1);
  });
});

test("records manual switches, ignores duplicates and tracks null switches", async () => {
  await withDir(async (dir) => {
    let now = 1000;
    const usage = createUsage(dir, () => now);
    usage.inventory([ALPHA, BRAVO, CHARLIE], ALPHA);
    usage.switched(BRAVO);
    usage.switched(BRAVO);
    now = 2000;
    usage.switched(null);
    await usage.flush();
    let state = await readState(dir);
    assert.deepEqual(state.switches, [
      { at: 1000, from: 1, to: 2, kind: "manual" },
      { at: 2000, from: 2, to: null, kind: "manual" },
    ]);
    assert.equal(state.active, null);

    usage.inventory([ALPHA, BRAVO, CHARLIE], null);
    await usage.flush();
    state = await readState(dir);
    assert.equal(state.active, null);
    assert.equal(state.switches.length, 2);
  });
});

test("keeps only the most recent 100 switches", async () => {
  await withDir(async (dir) => {
    let now = 1000;
    const usage = createUsage(dir, () => now);
    usage.inventory([ALPHA, BRAVO, CHARLIE], ALPHA);
    for (let i = 0; i < 120; i += 1) {
      now = 1000 + i;
      usage.switched(i % 2 === 0 ? BRAVO : CHARLIE);
    }
    await usage.flush();
    const state = await readState(dir);
    assert.equal(state.switches.length, 100);
    assert.equal(state.switches[0].to, 2);
    assert.equal(state.switches[99].to, 3);
    assert.equal(state.switches[99].at, 1119);
    assert.ok(
      state.switches.every((entry: { kind: string }) => entry.kind === "manual"),
    );
  });
});

test("records one verified automatic switch by stable credential number, not inventory ordinal", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA, BRAVO, CHARLIE], ALPHA);
    // Reordered inventory: CHARLIE is ordinal 1, BRAVO is ordinal 3.
    usage.inventory([CHARLIE, ALPHA, BRAVO], ALPHA);
    const attempt = usage.beginAuto(BRAVO, CHARLIE);
    assert.equal(typeof attempt, "number");
    await usage.flush();
    let state = await readState(dir);
    assert.equal(state.switches.length, 0);

    usage.finishAuto(attempt, true);
    await usage.flush();
    state = await readState(dir);
    assert.deepEqual(state.switches, [
      { at: 1000, from: 2, to: 3, kind: "auto" },
    ]);
    assert.equal(state.active, 3);

    usage.finishAuto(attempt, true);
    await usage.flush();
    state = await readState(dir);
    assert.equal(state.switches.length, 1);
  });
});

test("records an automatic switch once when the switch event arrives before verification", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA, BRAVO], ALPHA);
    const attempt = usage.beginAuto(ALPHA, BRAVO);
    usage.switched(BRAVO);
    usage.finishAuto(attempt, true);
    usage.switched(BRAVO);
    await usage.flush();
    const state = await readState(dir);
    assert.deepEqual(state.switches, [
      { at: 1000, from: 1, to: 2, kind: "auto" },
    ]);
    assert.equal(state.active, 2);
  });
});

test("records an automatic switch once when the switch event arrives after verification", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA, BRAVO], ALPHA);
    const attempt = usage.beginAuto(ALPHA, BRAVO);
    usage.finishAuto(attempt, true);
    usage.switched(BRAVO);
    await usage.flush();
    const state = await readState(dir);
    assert.deepEqual(state.switches, [
      { at: 1000, from: 1, to: 2, kind: "auto" },
    ]);
    assert.equal(state.active, 2);
  });
});

test("never records an automatic switch for a failed verification or unknown attempt", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA, BRAVO], ALPHA);
    const attempt = usage.beginAuto(ALPHA, BRAVO);
    usage.finishAuto(attempt, false);
    usage.finishAuto(9999, true);
    await usage.flush();
    const state = await readState(dir);
    assert.equal(state.switches.length, 0);
    assert.equal(state.active, 1);
  });
});

test("ignores a late automatic verification after a manual switch", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA, BRAVO, CHARLIE], ALPHA);
    const attempt = usage.beginAuto(ALPHA, BRAVO);
    usage.switched(CHARLIE);
    usage.finishAuto(attempt, true);
    await usage.flush();
    const state = await readState(dir);
    assert.deepEqual(state.switches, [
      { at: 1000, from: 1, to: 3, kind: "manual" },
    ]);
    assert.equal(state.active, 3);
  });
});

test("handles concurrent flushes without losing or corrupting state", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA], ALPHA);
    for (let i = 0; i < 10; i += 1) {
      usage.terminal("s", `m${i}`, ALPHA, false, { input: 1 });
    }
    const first = usage.flush();
    for (let i = 10; i < 20; i += 1) {
      usage.terminal("s", `m${i}`, ALPHA, false, { input: 1 });
    }
    await Promise.all([first, usage.flush(), usage.flush(), usage.flush()]);
    await usage.flush();
    const state = await readState(dir);
    assert.equal(state.profiles[0].requests, 20);
    assert.equal(state.profiles[0].tokens.input, 20);
  });
});

test("never writes raw identifiers and regenerates English and Russian offline dashboards", async () => {
  await withDir(async (dir) => {
    let now = 1000;
    const rawA = "cred-RAW-7f3a9c";
    const rawB = "cred-RAW-2b8d4e";
    const rawSession = "sess-RAW-9b2c1d";
    const rawMessage = "msg-RAW-4d1e6f";
    const usage = createUsage(dir, () => now);
    usage.inventory([rawA, rawB], rawA);
    usage.terminal(rawSession, rawMessage, rawA, false, {
      input: 5,
      output: 7,
      reasoning: 1,
      cache: { read: 2, write: 3 },
    });
    now = 2000;
    usage.switched(rawB);
    await usage.flush();

    const json = await readFile(join(dir, "usage.json"), "utf8");
    const htmlEn = await readFile(join(dir, "usage.html"), "utf8");
    const htmlRu = await readFile(join(dir, "usage.ru.html"), "utf8");
    for (const raw of [rawA, rawB, rawSession, rawMessage]) {
      assert.ok(!json.includes(raw), `usage.json leaked ${raw}`);
      assert.ok(!htmlEn.includes(raw), `usage.html leaked ${raw}`);
      assert.ok(!htmlRu.includes(raw), `usage.ru.html leaked ${raw}`);
    }
    assert.match(htmlEn, /<html[^>]*\blang="en"/i);
    assert.match(htmlRu, /<html[^>]*\blang="ru"/i);
    assert.match(htmlEn, /Profile #1/);
    assert.match(htmlRu, /Профиль #1/);
    assert.match(htmlRu, /[А-Яа-яЁё]/);
    for (const html of [htmlEn, htmlRu]) {
      assert.ok(!/<script\b[^>]*\bsrc\s*=/i.test(html));
      assert.ok(!/<link\b[^>]*\bhref\s*=\s*["']https?:/i.test(html));
      assert.ok(!/<img\b[^>]*\bsrc\s*=\s*["']https?:/i.test(html));
      assert.ok(!/\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b/.test(html));
    }

    now = 3000;
    usage.terminal(rawSession, `${rawMessage}-2`, rawB, true, { input: 9 });
    await usage.flush();
    const htmlEn2 = await readFile(join(dir, "usage.html"), "utf8");
    const htmlRu2 = await readFile(join(dir, "usage.ru.html"), "utf8");
    assert.notEqual(htmlEn2, htmlEn);
    assert.notEqual(htmlRu2, htmlRu);
    assert.ok(!htmlEn2.includes(rawB));
    assert.ok(!htmlRu2.includes(rawB));
  });
});

test("renders English and Russian dashboards from the same private snapshot", async () => {
  await withDir(async (dir) => {
    const rawA = "cred-RAW-EN-7f3a9c";
    const rawB = "cred-RAW-RU-2b8d4e";
    const rawSession = "sess-RAW-LANG-9b2c1d";
    const rawMessage = "msg-RAW-LANG-4d1e6f";
    const usage = createUsage(dir, () => 1000);
    usage.inventory([rawA, rawB], rawA);
    usage.terminal(rawSession, rawMessage, rawA, false, {
      input: 12345,
      output: 6789,
    });
    usage.switched(rawB);
    await usage.flush();

    const htmlEn = await readFile(join(dir, "usage.html"), "utf8");
    const htmlRu = await readFile(join(dir, "usage.ru.html"), "utf8");
    assert.match(htmlEn, /<html[^>]*\blang="en"/i);
    assert.match(htmlRu, /<html[^>]*\blang="ru"/i);
    assert.match(htmlEn, /Profile #1/);
    assert.match(htmlRu, /Профиль #1/);
    assert.notEqual(htmlEn, htmlRu);
    for (const html of [htmlEn, htmlRu]) {
      assert.ok(html.includes("12345"), "same input token snapshot");
      assert.ok(html.includes("6789"), "same output token snapshot");
      for (const raw of [rawA, rawB, rawSession, rawMessage]) {
        assert.ok(!html.includes(raw), `dashboard leaked ${raw}`);
      }
    }
    for (const name of ["usage.html", "usage.ru.html"]) {
      await assertPrivateFile(join(dir, name), name);
    }
  });
});

test("isolates a failed Russian dashboard write from the English page and accounting", async () => {
  await withDir(async (dir) => {
    await withDir(async (outside) => {
      const victim = join(outside, "victim.html");
      const victimContent = "<!doctype html><p>keep-me</p>";
      await writeFile(victim, victimContent, { mode: 0o600 });
      const link = join(dir, "usage.ru.html");
      await symlink(victim, link);

      const usage = createUsage(dir, () => 1000);
      usage.inventory([ALPHA], ALPHA);
      usage.terminal("s", "m1", ALPHA, false, { input: 43210 });
      await usage.flush();

      let state = await readState(dir);
      assert.equal(state.profiles[0].requests, 1);
      assert.equal(state.profiles[0].tokens.input, 43210);
      const htmlEn = await readFile(join(dir, "usage.html"), "utf8");
      assert.ok(htmlEn.includes("43210"));
      assert.equal(await readFile(victim, "utf8"), victimContent);
      assert.equal(await readlink(link), victim);

      usage.terminal("s", "m2", ALPHA, false, { input: 7 });
      await usage.flush();
      state = await readState(dir);
      assert.equal(state.profiles[0].requests, 2);
      assert.equal(state.profiles[0].tokens.input, 43217);
      const htmlEn2 = await readFile(join(dir, "usage.html"), "utf8");
      assert.notEqual(htmlEn2, htmlEn);
      assert.ok(htmlEn2.includes("43217"));
      assert.equal(await readFile(victim, "utf8"), victimContent);
      assert.equal(await readlink(link), victim);
    });
  });
});

test("writes private state and dashboard files", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA], ALPHA);
    usage.terminal("s", "m1", ALPHA, false, { input: 1 });
    await usage.flush();
    for (const name of ["usage.json", "usage.html", "usage.ru.html"]) {
      await assertPrivateFile(join(dir, name), name);
    }
    const dirInfo = await lstat(dir);
    if (process.platform === "win32") {
      assert.equal(dirInfo.isDirectory(), true, "state directory is a directory");
      assert.equal(
        dirInfo.isSymbolicLink(),
        false,
        "state directory must not be a link",
      );
    } else {
      assert.equal(dirInfo.mode & 0o077, 0, "state directory must be private");
    }
  });
});

test("preserves a symlinked or invalid state file instead of overwriting it", async () => {
  await withDir(async (dir) => {
    await withDir(async (outside) => {
      const victim = join(outside, "victim.json");
      const victimContent = '{"sentinel":"keep-me"}';
      await writeFile(victim, victimContent, { mode: 0o600 });
      const link = join(dir, "usage.json");
      await symlink(victim, link);

      const usage = createUsage(dir, () => 1000);
      usage.inventory([ALPHA], ALPHA);
      usage.terminal("s", "m1", ALPHA, false, { input: 5 });
      await usage.flush();

      assert.equal(await readFile(victim, "utf8"), victimContent);
      assert.equal(await readlink(link), victim);
    });

    const invalidDir = await mkdtemp(
      join(tmpdir(), "opencode-gpt-rotation-usage-"),
    );
    try {
      const invalid = "{not valid json";
      await writeFile(join(invalidDir, "usage.json"), invalid, { mode: 0o600 });
      const usage = createUsage(invalidDir, () => 1000);
      usage.inventory([ALPHA], ALPHA);
      usage.terminal("s", "m1", ALPHA, false, { input: 5 });
      await usage.flush();
      assert.equal(
        await readFile(join(invalidDir, "usage.json"), "utf8"),
        invalid,
      );
    } finally {
      await rm(invalidDir, { recursive: true, force: true });
    }
  });
});

test("looks up existing anonymous profile numbers in shuffled order", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA, BRAVO, CHARLIE, DELTA], ALPHA);
    await usage.flush();
    assert.deepEqual(requireProfileNumbers(usage)([DELTA, BRAVO, ALPHA, CHARLIE]), [
      4, 2, 1, 3,
    ]);
    assert.deepEqual(requireProfileNumbers(usage)([ALPHA, BRAVO, CHARLIE, DELTA]), [
      1, 2, 3, 4,
    ]);
  });
});

test("persists anonymous profile numbers across recreation and reinitialization", async () => {
  await withDir(async (dir) => {
    const first = createUsage(dir, () => 1000);
    first.inventory([ALPHA, BRAVO, CHARLIE], BRAVO);
    await first.flush();
    assert.deepEqual(requireProfileNumbers(first)([ALPHA, BRAVO, CHARLIE]), [
      1, 2, 3,
    ]);

    const second = createUsage(dir, () => 2000);
    await second.flush();
    assert.deepEqual(requireProfileNumbers(second)([CHARLIE, ALPHA, BRAVO]), [
      3, 1, 2,
    ]);
    const state = await readState(dir);
    assert.equal(state.nextNumber, 4);
    assert.equal(state.profiles.length, 3);
  });
});

test("returns undefined for unknown credentials without allocating numbers", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    usage.inventory([ALPHA, BRAVO], ALPHA);
    await usage.flush();
    assert.deepEqual(
      requireProfileNumbers(usage)(["cred-absent-999", BRAVO]),
      [undefined, 2],
    );
    await usage.flush();
    const state = await readState(dir);
    assert.equal(state.nextNumber, 3);
    assert.equal(state.profiles.length, 2);
    assert.equal(identityCount(state.identities), 2);
  });
});

test("returns undefined synchronously before the first initialization", async () => {
  await withDir(async (dir) => {
    const usage = createUsage(dir, () => 1000);
    assert.equal(requireProfileNumbers(usage)([ALPHA]), undefined);
    usage.inventory([ALPHA], ALPHA);
    await usage.flush();
    assert.deepEqual(requireProfileNumbers(usage)([ALPHA]), [1]);
  });
});

test("tolerates disabled and unsafe storage for profile number lookups", async () => {
  const disabled = createUsage("", () => 1000);
  assert.equal(requireProfileNumbers(disabled)([ALPHA]), undefined);

  await withDir(async (dir) => {
    await withDir(async (outside) => {
      const victim = join(outside, "victim.json");
      await writeFile(victim, '{"sentinel":"keep-me"}', { mode: 0o600 });
      await symlink(victim, join(dir, "usage.json"));
      const usage = createUsage(dir, () => 1000);
      usage.inventory([ALPHA], ALPHA);
      await usage.flush();
      assert.equal(requireProfileNumbers(usage)([ALPHA]), undefined);
    });
  });
});

test("returns only anonymous numbers from profile lookups and never raw identifiers", async () => {
  await withDir(async (dir) => {
    const rawA = "cred-RAW-8a1b2c";
    const rawB = "cred-RAW-3d4e5f";
    const usage = createUsage(dir, () => 1000);
    usage.inventory([rawA, rawB], rawA);
    await usage.flush();
    const numbers = requireProfileNumbers(usage)([rawB, rawA]);
    assert.deepEqual(numbers, [2, 1]);
    assert.ok(
      (numbers ?? []).every(
        (value) => value === undefined || typeof value === "number",
      ),
    );
    assert.ok(!JSON.stringify(numbers).includes("cred-"));

    await usage.flush();
    const json = await readFile(join(dir, "usage.json"), "utf8");
    for (const raw of [rawA, rawB]) {
      assert.ok(!json.includes(raw), `usage.json leaked ${raw}`);
    }
  });
});

test("exports the observer factories the renamed plugin adapter imports", () => {
  assert.equal(typeof createUsage, "function");
  assert.equal(typeof localUsage, "function");
});

test("reloads a cached legacy observer without preferences methods", async () => {
  await withDir(async (dir) => {
    const usageKey = Symbol.for("openai-oauth-rotation.usage.v1");
    const hadGlobal = Object.prototype.hasOwnProperty.call(globalThis, usageKey);
    const previousGlobal = Reflect.get(globalThis, usageKey);
    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_STATE_HOME;
    const previousLocalAppData = process.env.LOCALAPPDATA;

    try {
      const home = join(dir, "home");
      const stateHome = join(dir, "state");
      // Win32 resolves the plugin directory under `LOCALAPPDATA`, POSIX under
      // `XDG_STATE_HOME` or `$HOME/.local/state`; point both at the temp dir so
      // the observer never touches another location.
      const localAppData = join(dir, "localappdata");
      await mkdir(home, { recursive: true });
      await mkdir(stateHome, { recursive: true });
      await mkdir(localAppData, { recursive: true });
      process.env.HOME = home;
      process.env.XDG_STATE_HOME = stateHome;
      process.env.LOCALAPPDATA = localAppData;

      const legacy = {
        inventory: () => {},
        terminal: () => {},
        switched: () => {},
        beginAuto: () => 0,
        finishAuto: () => {},
        flush: () => Promise.resolve(),
      };
      Reflect.set(globalThis, usageKey, legacy);

      const observer = localUsage();
      assert.equal(
        typeof observer.getPreferences,
        "function",
        "reloaded observer must expose getPreferences",
      );
      assert.equal(
        typeof observer.updatePreferences,
        "function",
        "reloaded observer must expose updatePreferences",
      );
      assert.deepEqual(await observer.getPreferences?.(), {
        language: "en",
        automaticTraversal: true,
      });

      const preferencesDir = dataDirectory();
      assert.ok(preferencesDir.length > 0);
      const expectedRoot =
        process.platform === "win32"
          ? localAppData
          : process.platform === "darwin"
            ? join(home, "Library", "Logs")
            : stateHome;
      assert.ok(
        preferencesDir.startsWith(expectedRoot),
        `${preferencesDir} must live under the host's private root ${expectedRoot}`,
      );
      await mkdir(preferencesDir, { recursive: true, mode: 0o700 });
      await writeFile(join(preferencesDir, "preferences.json"), "{invalid", {
        mode: 0o600,
      });
      assert.equal(await observer.getPreferences?.(), undefined);
    } finally {
      if (hadGlobal) {
        Reflect.set(globalThis, usageKey, previousGlobal);
      } else {
        Reflect.deleteProperty(globalThis, usageKey);
      }
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      if (previousXdg === undefined) {
        delete process.env.XDG_STATE_HOME;
      } else {
        process.env.XDG_STATE_HOME = previousXdg;
      }
      if (previousLocalAppData === undefined) {
        delete process.env.LOCALAPPDATA;
      } else {
        process.env.LOCALAPPDATA = previousLocalAppData;
      }
    }
  });
});
