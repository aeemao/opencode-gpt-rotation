import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createReporter,
  formatEvidence,
  localReporter,
} from "../plugins/opencode-gpt-rotation/reporting.ts";

const FIXED_AT = 1_700_000_000_000;
const LOG_LIMIT = 256 * 1024;

const activatedEvent = (from = 1, to = 2) => ({
  reason: "quota",
  result: { outcome: "activated", from, to, verified: to },
});

async function withTempDir<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "opencode-gpt-rotation-report-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function readLog(directory: string): Promise<string> {
  return readFile(join(directory, "rotation.log"), "utf8");
}

function modeOf(value: number): number {
  return value & 0o777;
}

describe("formatEvidence", () => {
  test("is deterministic and sensitive to the supplied clock instant", () => {
    const event = activatedEvent();
    const first = formatEvidence(event, FIXED_AT);
    const second = formatEvidence(event, FIXED_AT);
    assert.equal(typeof first, "string");
    assert.ok(first.length > 0);
    assert.equal(first, second);
    assert.notEqual(formatEvidence(event, FIXED_AT + 1_000), first);
    assert.ok(first.includes("quota"));
    assert.ok(first.includes("activated"));
  });

  test("contains every allowlisted event reason", () => {
    const events = [
      activatedEvent(),
      { reason: "retired" },
      { reason: "quarantine" },
      { reason: "ambiguous" },
      { reason: "unmatched" },
      { reason: "unmatched-pending" },
      { reason: "unmatched-no-request" },
      { reason: "unmatched-mismatch" },
      { reason: "unmatched-epoch" },
      { reason: "unmatched-missing" },
    ];
    const lines = events.map((event) => formatEvidence(event, FIXED_AT));
    for (const [index, line] of lines.entries()) {
      assert.equal(typeof line, "string");
      assert.ok(line.includes(events[index]?.reason ?? ""));
    }
  });

  test("renders fixed recovery lines for goal-returned and prompt-error", () => {
    const cases = ["goal-returned", "prompt-error"];
    for (const code of cases) {
      const line = formatEvidence({ reason: "recovery", code }, FIXED_AT);
      assert.equal(line, `2023-11-14T22:13:20.000Z recovery reason=${code}`);
    }
  });

  test("rejects unknown recovery codes and non-string or missing payloads", () => {
    const invalid: unknown[] = [
      { reason: "recovery", code: "unknown" },
      { reason: "recovery", code: "GOAL-RETURNED" },
      { reason: "recovery", code: " goal-returned" },
      { reason: "recovery", code: "goal-returned\nrecovery reason=forged" },
      { reason: "recovery", code: "" },
      { reason: "recovery", code: 42 },
      { reason: "recovery", code: null },
      { reason: "recovery", code: { toString: () => "goal-returned" } },
      { reason: "recovery" },
      { reason: "recovery", code: ["goal-returned"] },
    ];
    for (const event of invalid) {
      assert.throws(
        () => formatEvidence(event as never, FIXED_AT),
        TypeError,
        `accepted invalid recovery evidence: ${JSON.stringify(event)}`,
      );
    }
  });

  test("does not leak non-allowlisted or secret-bearing fields", () => {
    const events = [
      {
        reason: "quota",
        result: {
          outcome: "activated",
          from: 1,
          to: 2,
          verified: 2,
          credentialID: "SECRET_CREDENTIAL",
          accessToken: "SECRET_TOKEN",
        },
        credentialID: "SECRET_TOP_LEVEL",
        metadata: { cookie: "SECRET_COOKIE" },
      },
      {
        reason: "unmatched",
        assistantMessageID: "SECRET_MESSAGE",
        headers: { authorization: "SECRET_AUTHORIZATION" },
      },
    ];
    for (const event of events) {
      const line = formatEvidence(event, FIXED_AT);
      assert.equal(
        /SECRET_[A-Z_]+/.test(line),
        false,
        `allowlist leaked a secret field: ${line}`,
      );
    }
  });
});

