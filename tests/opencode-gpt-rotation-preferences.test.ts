import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import type { Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_PREFERENCES,
  applyPreferencePatch,
  parsePreferencePatch,
  parsePreferences,
} from "../plugins/opencode-gpt-rotation/preferences.ts";
import { createUsage } from "../plugins/opencode-gpt-rotation/usage.ts";

const ALPHA = "cred-preferences-alpha-111";

/** The OS the tests actually run on; only it decides whether a write happens. */
const HOST = process.platform;

/**
 * Win32 keeps private state only when the master patch switch and the win32
 * storage flag are both exactly `1`. Every persistence test therefore runs with
 * them set and restores the previous values afterwards, so no flag leaks into a
 * neighbouring test. POSIX needs no flag and its environment is left untouched.
 */
const STORAGE_FLAGS: ReadonlyArray<readonly [string, string]> = [
  ["OPENAI_OAUTH_PATCHES", "1"],
  ["OPENAI_OAUTH_WIN32_STORAGE", "1"],
];

async function withStorageFlags<T>(run: () => Promise<T>): Promise<T> {
  if (HOST !== "win32") return run();
  const saved = STORAGE_FLAGS.map(
    ([name]) => [name, process.env[name]] as const,
  );
  for (const [name, value] of STORAGE_FLAGS) process.env[name] = value;
  try {
    return await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * POSIX keeps the owner-only mode requirement. Win32 reports `0o666` for every
 * file, so the equivalent private-storage invariant there is a plain file that
 * is not a link and carries exactly one hard link.
 */
function assertPrivateFile(info: Stats, message: string): void {
  assert.equal(info.isSymbolicLink(), false, message);
  assert.equal(info.isFile(), true, message);
  assert.equal(info.nlink, 1, message);
  if (HOST !== "win32") assert.equal(info.mode & 0o777, 0o600, message);
}

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-gpt-rotation-prefs-"));
  try {
    return await withStorageFlags(() => fn(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function validPreferenceObjects(): unknown[] {
  return [
    { language: "en", automaticTraversal: true },
    { language: "en", automaticTraversal: false },
    { language: "ru", automaticTraversal: true },
    { language: "ru", automaticTraversal: false },
    Object.freeze({ language: "ru", automaticTraversal: false }),
  ];
}

describe("preferences contract", () => {
  describe("DEFAULT_PREFERENCES", () => {
    test("is the frozen English default with automatic traversal enabled", () => {
      assert.deepEqual(DEFAULT_PREFERENCES, {
        language: "en",
        automaticTraversal: true,
      });
      assert.equal(Object.isFrozen(DEFAULT_PREFERENCES), true);
    });

    test("parses back to the same default preferences", () => {
      assert.deepEqual(parsePreferences(DEFAULT_PREFERENCES), {
        language: "en",
        automaticTraversal: true,
      });
    });
  });

  describe("parsePreferences", () => {
    test("accepts every valid language and toggle combination", () => {
      for (const input of validPreferenceObjects()) {
        const parsed = parsePreferences(input);
        assert.deepEqual(parsed, input, JSON.stringify(input));
        assert.equal(Object.isFrozen(parsed), true, JSON.stringify(input));
      }
    });

    test("rejects incomplete objects, extra keys and non-objects", () => {
      const invalid: unknown[] = [
        null,
        undefined,
        "en",
        1,
        true,
        [],
        ["en", true],
        {},
        { language: "en" },
        { automaticTraversal: true },
        { language: "en", automaticTraversal: true, extra: 1 },
      ];
      for (const input of invalid) {
        assert.equal(parsePreferences(input), undefined, JSON.stringify(input));
      }
    });

    test("rejects coerced and out-of-set values", () => {
      const invalid: unknown[] = [
        { language: "EN", automaticTraversal: true },
        { language: "de", automaticTraversal: true },
        { language: "", automaticTraversal: true },
        { language: 1, automaticTraversal: true },
        { language: null, automaticTraversal: true },
        { language: "en", automaticTraversal: "true" },
        { language: "en", automaticTraversal: 1 },
        { language: "en", automaticTraversal: 0 },
        { language: "en", automaticTraversal: null },
      ];
      for (const input of invalid) {
        assert.equal(parsePreferences(input), undefined, JSON.stringify(input));
      }
    });

    test("rejects inherited, accessor and symbol properties", () => {
      const inherited = Object.create({ language: "ru" }) as Record<
        string,
        unknown
      >;
      inherited.automaticTraversal = true;
      const accessor = {
        automaticTraversal: true,
        get language() {
          return "en";
        },
      };
      const sym = { language: "en", automaticTraversal: true } as Record<
        string | symbol,
        unknown
      >;
      sym[Symbol("language")] = "ru";
      const inheritedToggle = Object.assign(Object.create({}), {
        language: "en",
      }) as Record<string, unknown>;
      Object.defineProperty(inheritedToggle, "automaticTraversal", {
        value: true,
        enumerable: false,
      });
      for (const input of [inherited, accessor, sym, inheritedToggle]) {
        assert.equal(parsePreferences(input), undefined);
      }
    });

    test("never throws on invalid input", () => {
      for (const input of [
        null,
        undefined,
        Symbol("x"),
        () => "en",
        new Date(0),
        new Map(),
      ]) {
        assert.doesNotThrow(() => parsePreferences(input));
        assert.equal(parsePreferences(input), undefined);
      }
    });
  });

  describe("parsePreferencePatch", () => {
    test("accepts exactly one own field with the correct type", () => {
      const valid = [
        { language: "en" },
        { language: "ru" },
        { automaticTraversal: true },
        { automaticTraversal: false },
      ];
      for (const input of valid) {
        const parsed = parsePreferencePatch(input);
        assert.deepEqual(parsed, input, JSON.stringify(input));
        assert.equal(Object.isFrozen(parsed), true, JSON.stringify(input));
      }
    });

    test("rejects zero, two or unknown fields", () => {
      const invalid: unknown[] = [
        {},
        { language: "ru", automaticTraversal: true },
        { automaticTraversal: false, language: "en" },
        { language: "en", extra: 1 },
        { other: "en" },
      ];
      for (const input of invalid) {
        assert.equal(
          parsePreferencePatch(input),
          undefined,
          JSON.stringify(input),
        );
      }
    });

    test("rejects coerced values", () => {
      const invalid: unknown[] = [
        { language: "EN" },
        { language: "de" },
        { language: null },
        { language: 1 },
        { language: true },
        { automaticTraversal: "true" },
        { automaticTraversal: 1 },
        { automaticTraversal: 0 },
        { automaticTraversal: null },
      ];
      for (const input of invalid) {
        assert.equal(
          parsePreferencePatch(input),
          undefined,
          JSON.stringify(input),
        );
      }
    });

    test("rejects inherited, non-enumerable, accessor and symbol properties", () => {
      const inherited = Object.create({ language: "ru" }) as Record<
        string,
        unknown
      >;
      const hidden = Object.defineProperty({}, "language", {
        value: "ru",
        enumerable: false,
      });
      const accessor = {
        get automaticTraversal() {
          return false;
        },
      };
      const sym = { language: "en" } as Record<string | symbol, unknown>;
      sym[Symbol("x")] = 1;
      for (const input of [inherited, hidden, accessor, sym]) {
        assert.equal(parsePreferencePatch(input), undefined);
      }
    });

    test("never throws on invalid input", () => {
      for (const input of [null, undefined, "ru", 1, [], Symbol("x")]) {
        assert.doesNotThrow(() => parsePreferencePatch(input));
        assert.equal(parsePreferencePatch(input), undefined);
      }
    });
  });

  describe("applyPreferencePatch", () => {
    test("merges one field without mutating either argument", () => {
      const current = Object.freeze({
        language: "en" as const,
        automaticTraversal: true,
      });
      const patch = Object.freeze({ language: "ru" as const });
      const next = applyPreferencePatch(current, patch);
      assert.deepEqual(next, { language: "ru", automaticTraversal: true });
      assert.deepEqual(current, { language: "en", automaticTraversal: true });
      assert.deepEqual(patch, { language: "ru" });
      assert.notEqual(next, current);
      assert.equal(Object.isFrozen(next), true);
    });

    test("keeps the untouched field and returns a frozen canonical object", () => {
      const next = applyPreferencePatch(
        { language: "ru", automaticTraversal: true },
        { automaticTraversal: false },
      );
      assert.deepEqual(next, { language: "ru", automaticTraversal: false });
      assert.equal(Object.isFrozen(next), true);
    });

    test("applies sequential updates to both fields", () => {
      const first = applyPreferencePatch(DEFAULT_PREFERENCES, {
        language: "ru",
      });
      const second = applyPreferencePatch(first, {
        automaticTraversal: false,
      });
      assert.deepEqual(second, { language: "ru", automaticTraversal: false });
      assert.deepEqual(DEFAULT_PREFERENCES, {
        language: "en",
        automaticTraversal: true,
      });
    });
  });
});

describe("usage preference persistence", () => {
  test("resolves the defaults when preferences.json is missing", async () => {
    await withDir(async (dir) => {
      const usage = createUsage(dir, () => 1000);
      const pending = usage.getPreferences();
      assert.ok(pending instanceof Promise);
      assert.deepEqual(await pending, DEFAULT_PREFERENCES);
      await assert.rejects(stat(join(dir, "preferences.json")), {
        code: "ENOENT",
      });
    });
  });

  test("updates one field, persists it and reloads it after recreation", async () => {
    await withDir(async (dir) => {
      const first = createUsage(dir, () => 1000);
      const pending = first.updatePreferences({ language: "ru" });
      assert.ok(pending instanceof Promise);
      assert.deepEqual(await pending, {
        language: "ru",
        automaticTraversal: true,
      });
      const info = await lstat(join(dir, "preferences.json"));
      assertPrivateFile(info, "private preferences file");

      const restarted = createUsage(dir, () => 2000);
      assert.deepEqual(await restarted.getPreferences(), {
        language: "ru",
        automaticTraversal: true,
      });
      await restarted.updatePreferences({ automaticTraversal: false });

      const third = createUsage(dir, () => 3000);
      assert.deepEqual(await third.getPreferences(), {
        language: "ru",
        automaticTraversal: false,
      });
    });
  });

  test("starts from the defaults when the first update creates the file", async () => {
    await withDir(async (dir) => {
      const usage = createUsage(dir, () => 1000);
      assert.deepEqual(await usage.updatePreferences({ automaticTraversal: false }), {
        language: "en",
        automaticTraversal: false,
      });
      assert.deepEqual(await usage.getPreferences(), {
        language: "en",
        automaticTraversal: false,
      });
    });
  });

  test("serializes concurrent updates to different fields", async () => {
    await withDir(async (dir) => {
      const usage = createUsage(dir, () => 1000);
      const [language, traversal] = await Promise.all([
        usage.updatePreferences({ language: "ru" }),
        usage.updatePreferences({ automaticTraversal: false }),
      ]);
      assert.ok(language !== undefined);
      assert.ok(traversal !== undefined);
      assert.deepEqual(
        await createUsage(dir, () => 2000).getPreferences(),
        { language: "ru", automaticTraversal: false },
      );
    });
  });

  test("returns undefined for invalid patches and writes nothing", async () => {
    await withDir(async (dir) => {
      const usage = createUsage(dir, () => 1000);
      const invalid: unknown[] = [
        {},
        { language: "de" },
        { language: "en", automaticTraversal: true },
        { automaticTraversal: "false" },
        Object.assign(Object.create({ language: "ru" }), {}),
        { extra: 1 },
      ];
      for (const patch of invalid) {
        assert.equal(
          await usage.updatePreferences(patch as never),
          undefined,
          JSON.stringify(patch),
        );
      }
      await assert.rejects(stat(join(dir, "preferences.json")), {
        code: "ENOENT",
      });
    });
  });

  test("returns undefined for malformed JSON and leaves the file untouched", async () => {
    await withDir(async (dir) => {
      const malformed = "{not valid json";
      await writeFile(join(dir, "preferences.json"), malformed, {
        mode: 0o600,
      });
      const usage = createUsage(dir, () => 1000);
      assert.equal(await usage.getPreferences(), undefined);
      assert.equal(
        await usage.updatePreferences({ language: "ru" }),
        undefined,
      );
      assert.equal(
        await readFile(join(dir, "preferences.json"), "utf8"),
        malformed,
      );
    });
  });

  test("treats an empty object as invalid, refuses the update and keeps the file", async () => {
    await withDir(async (dir) => {
      const empty = "{}";
      const file = join(dir, "preferences.json");
      await writeFile(file, empty, { mode: 0o600 });
      const usage = createUsage(dir, () => 1000);
      // `{}` is present but not canonical: the read fails closed, which is what
      // suppresses autonomous switching and the preference controls upstream.
      assert.equal(await usage.getPreferences(), undefined);
      assert.equal(
        await usage.updatePreferences({ automaticTraversal: true }),
        undefined,
      );
      assert.equal(await readFile(file, "utf8"), empty);
      assertPrivateFile(await lstat(file), "private preferences file");
      // A fresh observer sees the same thing: nothing was rewritten behind the read.
      const restarted = createUsage(dir, () => 2000);
      assert.equal(await restarted.getPreferences(), undefined);
      assert.equal(await readFile(file, "utf8"), empty);
    });
  });

  test("recovers from {} when the documented default is written back by hand", async () => {
    await withDir(async (dir) => {
      const file = join(dir, "preferences.json");
      await writeFile(file, "{}", { mode: 0o600 });
      const usage = createUsage(dir, () => 1000);
      assert.equal(await usage.getPreferences(), undefined);

      // The documented format, serialized the way the writer does it: the
      // canonical default plus a trailing newline (usage.ts:1781).
      const restored = `${JSON.stringify(DEFAULT_PREFERENCES)}\n`;
      assert.equal(restored, '{"language":"en","automaticTraversal":true}\n');
      assert.ok(Buffer.byteLength(restored) <= 128);
      await writeFile(file, restored, { mode: 0o600 });

      // No reload needed for the read path: the same observer re-opens the file
      // on every call (usage.ts:1747-1751), so a hand repair is visible at once.
      assert.deepEqual(await usage.getPreferences(), DEFAULT_PREFERENCES);
      assert.equal(await readFile(file, "utf8"), restored);
      assert.deepEqual(
        await createUsage(dir, () => 2000).getPreferences(),
        DEFAULT_PREFERENCES,
      );
      // The contract is live again: the next patch is accepted and persisted.
      assert.deepEqual(
        await usage.updatePreferences({ automaticTraversal: false }),
        { language: "en", automaticTraversal: false },
      );
      assert.deepEqual(await createUsage(dir, () => 3000).getPreferences(), {
        language: "en",
        automaticTraversal: false,
      });
    });
  });

  test("returns undefined for a preferences file larger than 128 bytes", async () => {
    await withDir(async (dir) => {
      const oversized = `${JSON.stringify({
        language: "en",
        automaticTraversal: true,
        pad: "x".repeat(200),
      })}\n`;
      assert.ok(Buffer.byteLength(oversized) > 128);
      await writeFile(join(dir, "preferences.json"), oversized, {
        mode: 0o600,
      });
      const usage = createUsage(dir, () => 1000);
      assert.equal(await usage.getPreferences(), undefined);
      assert.equal(
        await usage.updatePreferences({ language: "ru" }),
        undefined,
      );
      assert.equal(
        await readFile(join(dir, "preferences.json"), "utf8"),
        oversized,
      );
    });
  });

  test("returns undefined and preserves the target when preferences.json is a symlink", async () => {
    await withDir(async (dir) => {
      await withDir(async (outside) => {
        const victim = join(outside, "victim.json");
        const sentinel = '{"sentinel":"keep-me"}';
        await writeFile(victim, sentinel, { mode: 0o600 });
        const link = join(dir, "preferences.json");
        await symlink(victim, link);

        const usage = createUsage(dir, () => 1000);
        assert.equal(await usage.getPreferences(), undefined);
        assert.equal(
          await usage.updatePreferences({ language: "ru" }),
          undefined,
        );
        assert.equal(await readFile(victim, "utf8"), sentinel);
        assert.equal(await readlink(link), victim);
      });
    });
  });

  test("returns undefined for a preferences file without private permissions", async () => {
    await withDir(async (dir) => {
      const content = `${JSON.stringify({ language: "ru", automaticTraversal: false })}\n`;
      const file = join(dir, "preferences.json");

      // Win32 keeps no POSIX owner mode, so the equivalent unsafe shape is a
      // link: valid content behind it must be refused and left untouched
      // instead of being read as absent and rewritten through the link.
      if (HOST === "win32") {
        await withDir(async (outside) => {
          const victim = join(outside, "victim.json");
          await writeFile(victim, content);
          await symlink(victim, file);

          const usage = createUsage(dir, () => 1000);
          assert.equal(await usage.getPreferences(), undefined);
          assert.equal(
            await usage.updatePreferences({ language: "en" }),
            undefined,
          );
          assert.equal(await readFile(victim, "utf8"), content);
          assert.equal(await readlink(file), victim);
        });
        return;
      }

      await writeFile(file, content, { mode: 0o644 });
      await chmod(file, 0o644);
      const usage = createUsage(dir, () => 1000);
      assert.equal(await usage.getPreferences(), undefined);
      assert.equal(
        await usage.updatePreferences({ language: "en" }),
        undefined,
      );
      assert.equal(await readFile(file, "utf8"), content);
    });
  });

  test("resolves undefined without writing for a disabled observer", async () => {
    const disabled = createUsage("", () => 1000);
    assert.equal(await disabled.getPreferences(), undefined);
    assert.equal(
      await disabled.updatePreferences({ language: "ru" }),
      undefined,
    );
  });

  test("does not change usage accounting when preferences update", async () => {
    await withDir(async (dir) => {
      const usage = createUsage(dir, () => 1000);
      usage.inventory([ALPHA], ALPHA);
      usage.terminal("s", "m1", ALPHA, false, { input: 9, output: 3 });
      await usage.flush();
      const before = JSON.parse(
        await readFile(join(dir, "usage.json"), "utf8"),
      );
      assert.deepEqual(await usage.updatePreferences({ language: "ru" }), {
        language: "ru",
        automaticTraversal: true,
      });
      await usage.flush();
      const after = JSON.parse(
        await readFile(join(dir, "usage.json"), "utf8"),
      );
      assert.deepEqual(after, before);
      assert.equal(after.profiles[0].requests, 1);
      assert.equal(after.profiles[0].tokens.input, 9);
      assert.equal(after.profiles[0].tokens.output, 3);
    });
  });
});