describe("createReporter logging", () => {
  test("creates a private directory and log and appends one evidence record", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      const reporter = createReporter({
        directory,
        platform: "linux",
        now: () => FIXED_AT,
        execute: async () => undefined,
      });
      assert.equal(typeof reporter, "function");
      const pending = reporter(activatedEvent());
      assert.ok(pending instanceof Promise);
      await pending;

      const directoryStat = await stat(directory);
      const logStat = await stat(join(directory, "rotation.log"));
      assert.equal(modeOf(directoryStat.mode), 0o700);
      assert.equal(modeOf(logStat.mode), 0o600);

      const content = await readLog(directory);
      assert.ok(content.includes("quota"));
      assert.ok(content.includes("activated"));
    });
  });

  test("logs retired, quarantine, ambiguous, unmatched and quota events", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      const reporter = createReporter({
        directory,
        platform: "linux",
        now: () => FIXED_AT,
        execute: async () => undefined,
      });
      const events = [
        activatedEvent(),
        { reason: "retired" },
        { reason: "quarantine" },
        { reason: "ambiguous" },
        { reason: "unmatched" },
        { reason: "unmatched-pending" },
        { reason: "unmatched-no-request" },
        { reason: "unmatched-mismatch" },
        { reason: "unmatched-epoch" },
        { reason: "unmatched-missing" },
      ];
      for (const event of events) await reporter(event);

      const content = await readLog(directory);
      for (const event of events) {
        assert.ok(content.includes(event.reason));
      }
    });
  });

  test("logs fixed recovery lines and drops unknown codes or payloads", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      const reporter = createReporter({
        directory,
        platform: "linux",
        now: () => FIXED_AT,
        execute: async () => undefined,
      });

      await reporter({ reason: "recovery", code: "goal-returned" });
      await reporter({ reason: "recovery", code: "prompt-error" });
      await reporter({ reason: "recovery", code: "unknown" } as never);
      await reporter({ reason: "recovery", code: "goal-returned\nforged" } as never);
      await reporter({ reason: "recovery" } as never);
      await reporter({ reason: "recovery", code: 42 } as never);

      const content = await readLog(directory);
      const lines = content.split("\n").filter((line) => line.length > 0);
      assert.equal(lines.length, 2);
      assert.equal(
        lines[0],
        "2023-11-14T22:13:20.000Z recovery reason=goal-returned",
      );
      assert.equal(
        lines[1],
        "2023-11-14T22:13:20.000Z recovery reason=prompt-error",
      );
      assert.equal(content.includes("forged"), false);
    });
  });

  test("rotates rotation.log to rotation.log.1 at 256KiB and keeps both private", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const logPath = join(directory, "rotation.log");
      await writeFile(logPath, "O".repeat(LOG_LIMIT), { mode: 0o600 });
      await chmod(logPath, 0o600);

      const reporter = createReporter({
        directory,
        platform: "linux",
        now: () => FIXED_AT,
        execute: async () => undefined,
      });
      await reporter({ reason: "unmatched" });

      const backupPath = `${logPath}.1`;
      const backup = await readFile(backupPath, "utf8");
      const current = await readLog(directory);
      const backupStat = await stat(backupPath);
      const logStat = await stat(logPath);

      assert.equal(backup.length, LOG_LIMIT);
      assert.equal(backup, "O".repeat(LOG_LIMIT));
      assert.ok(current.includes("unmatched"));
      assert.ok(current.length < LOG_LIMIT);
      assert.equal(modeOf(backupStat.mode), 0o600);
      assert.equal(modeOf(logStat.mode), 0o600);
    });
  });

  test("refuses a hard-linked 0600 log without touching its target", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const target = join(root, "log-target.txt");
      await writeFile(target, "ORIGINAL", { mode: 0o600 });
      await chmod(target, 0o600);
      const logPath = join(directory, "rotation.log");
      await link(target, logPath);
      const targetBefore = await stat(target);

      const calls: Array<{ file: string; args: readonly string[] }> = [];
      const reporter = createReporter({
        directory,
        platform: "linux",
        now: () => FIXED_AT,
        execute: async (file: string, args: readonly string[]) => {
          calls.push({ file, args });
        },
      });

      await reporter(activatedEvent());

      assert.equal(await readFile(target, "utf8"), "ORIGINAL");
      const targetAfter = await stat(target);
      assert.equal(targetAfter.ino, targetBefore.ino);
      assert.equal(targetAfter.nlink, 2);
      assert.equal(modeOf(targetAfter.mode), 0o600);
      const logStat = await lstat(logPath);
      assert.equal(logStat.isFile(), true);
      assert.equal(logStat.ino, targetBefore.ino);
      assert.equal(logStat.nlink, 2);
      assert.deepEqual(calls, []);
    });
  });

  test("refuses a hard-linked 0600 backup without rotating or touching its target", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const logPath = join(directory, "rotation.log");
      const originalLog = "O".repeat(LOG_LIMIT);
      await writeFile(logPath, originalLog, { mode: 0o600 });
      await chmod(logPath, 0o600);
      const backupPath = `${logPath}.1`;
      const target = join(root, "backup-target.txt");
      await writeFile(target, "BACKUP_ORIGINAL", { mode: 0o600 });
      await chmod(target, 0o600);
      await link(target, backupPath);
      const targetBefore = await stat(target);

      const calls: Array<{ file: string; args: readonly string[] }> = [];
      const reporter = createReporter({
        directory,
        platform: "linux",
        now: () => FIXED_AT,
        execute: async (file: string, args: readonly string[]) => {
          calls.push({ file, args });
        },
      });

      await reporter({ reason: "unmatched" });

      assert.equal(await readFile(target, "utf8"), "BACKUP_ORIGINAL");
      const backupStat = await lstat(backupPath);
      assert.equal(backupStat.isFile(), true);
      assert.equal(backupStat.ino, targetBefore.ino);
      assert.equal(backupStat.nlink, 2);
      assert.equal(modeOf(backupStat.mode), 0o600);
      const logStat = await lstat(logPath);
      assert.equal(logStat.isFile(), true);
      assert.equal(logStat.nlink, 1);
      const current = await readLog(directory);
      assert.equal(current, originalLog);
      assert.equal(current.includes("unmatched"), false);
      assert.deepEqual(calls, []);
    });
  });

  test("serializes concurrent writes without losing or interleaving records", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      const reporter = createReporter({
        directory,
        platform: "linux",
        now: () => FIXED_AT,
        execute: async () => undefined,
      });
      const count = 24;
      await Promise.all(
        Array.from({ length: count }, (_, index) =>
          reporter(activatedEvent(1, index + 2)),
        ),
      );

      const content = await readLog(directory);
      const lines = content.split("\n").filter((line) => line.length > 0);
      assert.equal(lines.length, count);
      for (const line of lines) {
        assert.ok(line.includes("quota"));
        assert.ok(line.includes("activated"));
      }
    });
  });
});

describe("createReporter notifications", () => {
  test("runs only the fixed /usr/bin/osascript argv for eligible Darwin activations", async () => {
    await withTempDir(async (root) => {
      const calls: Array<{ file: string; args: string[] }> = [];
      const reporter = createReporter({
        directory: join(root, "state"),
        platform: "darwin",
        now: () => FIXED_AT,
        execute: async (file: string, args: readonly string[]) => {
          calls.push({ file, args: [...args] });
        },
      });

      await reporter(activatedEvent(1, 2));
      assert.equal(calls.length, 1);
      const first = calls[0];
      assert.ok(first);
      assert.equal(first.file, "/usr/bin/osascript");
      assert.ok(Array.isArray(first.args));
      assert.ok(first.args.length > 1);
      assert.ok(first.args.every((arg) => typeof arg === "string"));
      assert.ok(first.args.at(-1)?.includes("#1"));
      assert.ok(first.args.at(-1)?.includes("#2"));

      await reporter(activatedEvent(3, 1));
      assert.equal(calls.length, 2);
      const second = calls[1];
      assert.ok(second);
      assert.equal(second.file, "/usr/bin/osascript");
      assert.deepEqual(second.args.slice(0, -1), first.args.slice(0, -1));
      assert.notEqual(second.args.at(-1), first.args.at(-1));

      await reporter({
        reason: "quota",
        result: {
          outcome: "activated",
          from: 1,
          to: 2,
          verified: 2,
          credentialID: "SECRET_CREDENTIAL",
        },
        secret: "SECRET_TOP",
      });
      assert.equal(calls.length, 3);
      assert.equal(JSON.stringify(calls).includes("SECRET"), false);
    });
  });

  test("does not notify for ineligible platforms, outcomes or profile pairs", async () => {
    await withTempDir(async (root) => {
      const linuxCalls: Array<{ file: string; args: readonly string[] }> = [];
      const linux = createReporter({
        directory: join(root, "linux"),
        platform: "linux",
        now: () => FIXED_AT,
        execute: async (file: string, args: readonly string[]) => {
          linuxCalls.push({ file, args });
        },
      });
      await linux(activatedEvent());
      assert.deepEqual(linuxCalls, []);

      const darwinCalls: Array<{ file: string; args: readonly string[] }> = [];
      const darwin = createReporter({
        directory: join(root, "darwin"),
        platform: "darwin",
        now: () => FIXED_AT,
        execute: async (file: string, args: readonly string[]) => {
          darwinCalls.push({ file, args });
        },
      });
      const ineligible = [
        { reason: "quota", result: { outcome: "activated", from: 1, to: 2 } },
        {
          reason: "quota",
          result: { outcome: "activated", from: 1, to: 2, verified: false },
        },
        {
          reason: "quota",
          result: { outcome: "activated", from: 1, to: 2, verified: 3 },
        },
        {
          reason: "quota",
          result: { outcome: "activated", from: 1, to: 1, verified: 1 },
        },
        {
          reason: "quota",
          result: { outcome: "activated", from: 0, to: 2, verified: 2 },
        },
        {
          reason: "quota",
          result: { outcome: "activated", from: 1, to: 0, verified: 0 },
        },
        {
          reason: "quota",
          result: { outcome: "activated", from: 1, verified: 1 },
        },
        {
          reason: "quota",
          result: { outcome: "activated", to: 2, verified: 2 },
        },
        {
          reason: "quota",
          result: { outcome: "activated", from: "1", to: 2, verified: 2 },
        },
        {
          reason: "quota",
          result: { outcome: "activated", from: 1, to: 2, verified: "2" },
        },
        {
          reason: "quota",
          result: { outcome: "failed", from: 1, to: 2, verified: 3 },
        },
        {
          reason: "quota",
          result: { outcome: "failed", from: 1, to: 2, verified: 2 },
        },
        { reason: "quota", result: { outcome: "stale" } },
        { reason: "quota", result: { outcome: "ignored" } },
        { reason: "retired" },
        { reason: "quarantine" },
        { reason: "ambiguous" },
        { reason: "unmatched" },
        { reason: "unmatched-pending" },
        { reason: "unmatched-no-request" },
        { reason: "unmatched-mismatch" },
        { reason: "unmatched-epoch" },
        { reason: "unmatched-missing" },
      ];
      for (const event of ineligible) await darwin(event);
      assert.deepEqual(darwinCalls, []);
    });
  });

  test("refuses a symlink log without touching its target and still notifies", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      await mkdir(directory, { mode: 0o700 });
      const target = join(root, "victim.txt");
      await writeFile(target, "ORIGINAL", { mode: 0o600 });
      await symlink(target, join(directory, "rotation.log"));

      const calls: Array<{ file: string; args: readonly string[] }> = [];
      const reporter = createReporter({
        directory,
        platform: "darwin",
        now: () => FIXED_AT,
        execute: async (file: string, args: readonly string[]) => {
          calls.push({ file, args });
        },
      });

      await reporter(activatedEvent()).catch(() => undefined);

      assert.equal(await readFile(target, "utf8"), "ORIGINAL");
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.file, "/usr/bin/osascript");
      const linkStat = await lstat(join(directory, "rotation.log"));
      assert.equal(linkStat.isSymbolicLink(), true);
    });
  });

  test("does not notify for recovery evidence on Darwin", async () => {
    await withTempDir(async (root) => {
      const calls: Array<{ file: string; args: readonly string[] }> = [];
      const reporter = createReporter({
        directory: join(root, "state"),
        platform: "darwin",
        now: () => FIXED_AT,
        execute: async (file: string, args: readonly string[]) => {
          calls.push({ file, args });
        },
      });

      for (const code of [
        "goal-returned",
        "prompt-error",
        "goal-attempt",
        "prompt-attempt",
        "scheduled",
        "expired",
        "goal-error",
      ]) {
        await reporter({ reason: "recovery", code } as never);
      }
      await reporter({ reason: "recovery", code: "unknown" } as never);

      assert.deepEqual(calls, []);
      const content = await readLog(join(root, "state"));
      const lines = content.split("\n").filter((line) => line.length > 0);
      assert.equal(lines.length, 7);
      assert.equal(content.includes("notification"), false);
      assert.ok(content.includes("recovery reason=goal-returned"));
      assert.ok(content.includes("recovery reason=prompt-error"));
    });
  });

  test("keeps logging when the notification executor fails", async () => {
    await withTempDir(async (root) => {
      const directory = join(root, "state");
      const reporter = createReporter({
        directory,
        platform: "darwin",
        now: () => FIXED_AT,
        execute: async () => {
          throw new Error("osascript unavailable");
        },
      });

      await reporter(activatedEvent()).catch(() => undefined);

      const content = await readLog(directory);
      assert.ok(content.includes("quota"));
      assert.ok(content.includes("activated"));
    });
  });
});

describe("plugin surface", () => {
  test("exports the writer and the local reporter the renamed adapter imports", () => {
    assert.equal(typeof createReporter, "function");
    assert.equal(typeof formatEvidence, "function");
    assert.equal(typeof localReporter, "function");
  });
});
