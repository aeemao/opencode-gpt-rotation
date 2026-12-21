/**
 * Control-surface contract for the opt-in manual-switch dashboard.
 *
 * Scope, and nothing else:
 * - `flags.ts` `dashboardEnabled()`: the opt-in needs the master
 *   `OPENAI_OAUTH_PATCHES` switch plus `OPENAI_OAUTH_DASHBOARD`.
 * - `dashboard-control.ts` `startDashboard(host, directory, signal)`: an
 *   owner-only launcher on a random loopback port, an authenticated JSON
 *   surface (`/bootstrap`, `/view`, `/switch`), one reusable launch capability
 *   per server start, bounded bodies, exact Origin and Host, abort cleanup and
 *   no secrets.
 * - `policy.ts` `activateManual({targetNumber, expectedActiveNumber,
 *   expectedEpoch}, port, gate)`: stale, busy, duplicate and needs_auth are
 *   refused without activating or mutating the gate, a verified success
 *   activates exactly once, and no failure path retries.
 *
 * Isolation: one ephemeral loopback listener per case, one temporary data
 * directory, an injected fake host and an injected fake port. No credential,
 * provider, browser or OpenCode API is touched and nothing outside the temp
 * directory is written.
 *
 * `policy.activateManual` is still only a type in this tree, so that block is
 * marked pending with that reason instead of reporting a false pass.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as flags from "../plugins/opencode-gpt-rotation/flags.ts";
import * as policy from "../plugins/opencode-gpt-rotation/policy.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PLUGIN_DIR = join(ROOT, "plugins", "opencode-gpt-rotation");
const CONTROL_PATH = join(PLUGIN_DIR, "dashboard-control.ts");
const LIVE_PATH = join(PLUGIN_DIR, "dashboard-live.ts");

const CONTROL_PENDING = !existsSync(CONTROL_PATH)
  ? "pending implementation: plugins/opencode-gpt-rotation/dashboard-control.ts is absent"
  : !existsSync(LIVE_PATH)
    ? "pending implementation: dashboard-control.ts imports the absent dashboard-live.ts"
    : undefined;
const FLAGS_PENDING =
  typeof (flags as Record<string, unknown>).dashboardEnabled === "function"
    ? undefined
    : "pending implementation: flags.ts does not export dashboardEnabled()";
const POLICY_PENDING =
  typeof (policy as Record<string, unknown>).activateManual === "function"
    ? undefined
    : "pending implementation: policy.ts does not export activateManual()";

/* ------------------------------------------------------------------ */
/* opt-in flags                                                        */
/* ------------------------------------------------------------------ */

// `OPENAI_OAUTH_WIN32_STORAGE` is in the set so neither direction leaks: a
// machine that exports it cannot make an off-case green, and the fixtures that
// need a real launcher can turn it on explicitly. On win32 `paths.ts`
// `privateStorageSupported()` refuses to write a private directory without it,
// while every POSIX platform ignores it entirely.
const FLAG_KEYS = [
  "OPENAI_OAUTH_PATCHES",
  "OPENAI_OAUTH_DASHBOARD",
  "OPENAI_OAUTH_WIN32_STORAGE",
] as const;

/** Set the dashboard variables for one test and restore them afterwards. */
async function withFlags(
  values: Readonly<Record<string, string | undefined>>,
  body: () => void | Promise<void>,
): Promise<void> {
  const saved = FLAG_KEYS.map((key) => [key, process.env[key]] as const);
  try {
    for (const key of FLAG_KEYS) {
      const next = values[key];
      if (next === undefined) delete process.env[key];
      else process.env[key] = next;
    }
    await body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Read the flag afresh: flags.ts reads the environment on every call. */
function dashboardEnabled(): boolean {
  const read = (flags as Record<string, unknown>).dashboardEnabled;
  if (typeof read !== "function") {
    throw new Error("flags.ts does not export dashboardEnabled()");
  }
  return Boolean((read as () => unknown).call(flags));
}

describe("flags.dashboardEnabled", () => {
  test(
    "is off when neither switch is set",
    { skip: FLAGS_PENDING },
    async () => {
      await withFlags(
        { OPENAI_OAUTH_PATCHES: undefined, OPENAI_OAUTH_DASHBOARD: undefined },
        () => assert.equal(dashboardEnabled(), false),
      );
    },
  );

  test(
    "is off when only the master switch is on",
    { skip: FLAGS_PENDING },
    async () => {
      await withFlags(
        { OPENAI_OAUTH_PATCHES: "1", OPENAI_OAUTH_DASHBOARD: undefined },
        () => assert.equal(dashboardEnabled(), false),
      );
    },
  );

  test(
    "is off when only OPENAI_OAUTH_DASHBOARD=1 is set",
    { skip: FLAGS_PENDING },
    async () => {
      await withFlags(
        { OPENAI_OAUTH_PATCHES: undefined, OPENAI_OAUTH_DASHBOARD: "1" },
        () => assert.equal(dashboardEnabled(), false),
      );
    },
  );

  test(
    "is on only when both switches are the exact raw 1",
    { skip: FLAGS_PENDING },
    async () => {
      await withFlags(
        { OPENAI_OAUTH_PATCHES: "1", OPENAI_OAUTH_DASHBOARD: "1" },
        () =>
          assert.equal(
            dashboardEnabled(),
            true,
            'OPENAI_OAUTH_PATCHES=1 and OPENAI_OAUTH_DASHBOARD=1 must enable the dashboard',
          ),
      );
    },
  );

  test(
    "is off for 0, false, true and noncanonical dashboard values",
    { skip: FLAGS_PENDING },
    async () => {
      for (const value of [
        "0",
        "false",
        " FALSE ",
        "",
        "yes",
        "on",
        "true",
        " TRUE ",
        "True",
        " 1",
        "1 ",
        "01",
        "1\n",
      ]) {
        await withFlags(
          { OPENAI_OAUTH_PATCHES: "1", OPENAI_OAUTH_DASHBOARD: value },
          () =>
            assert.equal(
              dashboardEnabled(),
              false,
              `OPENAI_OAUTH_DASHBOARD=${JSON.stringify(value)} must keep the dashboard off`,
            ),
        );
      }
    },
  );

  test(
    "is off when the master switch is not the exact raw 1",
    { skip: FLAGS_PENDING },
    async () => {
      for (const value of [
        "0",
        "false",
        "",
        "true",
        " TRUE ",
        "True",
        " 1",
        "1 ",
        "01",
        "1\n",
      ]) {
        await withFlags(
          { OPENAI_OAUTH_PATCHES: value, OPENAI_OAUTH_DASHBOARD: "1" },
          () =>
            assert.equal(
              dashboardEnabled(),
              false,
              `OPENAI_OAUTH_PATCHES=${JSON.stringify(value)} must keep the dashboard off`,
            ),
        );
      }
    },
  );
});

/* ------------------------------------------------------------------ */
/* control harness                                                     */
/* ------------------------------------------------------------------ */

type Calls = { view: number; switch: unknown[] };

type SwitchReply = { outcome: string; recovery: string };

const VIEW_PAYLOAD = Object.freeze({
  data: { marker: "view-1", active: 2 },
  profiles: [
    { number: 1, label: "#1", selectable: true },
    { number: 2, label: "#2", selectable: true },
  ],
  history: [],
  revision: "rev-1",
  recoverable: false,
});

const LAUNCHER = "dashboard-launch.html";
const LAUNCH_URL = /http:\/\/127\.0\.0\.1:(\d+)\/#([A-Za-z0-9_-]{43})/;

function newCalls(): Calls {
  return { view: 0, switch: [] };
}

function fakeHost(
  calls: Calls,
  reply: SwitchReply = { outcome: "activated", recovery: "scheduled" },
): {
  view: () => Promise<unknown>;
  switch: (request: unknown) => Promise<SwitchReply>;
} {
  return {
    async view() {
      calls.view += 1;
      return VIEW_PAYLOAD;
    },
    async switch(request: unknown) {
      calls.switch.push(request);
      return reply;
    },
  };
}

type StartDashboard = (
  host: unknown,
  directory: string,
  signal: AbortSignal,
) => Promise<unknown>;

async function loadStartDashboard(): Promise<StartDashboard> {
  const loaded = (await import(pathToFileURL(CONTROL_PATH).href)) as Record<
    string,
    unknown
  >;
  const candidate = loaded.startDashboard;
  if (typeof candidate !== "function") {
    throw new Error("dashboard-control.ts does not export startDashboard()");
  }
  return candidate as StartDashboard;
}

/** The private launcher is the only way to learn the port and the capability. */
function readLauncher(directory: string): {
  html: string;
  origin: string;
  launchToken: string;
} {
  const file = join(directory, LAUNCHER);
  assert.equal(
    existsSync(file),
    true,
    `${LAUNCHER} must exist in the private directory`,
  );
  const html = readFileSync(file, "utf8");
  const match = LAUNCH_URL.exec(html);
  assert.ok(
    match,
    `launcher must carry http://127.0.0.1:<port>/#<capability>, got: ${html.slice(0, 200)}`,
  );
  return {
    html,
    origin: `http://127.0.0.1:${match[1]}`,
    launchToken: match[2],
  };
}

/**
 * The same "private storage" guarantee on both platforms, expressed with the
 * primitives each one actually has.
 *
 * On POSIX the mode is the guarantee: the launcher is exactly `0o600` and its
 * directory exactly `0o700`, and a looser or different mode is a failure. Win32
 * has no POSIX mode and no uid — every file reports `0o666` — so there the
 * guarantee is the identity of the path itself: the launcher must be a regular
 * file with exactly one link that is not a link or junction, and its directory
 * must be a real directory that is not a link or junction. Both branches assert
 * and both can fail; neither is a skip and neither accepts a different object.
 */
function assertPrivateLauncher(directory: string, label: string): void {
  const file = join(directory, LAUNCHER);
  if (process.platform === "win32") {
    const stats = lstatSync(file);
    assert.equal(
      stats.isSymbolicLink(),
      false,
      `${label}: the launcher must not be a link or a junction`,
    );
    assert.equal(
      stats.isFile(),
      true,
      `${label}: the launcher must be a regular file`,
    );
    assert.equal(
      stats.nlink,
      1,
      `${label}: the launcher must have exactly one link`,
    );
    return;
  }
  assert.equal(statSync(file).mode & 0o777, 0o600, label);
}

/** Directory half of `assertPrivateLauncher`. */
function assertPrivateDirectory(directory: string, label: string): void {
  if (process.platform === "win32") {
    const stats = lstatSync(directory);
    assert.equal(
      stats.isSymbolicLink(),
      false,
      `${label}: the directory must not be a link or a junction`,
    );
    assert.equal(
      stats.isDirectory(),
      true,
      `${label}: the directory must be a real directory`,
    );
    return;
  }
  assert.equal(statSync(directory).mode & 0o777, 0o700, label);
}

type RawResponse = Readonly<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}>;

type SendOptions = Readonly<{
  method?: string;
  path?: string;
  headers?: Record<string, string | number>;
  body?: string | Buffer;
}>;

function send(origin: string, options: SendOptions = {}): Promise<RawResponse> {
  const url = new URL(options.path ?? "/", origin);
  return new Promise<RawResponse>((resolve, reject) => {
    const headers: Record<string, string | number> = { ...options.headers };
    if (options.body !== undefined) {
      const hasType = Object.keys(headers).some(
        (key) => key.toLowerCase() === "content-type",
      );
      if (!hasType) headers["content-type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(options.body);
    }
    const request = http.request(
      {
        host: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? "GET",
        headers,
        agent: false,
        timeout: 3_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("timeout", () =>
      request.destroy(new Error("control request timed out")),
    );
    request.on("error", reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

/** Same as `send`, but a destroyed socket is a result rather than a throw. */
async function sendSafely(
  origin: string,
  options: SendOptions = {},
): Promise<{ status?: number; error?: Error }> {
  try {
    return { status: (await send(origin, options)).status };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/** Exact loopback Origin and Host for the bound port. */
function trustedHeaders(origin: string): Record<string, string> {
  return { Origin: origin, Host: new URL(origin).host };
}

/** Exchange the reusable launch capability for a session bearer. */
async function bootstrap(
  directory: string,
): Promise<{ origin: string; token: string }> {
  const { origin, launchToken } = readLauncher(directory);
  const response = await send(origin, {
    method: "POST",
    path: "/bootstrap",
    headers: {
      ...trustedHeaders(origin),
      Authorization: `Bearer ${launchToken}`,
    },
    body: "{}",
  });
  assert.equal(
    response.status,
    200,
    `bootstrap failed: ${response.status} ${response.body}`,
  );
  const body = JSON.parse(response.body) as { token?: unknown };
  assert.equal(typeof body.token, "string", "bootstrap must return { token }");
  assert.match(
    body.token as string,
    /^[A-Za-z0-9_-]{43}$/,
    "session token must be 256 bits of base64url",
  );
  return { origin, token: body.token as string };
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

type Flow = Readonly<{ directory: string; origin: string; calls: Calls }>;

/**
 * The private-storage opt-in of `paths.ts`, which only win32 consults. On a
 * POSIX platform the key is explicitly deleted instead, so those fixtures keep
 * proving that a machine flag cannot substitute for the platform.
 */
const PRIVATE_STORAGE: Readonly<Record<string, string | undefined>> =
  process.platform === "win32"
    ? { OPENAI_OAUTH_WIN32_STORAGE: "1" }
    : { OPENAI_OAUTH_WIN32_STORAGE: undefined };

/**
 * Both switches on, the only state in which the surface may exist, plus the
 * win32 storage opt-in: these fixtures need a launcher written to disk, and
 * without it `startDashboard` refuses with `Dashboard private storage
 * unsupported` before it reaches any of the behaviour under test.
 */
const OPT_IN = {
  ...PRIVATE_STORAGE,
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_DASHBOARD: "1",
} as const;

/** Start one dashboard in a temporary directory, then always tear it down. */
async function withDashboard(
  run: (flow: Flow) => Promise<void>,
  reply?: SwitchReply,
  makeHost: (calls: Calls) => unknown = (calls) => fakeHost(calls, reply),
): Promise<void> {
  await withFlags(OPT_IN, async () => {
    const startDashboard = await loadStartDashboard();
    const directory = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
    const calls = newCalls();
    const controller = new AbortController();
    let handle: unknown;
    try {
      handle = await startDashboard(makeHost(calls), directory, controller.signal);
      const { origin } = readLauncher(directory);
      await run({ directory, origin, calls });
    } finally {
      try {
        const close = (handle as { close?: unknown } | undefined)?.close;
        if (typeof close === "function") {
          await (close as () => Promise<void>).call(handle);
        }
      } catch {
        /* cleanup must never mask the assertion */
      }
      controller.abort();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

/* ------------------------------------------------------------------ */
/* private launcher                                                    */
/* ------------------------------------------------------------------ */

describe("private launcher", () => {
  test(
    "writes an owner-only launcher into the private directory",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory }) => {
        assert.deepEqual(
          readdirSync(directory),
          [LAUNCHER],
          "only the launcher may be written",
        );
        assertPrivateLauncher(directory, "the launcher must stay owner-only");
        assertPrivateDirectory(directory, "the directory must stay owner-only");
      });
    },
  );

  test(
    "refuses a linked or junctioned directory in place of the private one",
    { skip: CONTROL_PENDING },
    async () => {
      // The win32 equivalent of the POSIX "unsafe permissions" refusal: win32
      // reports `0o666` for everything and cannot pass `O_NOFOLLOW`, so the
      // private directory is only safe if the path itself is a real directory
      // and not a link, junction or other reparse point. One refusal, two
      // primitives: a junction on win32 and a plain symlink elsewhere.
      await withFlags(OPT_IN, async () => {
        const startDashboard = await loadStartDashboard();
        const root = mkdtempSync(join(tmpdir(), "gpt-rotation-control-link-"));
        const outside = join(root, "outside");
        const linked = join(root, "control");
        mkdirSync(outside);
        symlinkSync(
          outside,
          linked,
          process.platform === "win32" ? "junction" : "dir",
        );
        const controller = new AbortController();
        try {
          await assert.rejects(
            () => startDashboard(fakeHost(newCalls()), linked, controller.signal),
            /Unsafe dashboard directory/,
            "a private directory reached through a link must be refused",
          );
          assert.deepEqual(
            readdirSync(outside),
            [],
            "nothing may be written through the link",
          );
        } finally {
          controller.abort();
          rmSync(root, { recursive: true, force: true });
        }
      });
    },
  );

  test(
    "refuses a second hard link to the launcher and never writes through it",
    { skip: CONTROL_PENDING },
    async () => {
      // An extra hard link is the leaking path on both platforms: POSIX rejects
      // it by `nlink !== 1` and by mode, win32 by `nlink !== 1` alone. Either
      // way the surface must stop instead of rewriting the shared target.
      await withFlags(OPT_IN, async () => {
        const startDashboard = await loadStartDashboard();
        const root = mkdtempSync(join(tmpdir(), "gpt-rotation-control-link-"));
        const directory = join(root, "control");
        const shared = join(root, "shared-launcher");
        const planted = "<!doctype html><title>shared</title>";
        mkdirSync(directory, { mode: 0o700 });
        writeFileSync(shared, planted);
        linkSync(shared, join(directory, LAUNCHER));
        const controller = new AbortController();
        try {
          await assert.rejects(
            () => startDashboard(fakeHost(newCalls()), directory, controller.signal),
            /Dashboard launcher unavailable/,
            "a multiply linked launcher must stop the surface",
          );
          assert.equal(
            readFileSync(shared, "utf8"),
            planted,
            "the second link's target must not be overwritten",
          );
          assert.equal(
            readFileSync(join(directory, LAUNCHER), "utf8"),
            planted,
            "the launcher name must keep the planted bytes, not adopt a capability",
          );
          assert.equal(
            existsSync(join(directory, ".dashboard-launch.html.lock")),
            false,
            "a refused start must leave no lock behind",
          );
        } finally {
          controller.abort();
          rmSync(root, { recursive: true, force: true });
        }
      });
    },
  );

  test(
    "refuses a second hard link to the launcher lock",
    { skip: CONTROL_PENDING },
    async () => {
      // The lock is the one file whose safety is checked by its own rule, so it
      // gets its own extra-link case: a shared lock must not be written either.
      await withFlags(OPT_IN, async () => {
        const startDashboard = await loadStartDashboard();
        const root = mkdtempSync(join(tmpdir(), "gpt-rotation-control-link-"));
        const directory = join(root, "control");
        const shared = join(root, "shared-lock");
        const planted = `${process.pid}\n${"a".repeat(32)}\n`;
        mkdirSync(directory, { mode: 0o700 });
        writeFileSync(shared, planted);
        linkSync(shared, join(directory, ".dashboard-launch.html.lock"));
        const controller = new AbortController();
        try {
          await assert.rejects(
            () => startDashboard(fakeHost(newCalls()), directory, controller.signal),
            /Dashboard launcher unavailable/,
            "a multiply linked launcher lock must stop the surface",
          );
          assert.equal(
            readFileSync(shared, "utf8"),
            planted,
            "the shared lock target must not be rewritten",
          );
          assert.equal(
            existsSync(join(directory, LAUNCHER)),
            false,
            "no launcher may be written while the lock is unsafe",
          );
        } finally {
          controller.abort();
          rmSync(root, { recursive: true, force: true });
        }
      });
    },
  );

  test(
    "points at the bound loopback origin and the /# launch route",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin }) => {
        const { html, launchToken } = readLauncher(directory);
        assert.ok(
          html.includes(`${origin}/#${launchToken}`),
          "launcher must target the live origin and carry the capability in the fragment",
        );
        assert.match(html, /^<!doctype html>/i);
        assert.ok(html.includes('content="0;url='), "launcher must navigate");
      });
    },
  );

  test(
    "binds a random ephemeral port per start",
    { skip: CONTROL_PENDING },
    async () => {
      await withFlags(OPT_IN, async () => {
        const startDashboard = await loadStartDashboard();
        const first = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
        const second = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
        const controllers = [new AbortController(), new AbortController()];
        const handles: unknown[] = [];
        try {
          handles.push(
            await startDashboard(fakeHost(newCalls()), first, controllers[0].signal),
          );
          handles.push(
            await startDashboard(fakeHost(newCalls()), second, controllers[1].signal),
          );
          const left = readLauncher(first).origin;
          const right = readLauncher(second).origin;
          assert.notEqual(left, right, "each start must bind its own port");
          for (const origin of [left, right]) {
            const url = new URL(origin);
            const port = Number(url.port);
            assert.equal(url.hostname, "127.0.0.1");
            assert.ok(
              Number.isSafeInteger(port) && port >= 1024,
              `ephemeral port expected, got ${port}`,
            );
          }
        } finally {
          for (const handle of handles) {
            const close = (handle as { close?: unknown }).close;
            if (typeof close === "function") {
              await (close as () => Promise<void>).call(handle);
            }
          }
          for (const controller of controllers) controller.abort();
          rmSync(first, { recursive: true, force: true });
          rmSync(second, { recursive: true, force: true });
        }
      });
    },
  );

  test(
    "carries no external origin, email or credential id",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin }) => {
        const { html, launchToken } = readLauncher(directory);
        const hosts = [...html.matchAll(/https?:\/\/([^/"'\s]+)/g)].map(
          (match) => match[1],
        );
        assert.ok(hosts.length > 0, "the launcher must link its own origin");
        for (const host of hosts) {
          assert.equal(host, new URL(origin).host, `off-loopback target: ${host}`);
        }
        assert.doesNotMatch(
          html,
          /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
          "no email address",
        );
        assert.doesNotMatch(html, /\b(?:sk|sess|eyJ)[-_A-Za-z0-9]{16,}/, "no provider token");
        assert.deepEqual(
          [...new Set(html.match(/[A-Za-z0-9_-]{43}/g) ?? [])],
          [launchToken],
          "exactly one launch capability may appear",
        );
      });
    },
  );
});

/* ------------------------------------------------------------------ */
/* lifecycle                                                           */
/* ------------------------------------------------------------------ */

describe("dashboard control lifecycle", () => {
  test(
    "does not touch the host before a request",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ calls }) => {
        assert.equal(calls.view, 0, "no view before a request");
        assert.deepEqual(calls.switch, [], "no switch before a request");
      });
    },
  );

  test(
    "closes the listener and neutralizes the launcher on abort",
    { skip: CONTROL_PENDING },
    async () => {
      await withFlags(OPT_IN, async () => {
        const startDashboard = await loadStartDashboard();
        const directory = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
        const controller = new AbortController();
        try {
          const handle = await startDashboard(
            fakeHost(newCalls()),
            directory,
            controller.signal,
          );
          const { origin, launchToken } = readLauncher(directory);
          assert.equal(
            (await send(origin, { method: "GET", path: "/" })).status,
            200,
          );
          controller.abort();
          const close = (handle as { close?: unknown }).close;
          if (typeof close === "function") {
            await (close as () => Promise<void>).call(handle);
          }

          let reachable = true;
          for (let attempt = 0; attempt < 20 && reachable; attempt += 1) {
            reachable =
              (await sendSafely(origin, { method: "GET", path: "/" })).status !==
              undefined;
            if (reachable) await new Promise((resolve) => setTimeout(resolve, 50));
          }
          assert.equal(reachable, false, "the listener must be closed after abort");

          const file = join(directory, LAUNCHER);
          assert.equal(
            existsSync(file),
            true,
            "the launcher file must stay on disk so the bookmark keeps working",
          );
          const stopped = readFileSync(file, "utf8");
          assert.equal(
            LAUNCH_URL.test(stopped),
            false,
            "the stopped launcher must carry no capability",
          );
          assert.equal(
            stopped.includes('content="0;url='),
            false,
            "the stopped launcher must not redirect anywhere",
          );
          assert.match(
            stopped,
            /Panel stopped/,
            "the stopped launcher must say the panel stopped",
          );
          assert.match(
            stopped,
            /Панель остановлена/,
            "the stopped launcher must say it in Russian too",
          );
          assert.deepEqual(
            [...new Set(stopped.match(/[A-Za-z0-9_-]{43}/g) ?? [])],
            [],
            "the stopped launcher must carry no token of any kind",
          );
          assert.equal(
            stopped.includes(launchToken),
            false,
            "the dead process token must not survive on disk",
          );
          assertPrivateLauncher(
            directory,
            "the neutralized launcher must stay owner-only",
          );
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      });
    },
  );

  test(
    "rejects a pre-aborted signal without writing a launcher",
    { skip: CONTROL_PENDING },
    async () => {
      await withFlags(OPT_IN, async () => {
        const startDashboard = await loadStartDashboard();
        const directory = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
        const controller = new AbortController();
        controller.abort();
        try {
          await assert.rejects(() =>
            startDashboard(fakeHost(newCalls()), directory, controller.signal),
          );
          assert.deepEqual(
            readdirSync(directory),
            [],
            "nothing may be written when already aborted",
          );
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      });
    },
  );

  test(
    "does not listen when the dashboard opt-in is off",
    { skip: CONTROL_PENDING },
    async () => {
      const startDashboard = await loadStartDashboard();
      for (const values of [
        { OPENAI_OAUTH_PATCHES: undefined, OPENAI_OAUTH_DASHBOARD: undefined },
        { OPENAI_OAUTH_PATCHES: "1", OPENAI_OAUTH_DASHBOARD: "0" },
        { OPENAI_OAUTH_PATCHES: "0", OPENAI_OAUTH_DASHBOARD: "1" },
        { OPENAI_OAUTH_PATCHES: "1", OPENAI_OAUTH_DASHBOARD: "true" },
        { OPENAI_OAUTH_PATCHES: "true", OPENAI_OAUTH_DASHBOARD: "1" },
        { OPENAI_OAUTH_PATCHES: " 1", OPENAI_OAUTH_DASHBOARD: "1" },
        { OPENAI_OAUTH_PATCHES: "1", OPENAI_OAUTH_DASHBOARD: "1 " },
      ]) {
        await withFlags(values, async () => {
          const directory = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
          const controller = new AbortController();
          try {
            await assert.rejects(
              () => startDashboard(fakeHost(newCalls()), directory, controller.signal),
              /disabled/i,
              `flags ${JSON.stringify(values)} must keep the control off`,
            );
            assert.deepEqual(
              readdirSync(directory),
              [],
              "no launcher may be written without the opt-in",
            );
          } finally {
            controller.abort();
            rmSync(directory, { recursive: true, force: true });
          }
        });
      }
    },
  );
});

/* ------------------------------------------------------------------ */
/* persistent listener and successful-view renewal                     */
/* ------------------------------------------------------------------ */

/**
 * Idleness ends a session, never the listener or the launcher: only plugin
 * disposal or server close stops the loopback surface, and the private
 * launcher is written once per server start with one reusable capability. A
 * launcher reopened after fifteen quiet minutes therefore still yields a
 * session. A visible, successful `/view` is the only read that renews its own
 * session; a failed view, a view that completes after expiry and a revoked
 * session renew nothing. `Date.now` is frozen per case so the fifteen minute
 * idle window advances without sleeps, while real timers keep the loopback
 * round trips working.
 */
const IDLE_WINDOW_MS = 15 * 60_000;
const RENEWAL_SPAN_MS = 30 * 60_000;

type Deferred = Readonly<{ promise: Promise<void>; resolve: () => void }>;

/** One externally resolved signal, used to hold a host view open. */
function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A host whose `/view` is scripted; its switch still records activation. */
function hostWithView(
  calls: Calls,
  view: () => Promise<unknown>,
): { view: () => Promise<unknown>; switch: (request: unknown) => Promise<SwitchReply> } {
  return {
    async view() {
      calls.view += 1;
      return view();
    },
    async switch(request: unknown) {
      calls.switch.push(request);
      return { outcome: "activated", recovery: "scheduled" };
    },
  };
}

type VanishingCall = Readonly<{
  response: Promise<{ status?: number; error?: Error }>;
  disconnected: Promise<void>;
  disconnect: () => void;
}>;

/**
 * Open an authenticated `POST /view` and keep its socket, so the caller can
 * vanish while the host is still working. `response` settles with the server's
 * status when a reply arrives and with the transport error when none can.
 */
function openVanishingView(origin: string, token: string): VanishingCall {
  const url = new URL("/view", origin);
  const payload = Buffer.from("{}", "utf8");
  let request!: http.ClientRequest;
  let markDisconnected: () => void = () => {};
  const disconnected = new Promise<void>((resolve) => {
    markDisconnected = resolve;
  });
  const response = new Promise<{ status?: number; error?: Error }>((resolve) => {
    request = http.request(
      {
        host: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: "POST",
        headers: {
          ...trustedHeaders(origin),
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "Content-Length": String(payload.length),
        },
        agent: false,
        timeout: 3_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
        res.on("error", (error: Error) => resolve({ error }));
      },
    );
    request.on("timeout", () =>
      request.destroy(new Error("vanishing view timed out")),
    );
    request.on("error", (error: Error) => resolve({ error }));
    request.on("close", () => {
      markDisconnected();
      resolve({ error: new Error("the caller's socket closed") });
    });
    request.end(payload);
  });
  return {
    response,
    disconnected,
    disconnect(): void {
      request.destroy();
    },
  };
}

describe("dashboard control persistence and renewal", () => {
  test(
    "keeps one reusable launcher usable after fifteen idle minutes",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin }, clock) => {
        assert.equal(
          (await send(origin, { method: "GET", path: "/" })).status,
          200,
          "the shell must be served before the idle window",
        );
        const first = readLauncher(directory);
        assertPrivateLauncher(directory, "the launcher must stay owner-only");

        clock.advance(IDLE_WINDOW_MS + 1);

        assert.equal(
          (await send(origin, { method: "GET", path: "/" })).status,
          200,
          "fifteen idle minutes must not close the listener",
        );
        assert.equal(
          existsSync(join(directory, LAUNCHER)),
          true,
          "the launcher must survive idleness",
        );
        const after = readLauncher(directory);
        assert.equal(
          after.launchToken,
          first.launchToken,
          "idleness must not rewrite the reusable capability",
        );
        assert.equal(after.html, first.html, "the launcher file must be unchanged");
        assertPrivateLauncher(directory, "the launcher must stay owner-only");

        const reopened = await attemptBootstrap(origin, first.launchToken);
        assert.equal(
          reopened.status,
          200,
          "the same launcher capability must work after fifteen idle minutes",
        );
        assert.equal(
          typeof reopened.token,
          "string",
          "the reopened bookmark must yield a session",
        );

        const fresh = await openSession(directory);
        await assertSessionStatus(
          origin,
          "the session opened from the same launcher",
          fresh.token,
          200,
        );
      });
    },
  );

  test(
    "serves a fresh session after an abandoned session expires",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin }, clock) => {
        const abandoned = await openSession(directory);
        const launch = readLauncher(directory);
        clock.advance(IDLE_WINDOW_MS + 1);

        await assertSessionStatus(
          origin,
          "the abandoned session",
          abandoned.token,
          403,
        );
        assert.equal(
          (await send(origin, { method: "GET", path: "/" })).status,
          200,
          "an expired session must not take the listener with it",
        );

        assert.equal(
          readLauncher(directory).launchToken,
          launch.launchToken,
          "an expired session must not rewrite the launcher",
        );
        assert.equal(
          (await attemptBootstrap(origin, launch.launchToken)).status,
          200,
          "the same launcher must reopen the dashboard after expiry",
        );

        const fresh = await openSession(directory);
        await assertSessionStatus(origin, "the fresh session", fresh.token, 200);
        await assertSessionStatus(
          origin,
          "the abandoned session after reopening",
          abandoned.token,
          403,
        );
      });
    },
  );

  test(
    "renews a visible session across thirty minutes of successful views",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin }, clock) => {
        const session = await openSession(directory);

        clock.advance(14 * 60_000);
        await assertSessionStatus(
          origin,
          "the session after fourteen minutes",
          session.token,
          200,
        );
        clock.advance(14 * 60_000);
        await assertSessionStatus(
          origin,
          "the session after twenty-eight minutes",
          session.token,
          200,
        );
        clock.advance(RENEWAL_SPAN_MS - 28 * 60_000);
        await assertSessionStatus(
          origin,
          "the session at thirty minutes",
          session.token,
          200,
        );

        clock.advance(IDLE_WINDOW_MS + 1);
        await assertSessionStatus(
          origin,
          "the session after a full idle window without a view",
          session.token,
          403,
        );
      });
    },
  );

  test(
    "does not renew a session when the view fails",
    { skip: CONTROL_PENDING },
    async () => {
      let remainingFailures = 1;
      const failing = (calls: Calls) =>
        hostWithView(calls, async () => {
          if (remainingFailures > 0) {
            remainingFailures -= 1;
            throw new Error("host view failed");
          }
          return VIEW_PAYLOAD;
        });
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }, clock) => {
          const session = await openSession(directory);

          clock.advance(IDLE_WINDOW_MS - 1);
          assert.equal(
            await viewStatus(origin, session.token),
            503,
            "a failed host view must answer 503",
          );
          assert.equal(calls.view, 1, "the failing view must reach the host");

          clock.advance(2_000);
          await assertSessionStatus(
            origin,
            "the session after a failed view",
            session.token,
            403,
          );
        },
        failing,
      );
    },
  );

  test(
    "does not renew a view that completes after the session expires",
    { skip: CONTROL_PENDING },
    async () => {
      const entered = deferred();
      const release = deferred();
      const slow = (calls: Calls) =>
        hostWithView(calls, async () => {
          entered.resolve();
          await release.promise;
          return VIEW_PAYLOAD;
        });
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }, clock) => {
          const session = await openSession(directory);
          const pending = send(origin, {
            method: "POST",
            path: "/view",
            headers: {
              ...trustedHeaders(origin),
              Authorization: `Bearer ${session.token}`,
            },
            body: "{}",
          });

          await entered.promise;
          clock.advance(IDLE_WINDOW_MS + 1);
          release.resolve();

          assert.equal(
            (await pending).status,
            403,
            "a view that completes after expiry must be refused",
          );
          assert.equal(calls.view, 1, "the late view must reach the host");
          await assertSessionStatus(
            origin,
            "the expired session after a late view",
            session.token,
            403,
          );
        },
        slow,
      );
    },
  );

  test(
    "does not renew a view whose caller disconnects while the host is awaited",
    { skip: CONTROL_PENDING },
    async () => {
      const entered = deferred();
      const release = deferred();
      const slow = (calls: Calls) =>
        hostWithView(calls, async () => {
          entered.resolve();
          await release.promise;
          return VIEW_PAYLOAD;
        });
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }, clock) => {
          const session = await openSession(directory);

          /* One second short of the idle window: the session is still live. */
          clock.advance(IDLE_WINDOW_MS - 1_000);
          const caller = openVanishingView(origin, session.token);
          await entered.promise;

          caller.disconnect();
          await caller.disconnected;
          /* A closed caller reaches the server through the socket, not a reply. */
          await yieldToServer(8);

          release.resolve();
          await caller.response;
          /* Let the handler finish its post-await work before time moves on. */
          await yieldToServer(3);

          clock.advance(1_001);
          /*
           * The view was never delivered, so it renewed nothing: the session
           * keeps the expiry it had and dies one millisecond past the window.
           */
          await assertSessionStatus(
            origin,
            "the session whose only view lost its caller",
            session.token,
            403,
          );
          assert.equal(
            calls.view,
            1,
            "the doomed view must still reach the host before the disconnect",
          );
        },
        slow,
      );
    },
  );

  test(
    "denies a view whose session is revoked while the host is awaited",
    { skip: CONTROL_PENDING },
    async () => {
      const entered = deferred();
      const release = deferred();
      const slow = (calls: Calls) =>
        hostWithView(calls, async () => {
          entered.resolve();
          await release.promise;
          return VIEW_PAYLOAD;
        });
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const first = await openSession(directory);
          const second = await openSession(directory);
          const third = await openSession(directory);
          const fourth = await openSession(directory);
          const pending = send(origin, {
            method: "POST",
            path: "/view",
            headers: {
              ...trustedHeaders(origin),
              Authorization: `Bearer ${first.token}`,
            },
            body: "{}",
          });

          await entered.promise;
          /*
           * Frozen time ties all four `lastSeen` values, so the fifth exchange
           * replaces the earliest inserted session: exactly the one whose view
           * is waiting on the host.
           */
          const fifth = await openSession(directory);
          release.resolve();

          assert.equal(
            (await pending).status,
            403,
            "a view revoked during the host await must be refused",
          );
          assert.equal(calls.view, 1, "the revoked view must reach the host");
          await assertSessionStatus(origin, "the revoked session", first.token, 403);
          await assertSessionStatus(origin, "the second session", second.token, 200);
          await assertSessionStatus(origin, "the third session", third.token, 200);
          await assertSessionStatus(origin, "the fourth session", fourth.token, 200);
          await assertSessionStatus(origin, "the fifth session", fifth.token, 200);
        },
        slow,
      );
    },
  );
});

/* ------------------------------------------------------------------ */
/* HTTP contract                                                       */
/* ------------------------------------------------------------------ */

describe("dashboard control transport", () => {
  test(
    "serves the shell on GET / and rejects other methods",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ origin, calls }) => {
        const shell = await send(origin, { method: "GET", path: "/" });
        assert.equal(shell.status, 200);
        assert.match(String(shell.headers["content-type"]), /text\/html/);
        assert.equal(shell.headers["cache-control"], "no-store");
        assert.equal(calls.view, 0);

        for (const method of ["GET", "PUT", "DELETE"]) {
          const path = method === "GET" ? "/view" : "/switch";
          const response = await send(origin, { method, path });
          assert.equal(response.status, 405, `${method} ${path} must not be served`);
        }
        assert.deepEqual(calls.switch, []);
      });
    },
  );

  test(
    "rejects a missing Origin on POST",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ origin, calls }) => {
        const response = await send(origin, {
          method: "POST",
          path: "/bootstrap",
          headers: { Host: new URL(origin).host },
          body: "{}",
        });
        assert.equal(response.status, 403);
        assert.equal(calls.view, 0);
        assert.deepEqual(calls.switch, []);
      });
    },
  );

  test(
    "rejects a foreign Origin",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        const port = Number(new URL(origin).port);
        for (const candidate of [
          `http://localhost:${port}`,
          `https://127.0.0.1:${port}`,
          `http://127.0.0.1:${port + 1}`,
          "null",
          "https://evil.example",
        ]) {
          const response = await send(origin, {
            method: "POST",
            path: "/switch",
            headers: {
              Origin: candidate,
              Host: new URL(origin).host,
              Authorization: `Bearer ${token}`,
            },
            body: jsonBody({ target: 3, revision: "r1", resume: false }),
          });
          assert.equal(response.status, 403, `Origin ${candidate} must be refused`);
        }
        assert.deepEqual(calls.switch, [], "a foreign origin must never mutate");
      });
    },
  );

  test(
    "rejects a mismatched Host",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        const port = Number(new URL(origin).port);
        for (const host of [
          "evil.example",
          `127.0.0.1:${port + 1}`,
          `localhost:${port}`,
        ]) {
          const response = await send(origin, {
            method: "POST",
            path: "/switch",
            headers: { Origin: origin, Host: host, Authorization: `Bearer ${token}` },
            body: jsonBody({ target: 3, revision: "r1", resume: false }),
          });
          assert.equal(response.status, 403, `Host ${host} must be refused`);
        }
        assert.deepEqual(calls.switch, []);
      });
    },
  );

  test(
    "rejects a missing or unknown bearer token",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        const attempts: Array<Record<string, string>> = [
          { ...trustedHeaders(origin) },
          { ...trustedHeaders(origin), Authorization: "Bearer" },
          { ...trustedHeaders(origin), Authorization: "Basic abc" },
          { ...trustedHeaders(origin), Authorization: `Bearer ${token}x` },
          { ...trustedHeaders(origin), Authorization: `Bearer ${token.slice(0, -1)}z` },
          { ...trustedHeaders(origin), Authorization: `Bearer ${"0".repeat(43)}` },
        ];
        for (const headers of attempts) {
          for (const path of ["/view", "/switch"]) {
            const response = await send(origin, {
              method: "POST",
              path,
              headers,
              body:
                path === "/view"
                  ? "{}"
                  : jsonBody({ target: 3, revision: "r1", resume: false }),
            });
            assert.equal(response.status, 403, `${path} with ${JSON.stringify(headers)}`);
          }
        }
        assert.deepEqual(calls.switch, [], "an unauthenticated switch must never mutate");
        assert.equal(calls.view, 0);
      });
    },
  );

  test(
    "issues a session token from /bootstrap",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory }) => {
        const before = readLauncher(directory);
        const { token } = await bootstrap(directory);
        assert.notEqual(token, before.launchToken, "the session token must differ from the capability");
        const after = readLauncher(directory);
        assert.equal(
          after.launchToken,
          before.launchToken,
          "the exchange must not rewrite the launcher",
        );
        assert.equal(
          after.html,
          before.html,
          "the launcher file must stay byte-for-byte unchanged",
        );
      });
    },
  );

  test(
    "accepts the same launcher capability repeatedly, including after sixty seconds",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin }, clock) => {
        const { launchToken } = readLauncher(directory);

        const first = await attemptBootstrap(origin, launchToken);
        assert.equal(first.status, 200, "the first open must be served");
        clock.advance(61_000);
        const second = await attemptBootstrap(origin, launchToken);
        assert.equal(
          second.status,
          200,
          "the same launcher capability must still work after sixty seconds",
        );
        assert.equal(
          readLauncher(directory).launchToken,
          launchToken,
          "a reuse must not rewrite the capability",
        );
        assert.equal(typeof second.token, "string", "a reuse must yield a session");
        assert.notEqual(
          second.token,
          first.token,
          "each open must yield its own session bearer",
        );

        await assertSessionStatus(origin, "the first session", first.token as string, 200);
        await assertSessionStatus(
          origin,
          "the second session",
          second.token as string,
          200,
        );
      });
    },
  );

  test(
    "regenerates the same launcher path on restart and rejects the old process token",
    { skip: CONTROL_PENDING },
    async () => {
      await withFlags(OPT_IN, async () => {
        const startDashboard = await loadStartDashboard();
        const directory = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
        const controllers = [new AbortController(), new AbortController()];
        const handles: unknown[] = [];
        try {
          handles.push(
            await startDashboard(
              fakeHost(newCalls()),
              directory,
              controllers[0].signal,
            ),
          );
          const dead = readLauncher(directory);
          const deadSession = await bootstrap(directory);
          await assertSessionStatus(dead.origin, "the pre-restart session", deadSession.token, 200);

          const first = handles[0] as { close: () => Promise<void> };
          await first.close();

          handles.push(
            await startDashboard(
              fakeHost(newCalls()),
              directory,
              controllers[1].signal,
            ),
          );
          const live = readLauncher(directory);
          assert.equal(
            existsSync(join(directory, LAUNCHER)),
            true,
            "the launcher must be regenerated at the same fixed path",
          );
          assert.deepEqual(
            readdirSync(directory),
            [LAUNCHER],
            "a restart must leave exactly the launcher behind",
          );
          assert.notEqual(
            live.launchToken,
            dead.launchToken,
            "startup must regenerate the launch capability",
          );
          assert.equal(
            live.html.includes(dead.launchToken),
            false,
            "the old process token must not survive in the regenerated launcher",
          );
          assert.equal(
            (await send(live.origin, { method: "GET", path: "/" })).status,
            200,
            "the reopened bookmark must reach the new shell",
          );

          const oldLaunch = await attemptBootstrap(live.origin, dead.launchToken);
          assert.equal(
            oldLaunch.status,
            403,
            "the old process launch token must be rejected",
          );
          await assertSessionStatus(
            live.origin,
            "the session minted before the restart",
            deadSession.token,
            403,
          );

          const reopened = await attemptBootstrap(live.origin, live.launchToken);
          assert.equal(
            reopened.status,
            200,
            "the regenerated launcher must connect after the restart",
          );
          await assertSessionStatus(
            live.origin,
            "the session opened after the restart",
            reopened.token as string,
            200,
          );
        } finally {
          for (const handle of handles) {
            const close = (handle as { close?: unknown }).close;
            if (typeof close === "function") {
              await (close as () => Promise<void>).call(handle);
            }
          }
          for (const controller of controllers) controller.abort();
          rmSync(directory, { recursive: true, force: true });
        }
      });
    },
  );

  /*
   * Overlapping starts in one directory are legal, and the newest start owns
   * the launcher file. Closing the older instance must therefore leave the
   * newer launcher byte-for-byte untouched: a stale close that neutralized the
   * file would destroy the bookmark of a server that is still listening. The
   * owner's own close still neutralizes it.
   */
  test(
    "keeps a newer live launcher when an older dashboard in the same directory closes",
    { skip: CONTROL_PENDING },
    async () => {
      await withFlags(OPT_IN, async () => {
        const startDashboard = await loadStartDashboard();
        const directory = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
        const controllers = [new AbortController(), new AbortController()];
        const handles: unknown[] = [];
        try {
          handles.push(
            await startDashboard(
              fakeHost(newCalls()),
              directory,
              controllers[0].signal,
            ),
          );
          const olderLauncher = readLauncher(directory);

          handles.push(
            await startDashboard(
              fakeHost(newCalls()),
              directory,
              controllers[1].signal,
            ),
          );
          const newerLauncher = readLauncher(directory);
          assert.notEqual(
            newerLauncher.launchToken,
            olderLauncher.launchToken,
            "the newer start must publish its own launch capability",
          );
          assert.notEqual(
            newerLauncher.origin,
            olderLauncher.origin,
            "the newer start must bind its own loopback port",
          );
          const liveHtml = readFileSync(join(directory, LAUNCHER), "utf8");

          await (handles[0] as { close: () => Promise<void> }).close();

          assert.equal(
            readFileSync(join(directory, LAUNCHER), "utf8"),
            liveHtml,
            "closing the older dashboard must not rewrite the newer launcher",
          );
          const surviving = readLauncher(directory);
          assert.equal(
            surviving.launchToken,
            newerLauncher.launchToken,
            "the newer capability must survive the older close",
          );
          assert.equal(
            surviving.origin,
            newerLauncher.origin,
            "the newer origin must survive the older close",
          );
          assertPrivateLauncher(
            directory,
            "the surviving launcher must stay owner-only",
          );

          assert.equal(
            (await send(surviving.origin, { method: "GET", path: "/" })).status,
            200,
            "the surviving launcher must still point at a live listener",
          );
          const opened = await attemptBootstrap(
            surviving.origin,
            surviving.launchToken,
          );
          assert.equal(
            opened.status,
            200,
            "the surviving launcher must still open with its own capability",
          );
          await assertSessionStatus(
            surviving.origin,
            "the session opened from the surviving launcher",
            opened.token as string,
            200,
          );
          assert.equal(
            (await attemptBootstrap(surviving.origin, olderLauncher.launchToken))
              .status,
            403,
            "a closed dashboard capability must not open the live one",
          );

          await (handles[1] as { close: () => Promise<void> }).close();

          const stopped = readFileSync(join(directory, LAUNCHER), "utf8");
          assert.equal(
            LAUNCH_URL.test(stopped),
            false,
            "closing the owning dashboard must neutralize the launcher",
          );
          assert.equal(
            stopped.includes('content="0;url='),
            false,
            "the neutralized launcher must not redirect anywhere",
          );
          assert.match(
            stopped,
            /Panel stopped/,
            "the neutralized launcher must say the panel stopped",
          );
          assert.equal(
            stopped.includes(newerLauncher.launchToken),
            false,
            "the stopped launcher must carry no capability",
          );
        } finally {
          for (const handle of handles) {
            const close = (handle as { close?: unknown }).close;
            if (typeof close === "function") {
              await (close as () => Promise<void>).call(handle);
            }
          }
          for (const controller of controllers) controller.abort();
          rmSync(directory, { recursive: true, force: true });
        }
      });
    },
  );

  test(
    "accepts the session token for more than one request",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        for (const attempt of [1, 2]) {
          const response = await send(origin, {
            method: "POST",
            path: "/view",
            headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
            body: "{}",
          });
          assert.equal(response.status, 200, `session request ${attempt} must be served`);
        }
        assert.equal(calls.view, 2);
      });
    },
  );

  test(
    "rejects a bootstrap body that is not exactly {} without consuming the launcher",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory }) => {
        const { origin, launchToken } = readLauncher(directory);
        for (const body of ["{\"x\":1}", "[]", "null", "{"]) {
          const response = await send(origin, {
            method: "POST",
            path: "/bootstrap",
            headers: {
              ...trustedHeaders(origin),
              Authorization: `Bearer ${launchToken}`,
            },
            body,
          });
          assert.equal(response.status, 400, `body ${body} must be refused`);
        }
        assert.equal(
          (await attemptBootstrap(origin, launchToken)).status,
          200,
          "a refused body must leave the reusable launcher usable",
        );
      });
    },
  );

  test(
    "returns the host view on /view",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        const response = await send(origin, {
          method: "POST",
          path: "/view",
          headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
          body: "{}",
        });
        assert.equal(response.status, 200);
        assert.equal(calls.view, 1);
        const body = JSON.parse(response.body) as {
          data?: { marker?: unknown };
          profiles?: unknown[];
          revision?: unknown;
        };
        assert.equal(body.data?.marker, "view-1", "the host view must reach the caller");
        assert.equal(body.profiles?.length, 2);
        assert.equal(body.revision, "rev-1");
        assert.equal(response.body.includes(token), false, "the view must not echo the session");
      });
    },
  );

  test(
    "rejects a malformed target",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        for (const target of [0, -1, 513, 10_000, 1.5, "1", null, true, 512.0001]) {
          const response = await send(origin, {
            method: "POST",
            path: "/switch",
            headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
            body: jsonBody({ target, revision: "r1", resume: false }),
          });
          assert.equal(
            response.status,
            400,
            `target ${JSON.stringify(target)} must be refused`,
          );
        }
        assert.deepEqual(calls.switch, []);
      });
    },
  );

  test(
    "accepts the 1 and 512 boundaries",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        for (const target of [1, 512]) {
          const response = await send(origin, {
            method: "POST",
            path: "/switch",
            headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
            body: jsonBody({ target, revision: "r1", resume: false }),
          });
          assert.equal(response.status, 200, `target ${target} must be accepted`);
        }
        assert.deepEqual(
          calls.switch.map((entry) => (entry as { target?: unknown }).target),
          [1, 512],
        );
      });
    },
  );

  test(
    "rejects a malformed revision or resume",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        const bodies = [
          { target: 3, revision: undefined, resume: false },
          { target: 3, revision: 7, resume: false },
          { target: 3, revision: "", resume: false },
          { target: 3, revision: "r1", resume: "false" },
          { target: 3, revision: "r1", resume: 0 },
          { target: 3, revision: "r1" },
          { target: 3, revision: "a".repeat(257), resume: false },
        ];
        for (const body of bodies) {
          const response = await send(origin, {
            method: "POST",
            path: "/switch",
            headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
            body: jsonBody(body),
          });
          assert.equal(
            response.status,
            400,
            `body ${JSON.stringify(body).slice(0, 80)} must be refused`,
          );
        }
        assert.deepEqual(calls.switch, []);
      });
    },
  );

  test(
    "rejects extra switch keys",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        for (const body of [
          { target: 3, revision: "r1", resume: false, extra: true },
          { target: 3, revision: "r1", resume: false, target2: 4 },
        ]) {
          const response = await send(origin, {
            method: "POST",
            path: "/switch",
            headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
            body: jsonBody(body),
          });
          assert.equal(response.status, 400);
        }
        assert.deepEqual(calls.switch, []);
      });
    },
  );

  test(
    "rejects malformed JSON",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        for (const body of ["{", "not json", "[]", "null", '"text"']) {
          const response = await send(origin, {
            method: "POST",
            path: "/switch",
            headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
            body,
          });
          assert.equal(response.status, 400, `body ${body} must be refused`);
        }
        assert.deepEqual(calls.switch, []);
      });
    },
  );

  test(
    "rejects a non-JSON content type",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        const response = await send(origin, {
          method: "POST",
          path: "/switch",
          headers: {
            ...trustedHeaders(origin),
            Authorization: `Bearer ${token}`,
            "content-type": "text/plain",
          },
          body: jsonBody({ target: 3, revision: "r1", resume: false }),
        });
        assert.equal(response.status, 400);
        assert.deepEqual(calls.switch, []);
      });
    },
  );

  test(
    "rejects an oversize body",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        const result = await sendSafely(origin, {
          method: "POST",
          path: "/switch",
          headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
          body: jsonBody({ target: 3, revision: "a".repeat(8 * 1024), resume: false }),
        });
        assert.notEqual(result.status, 200, "an oversize body must never be accepted");
        if (result.status !== undefined) assert.equal(result.status, 413);
        assert.deepEqual(calls.switch, [], "an oversize body must never mutate");
      });
    },
  );

  test(
    "forwards one validated switch and returns outcome and recovery",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { token } = await bootstrap(directory);
        const response = await send(origin, {
          method: "POST",
          path: "/switch",
          headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
          body: jsonBody({ target: 3, revision: "r1", resume: true }),
        });
        assert.equal(response.status, 200);
        assert.deepEqual(calls.switch, [{ target: 3, revision: "r1", resume: true }]);
        const body = JSON.parse(response.body) as {
          outcome?: unknown;
          recovery?: unknown;
        };
        assert.equal(body.outcome, "activated");
        assert.equal(body.recovery, "scheduled");
        assert.equal(response.body.includes(token), false, "the reply must not echo the session");
        assert.doesNotMatch(
          response.body,
          /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
          "no account address",
        );
      });
    },
  );

  test(
    "maps a non-activated outcome to a conflict",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(
        async ({ directory, origin }) => {
          const { token } = await bootstrap(directory);
          const response = await send(origin, {
            method: "POST",
            path: "/switch",
            headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
            body: jsonBody({ target: 3, revision: "r1", resume: false }),
          });
          assert.equal(response.status, 409);
          const body = JSON.parse(response.body) as { outcome?: unknown };
          assert.equal(body.outcome, "busy");
        },
        { outcome: "busy", recovery: "not-requested" },
      );
    },
  );

  test(
    "never mutates without authorization",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const launchToken = readLauncher(directory).launchToken;
        await bootstrap(directory);
        for (const token of [launchToken, "A".repeat(43), ""]) {
          const response = await send(origin, {
            method: "POST",
            path: "/switch",
            headers: {
              ...trustedHeaders(origin),
              Authorization: token === "" ? "Bearer" : `Bearer ${token}`,
            },
            body: jsonBody({ target: 3, revision: "r1", resume: false }),
          });
          assert.equal(response.status, 403);
        }
        assert.deepEqual(calls.switch, [], "no unauthorized switch may reach the host");
      });
    },
  );
});

/* ------------------------------------------------------------------ */
/* launcher navigation regression                                      */
/* ------------------------------------------------------------------ */

/**
 * The launcher is a private `file://` document that meta-refreshes to
 * `http://127.0.0.1:<port>/#<capability>`, so the browser labels that
 * top-level load `Sec-Fetch-Site: cross-site`. Refusing it made the launcher
 * unusable; the inert shell carries no data and may be served on the exact
 * loopback host for that navigation only. Every other cross-site request,
 * including a `POST` with a forged same-origin `Origin`, stays denied.
 */
const TOP_LEVEL_NAVIGATION = Object.freeze({
  "Sec-Fetch-Site": "cross-site",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
});

describe("launcher navigation", () => {
  test(
    "serves the inert shell to a cross-site top-level navigation on the exact host",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ origin, calls }) => {
        const response = await send(origin, {
          method: "GET",
          path: "/",
          headers: {
            ...TOP_LEVEL_NAVIGATION,
            Host: new URL(origin).host,
          },
        });
        assert.equal(
          response.status,
          200,
          `the launcher navigation must reach the shell, got ${response.status} ${response.body}`,
        );
        assert.match(String(response.headers["content-type"]), /text\/html/);
        assert.equal(response.headers["cache-control"], "no-store");
        assert.match(
          String(response.headers["content-security-policy"]),
          /default-src 'none'/,
          "the shell must stay inert",
        );
        assert.equal(calls.view, 0, "the shell must not read the host");
        assert.equal(
          response.body.includes("view-1"),
          false,
          "the shell must carry no host data",
        );
      });
    },
  );

  test(
    "keeps cross-site fetches to other routes and hosts denied",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { launchToken } = readLauncher(directory);
        for (const path of ["/view", "/bootstrap", "/switch", "/other"]) {
          const response = await send(origin, {
            method: "GET",
            path,
            headers: { ...TOP_LEVEL_NAVIGATION, Host: new URL(origin).host },
          });
          assert.equal(
            response.status,
            403,
            `cross-site GET ${path} must be refused`,
          );
        }
        const foreignHost = await send(origin, {
          method: "GET",
          path: "/",
          headers: { ...TOP_LEVEL_NAVIGATION, Host: `evil.example:${new URL(origin).port}` },
        });
        assert.equal(foreignHost.status, 403, "a cross-site shell load needs the exact host");
        assert.equal(
          readLauncher(directory).launchToken,
          launchToken,
          "a refused navigation must not rewrite the launcher",
        );
        assert.equal(calls.view, 0);
        assert.deepEqual(calls.switch, []);
      });
    },
  );

  test(
    "still denies POST with cross-site metadata, even with a forged same-origin Origin",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin, calls }) => {
        const { launchToken } = readLauncher(directory);
        const bootstrapRefused = await send(origin, {
          method: "POST",
          path: "/bootstrap",
          headers: {
            ...TOP_LEVEL_NAVIGATION,
            Origin: origin,
            Host: new URL(origin).host,
            Authorization: `Bearer ${launchToken}`,
          },
          body: "{}",
        });
        assert.equal(
          bootstrapRefused.status,
          403,
          "a forged same-origin Origin must not redeem the launcher cross-site",
        );

        const { token } = await bootstrap(directory);
        for (const originHeader of [origin, "https://evil.example", "null"]) {
          const response = await send(origin, {
            method: "POST",
            path: "/switch",
            headers: {
              ...TOP_LEVEL_NAVIGATION,
              Origin: originHeader,
              Host: new URL(origin).host,
              Authorization: `Bearer ${token}`,
            },
            body: jsonBody({ target: 3, revision: "r1", resume: false }),
          });
          assert.equal(
            response.status,
            403,
            `POST from ${originHeader} with cross-site metadata must be refused`,
          );
        }
        assert.deepEqual(calls.switch, [], "a cross-site POST must never mutate");
      });
    },
  );
});

/* ------------------------------------------------------------------ */
/* manual activation policy                                            */
/* ------------------------------------------------------------------ */

type ManualSelection = Readonly<{
  targetNumber: number;
  expectedActiveNumber: number;
  expectedEpoch: number;
}>;

type ManualGate = {
  busy: boolean;
  epoch: number;
  cooldownUntil: number;
  excludedUntil: Map<string, number>;
  lastActivatedID?: string;
};

type ManualPort = {
  profileNumbers: (ids: readonly string[]) => readonly (number | undefined)[];
  current: () => boolean;
  active: () => Promise<unknown>;
  connections: () => Promise<readonly unknown[]>;
  activate: (id: string) => Promise<void>;
};

type ManualFixture = Readonly<{
  port: ManualPort;
  gate: ManualGate;
  activated: string[];
  calls: { current: number; activate: number };
}>;

const MANUAL_PROFILES = Object.freeze([
  { type: "credential", id: "a", method: "oauth" },
  { type: "credential", id: "b", method: "oauth" },
  { type: "credential", id: "c", method: "oauth" },
]);

const MANUAL_NUMBERS: ReadonlyMap<string, number> = new Map([
  ["a", 1],
  ["b", 2],
  ["c", 3],
]);

/**
 * One fake port. `current()` is the synchronous owner check `ManualPort`
 * declares — it never carries identity, so it reports the live owner as `true`
 * for the whole verified switch; the active credential is read through
 * `active()`. `numbers` and `connections` replace the default numbering and
 * inventory so ambiguous shapes can be exercised.
 */
function manualFixture(
  overrides: Partial<ManualGate> = {},
  options: Readonly<{
    active?: string;
    needsAuth?: readonly string[];
    activateThrows?: boolean;
    numbers?: ReadonlyMap<string, number>;
    connections?: readonly unknown[];
  }> = {},
): ManualFixture {
  const gate: ManualGate = {
    busy: false,
    epoch: 5,
    cooldownUntil: 0,
    excludedUntil: new Map<string, number>(),
    lastActivatedID: "b",
    ...overrides,
  };
  const activated: string[] = [];
  const calls = { current: 0, activate: 0 };
  let active = options.active ?? "b";
  const needsAuth = new Set(options.needsAuth ?? []);
  const numbers = options.numbers ?? MANUAL_NUMBERS;
  const connections =
    options.connections ??
    MANUAL_PROFILES.map((profile) =>
      needsAuth.has(profile.id)
        ? { ...profile, status: "needs_auth" }
        : { ...profile },
    );
  const port: ManualPort = {
    profileNumbers(ids) {
      return ids.map((id) => numbers.get(id));
    },
    current() {
      calls.current += 1;
      /* Owner still holds the port; identity is never proven here. */
      return true;
    },
    async active() {
      const profile = MANUAL_PROFILES.find((entry) => entry.id === active);
      return profile === undefined ? undefined : { ...profile };
    },
    async connections() {
      return connections.map((entry) => ({ ...entry }));
    },
    async activate(id) {
      calls.activate += 1;
      if (options.activateThrows === true) throw new Error("activation refused");
      activated.push(id);
      if (!needsAuth.has(id)) active = id;
    },
  };
  return { port, gate, activated, calls };
}

function snapshotGate(gate: ManualGate): unknown {
  return {
    busy: gate.busy,
    epoch: gate.epoch,
    cooldownUntil: gate.cooldownUntil,
    lastActivatedID: gate.lastActivatedID,
    excludedUntil: [...gate.excludedUntil.entries()],
  };
}

async function activateManual(
  selection: ManualSelection,
  port: ManualPort,
  gate: ManualGate,
): Promise<{ outcome?: unknown }> {
  const candidate = (policy as Record<string, unknown>).activateManual;
  if (typeof candidate !== "function") {
    throw new Error("policy.ts does not export activateManual()");
  }
  const run = candidate as (
    selection: ManualSelection,
    port: ManualPort,
    gate: ManualGate,
  ) => Promise<{ outcome?: unknown }>;
  return (await run(selection, port, gate)) as { outcome?: unknown };
}

const SELECTION: ManualSelection = {
  targetNumber: 3,
  expectedActiveNumber: 2,
  expectedEpoch: 5,
};

describe("policy.activateManual", () => {
  test(
    "refuses a stale epoch without activating",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture({ epoch: 6 });
      const before = snapshotGate(fixture.gate);
      const result = await activateManual(SELECTION, fixture.port, fixture.gate);
      assert.equal(result.outcome, "stale");
      assert.equal(fixture.calls.activate, 0);
      assert.deepEqual(
        snapshotGate(fixture.gate),
        before,
        "a stale request must not mutate the gate",
      );
    },
  );

  test(
    "refuses a stale active profile without activating",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture({}, { active: "a" });
      const before = snapshotGate(fixture.gate);
      const result = await activateManual(SELECTION, fixture.port, fixture.gate);
      assert.equal(result.outcome, "stale");
      assert.equal(fixture.calls.activate, 0);
      assert.deepEqual(snapshotGate(fixture.gate), before);
    },
  );

  test(
    "refuses while the gate is busy",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture({ busy: true });
      const before = snapshotGate(fixture.gate);
      const result = await activateManual(SELECTION, fixture.port, fixture.gate);
      assert.equal(result.outcome, "busy");
      assert.equal(fixture.calls.activate, 0);
      assert.deepEqual(snapshotGate(fixture.gate), before);
    },
  );

  test(
    "refuses the duplicate switch to the already active profile",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture();
      const before = snapshotGate(fixture.gate);
      const result = await activateManual(
        { targetNumber: 2, expectedActiveNumber: 2, expectedEpoch: 5 },
        fixture.port,
        fixture.gate,
      );
      /* The same active target is `already-active`, refused before any activation. */
      assert.equal(result.outcome, "already-active");
      assert.equal(fixture.calls.activate, 0);
      assert.deepEqual(fixture.activated, [], "no activation may be attempted");
      assert.deepEqual(snapshotGate(fixture.gate), before);
    },
  );

  test(
    "reports needs_auth without activating",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture({}, { needsAuth: ["c"] });
      const before = snapshotGate(fixture.gate);
      const result = await activateManual(SELECTION, fixture.port, fixture.gate);
      /* A needs_auth target is reported as `unavailable`, never activated. */
      assert.equal(result.outcome, "unavailable");
      assert.equal(
        fixture.calls.activate,
        0,
        "a needs_auth profile must never be activated",
      );
      assert.deepEqual(snapshotGate(fixture.gate), before);
    },
  );

  test(
    "refuses a target number that is not in the inventory",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture();
      for (const targetNumber of [0, 4, 513]) {
        const result = await activateManual(
          { targetNumber, expectedActiveNumber: 2, expectedEpoch: 5 },
          fixture.port,
          fixture.gate,
        );
        assert.notEqual(
          result.outcome,
          "activated",
          `target ${targetNumber} must be refused`,
        );
      }
      assert.equal(fixture.calls.activate, 0);
    },
  );

  test(
    "refuses a duplicate number in the inventory",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture(
        {},
        {
          numbers: new Map([
            ["a", 1],
            ["b", 1],
            ["c", 3],
          ]),
        },
      );
      const before = snapshotGate(fixture.gate);
      const result = await activateManual(SELECTION, fixture.port, fixture.gate);
      assert.equal(result.outcome, "unavailable");
      assert.equal(fixture.calls.activate, 0);
      assert.deepEqual(snapshotGate(fixture.gate), before);
    },
  );

  test(
    "refuses an inventory with a duplicate credential id",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture(
        {},
        {
          connections: [
            { type: "credential", id: "a", method: "oauth" },
            { type: "credential", id: "b", method: "oauth" },
            { type: "credential", id: "b", method: "oauth" },
          ],
        },
      );
      const before = snapshotGate(fixture.gate);
      const result = await activateManual(SELECTION, fixture.port, fixture.gate);
      assert.equal(result.outcome, "unavailable");
      assert.equal(fixture.calls.activate, 0);
      assert.deepEqual(snapshotGate(fixture.gate), before);
    },
  );

  test(
    "activates once and confirms the verified success",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture();
      const result = await activateManual(SELECTION, fixture.port, fixture.gate);
      assert.equal(result.outcome, "activated");
      assert.deepEqual(fixture.activated, ["c"], "exactly one activation of the target");
      assert.equal(fixture.calls.activate, 1);
      assert.equal(fixture.gate.busy, false, "the busy lock must be released");
      assert.ok(
        fixture.calls.current >= 2,
        "owner liveness must be consulted before and after the switch",
      );
      const verified = (await fixture.port.active()) as { id?: unknown };
      assert.equal(
        verified.id,
        "c",
        "the verified read must see the target through active()",
      );
    },
  );

  test(
    "does not retry when the verification keeps the old profile",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture();
      fixture.port.activate = async (id: string) => {
        fixture.calls.activate += 1;
        assert.equal(id, "c");
        /* activation is a no-op: the post-activation read stays on "b" */
      };
      const result = await activateManual(SELECTION, fixture.port, fixture.gate);
      assert.notEqual(result.outcome, "activated");
      assert.equal(fixture.calls.activate, 1, "a failed verification must not retry");
      assert.equal(fixture.gate.busy, false, "the busy lock must be released");
    },
  );

  test(
    "does not retry when activation throws",
    { skip: POLICY_PENDING },
    async () => {
      const fixture = manualFixture({}, { activateThrows: true });
      const result = await activateManual(SELECTION, fixture.port, fixture.gate);
      assert.notEqual(result.outcome, "activated");
      assert.equal(fixture.calls.activate, 1, "a throwing activation must not retry");
      assert.equal(fixture.gate.busy, false, "the busy lock must be released");
    },
  );
});

/* ------------------------------------------------------------------ */
/* session capacity                                                    */
/* ------------------------------------------------------------------ */

/**
 * The surface keeps at most four sessions. A fifth successful exchange must
 * replace the session with the minimum `lastSeen`, an exact `lastSeen` tie must
 * go to the earliest inserted session, and only a successful exchange may
 * displace a session: an invalid or malformed launch is refused and leaves
 * every live session intact, while the documented reusable capability can be
 * exchanged again at any time. A successful `/view` and a successful `/switch`
 * both renew only the session that made the request; a failed view, a refused
 * request or a launch exchange renews nothing. Probes therefore change the
 * replacement order, and each case polls in the order that keeps the intended
 * victim oldest.
 *
 * `Date.now` is replaced for the duration of a case, so the 15 minute idle
 * window is exercised with controlled timestamps rather than sleeps; real
 * timers stay intact because the request round trips still have to complete.
 */
const BASE_TIME = 1_700_000_000_000;
const STEP_MS = 10_000;
/** Former launch TTL, kept as an age the reusable launcher must survive. */
const LAUNCH_AGE_MS = 60_000;

type FakeClock = Readonly<{ advance: (ms: number) => void }>;

/** Freeze `Date.now` before the dashboard starts, then always restore it. */
async function withDashboardAt(
  start: number,
  run: (flow: Flow, clock: FakeClock) => Promise<void>,
  makeHost?: (calls: Calls) => unknown,
): Promise<void> {
  const realNow = Date.now;
  let current = start;
  Date.now = () => current;
  try {
    await withDashboard(
      (flow) =>
        run(flow, {
          advance(ms: number): void {
            current += ms;
          },
        }),
      undefined,
      makeHost,
    );
  } finally {
    Date.now = realNow;
  }
}

type ControlSession = Readonly<{ token: string }>;

/** Open one session from the single reusable launcher capability. */
async function openSession(directory: string): Promise<ControlSession> {
  const { token } = await bootstrap(directory);
  return { token };
}

/** A successful `/view` renews the probed session; a refusal renews nothing. */
async function viewStatus(origin: string, token: string): Promise<number> {
  const response = await send(origin, {
    method: "POST",
    path: "/view",
    headers: { ...trustedHeaders(origin), Authorization: `Bearer ${token}` },
    body: "{}",
  });
  return response.status;
}

/** One exchange attempt reported as a status; the token is never printed. */
async function attemptBootstrap(
  origin: string,
  launchToken: string,
  body = "{}",
): Promise<{ status: number; token?: string }> {
  const response = await send(origin, {
    method: "POST",
    path: "/bootstrap",
    headers: {
      ...trustedHeaders(origin),
      Authorization: `Bearer ${launchToken}`,
    },
    body,
  });
  if (response.status !== 200) return { status: response.status };
  const parsed = JSON.parse(response.body) as { token?: unknown };
  const token = typeof parsed.token === "string" ? parsed.token : undefined;
  return { status: 200, token };
}

/** Assert one session's availability without disclosing its token. */
async function assertSessionStatus(
  origin: string,
  label: string,
  token: string,
  expected: number,
): Promise<void> {
  assert.equal(
    await viewStatus(origin, token),
    expected,
    `${label} must be ${expected === 200 ? "served" : "refused"} by /view`,
  );
}

/** A refused exchange must leave every live session served; each 200 renews. */
async function assertEverySessionServed(
  origin: string,
  sessions: readonly ControlSession[],
  label: string,
): Promise<void> {
  for (const [index, session] of sessions.entries()) {
    assert.equal(
      await viewStatus(origin, session.token),
      200,
      `${label} must not displace session ${index + 1}`,
    );
  }
}

type HeldPost = Readonly<{
  response: Promise<RawResponse>;
  flushed: Promise<void>;
  deniedBeforeBody: () => boolean;
  finish: () => void;
}>;

/**
 * Open an authenticated `POST` whose body is only partly written. The server
 * waits for the remaining body before it authenticates the request, so the
 * completion window is explicit. `deniedBeforeBody()` reports whether a
 * response arrived while the body was still held, which lets a case prove that
 * the eventual refusal followed the completed body instead of arriving early.
 */
function holdProtectedPost(
  origin: string,
  path: string,
  token: string,
  body: string,
  splitAt: number,
): HeldPost {
  const url = new URL(path, origin);
  const payload = Buffer.from(body, "utf8");
  let completed = false;
  let early = false;
  let request!: http.ClientRequest;
  let markFlushed: () => void = () => {};
  const flushed = new Promise<void>((resolve) => {
    markFlushed = resolve;
  });
  const response = new Promise<RawResponse>((resolve, reject) => {
    request = http.request(
      {
        host: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: "POST",
        headers: {
          ...trustedHeaders(origin),
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "Content-Length": String(payload.length),
        },
        agent: false,
        timeout: 3_000,
      },
      (res) => {
        early = !completed;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("timeout", () =>
      request.destroy(new Error("held control request timed out")),
    );
    request.on("error", reject);
    request.write(payload.subarray(0, splitAt), () => markFlushed());
  });
  return {
    response,
    flushed,
    deniedBeforeBody: () => early,
    finish(): void {
      completed = true;
      request.write(payload.subarray(splitAt));
      request.end();
    },
  };
}

/** Let the loop deliver held bytes to the server: a yield, never a sleep. */
async function yieldToServer(turns = 3): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("dashboard control session capacity", () => {
  test(
    "replaces the minimum lastSeen session on a fifth exchange",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }, clock) => {
        const first = await openSession(directory);
        clock.advance(STEP_MS);
        const second = await openSession(directory);
        clock.advance(STEP_MS);
        const third = await openSession(directory);
        clock.advance(STEP_MS);
        const fourth = await openSession(directory);

        /*
         * No probe before the fifth exchange: a successful `/view` renews, so
         * checking the first session now would lift it above the real victim.
         */
        clock.advance(STEP_MS);
        const fifth = await openSession(directory);

        await assertSessionStatus(origin, "the fifth session", fifth.token, 200);
        await assertSessionStatus(
          origin,
          "the minimum lastSeen session",
          first.token,
          403,
        );
        await assertSessionStatus(origin, "the second session", second.token, 200);
        await assertSessionStatus(origin, "the third session", third.token, 200);
        await assertSessionStatus(origin, "the fourth session", fourth.token, 200);
        assert.deepEqual(calls.switch, [], "replacement must never switch");
      });
    },
  );

  test(
    "protects a session renewed through /switch from replacement",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }, clock) => {
        const first = await openSession(directory);
        clock.advance(STEP_MS);
        const second = await openSession(directory);
        clock.advance(STEP_MS);
        const third = await openSession(directory);
        clock.advance(STEP_MS);
        const fourth = await openSession(directory);

        clock.advance(STEP_MS);
        const renew = await send(origin, {
          method: "POST",
          path: "/switch",
          headers: {
            ...trustedHeaders(origin),
            Authorization: `Bearer ${first.token}`,
          },
          body: jsonBody({ target: 3, revision: "r1", resume: false }),
        });
        assert.equal(renew.status, 200, "the renewing switch must be served");
        assert.equal(calls.switch.length, 1, "one renewal reaches the host");

        clock.advance(STEP_MS);
        const fifth = await openSession(directory);

        await assertSessionStatus(
          origin,
          "the session renewed through /switch",
          first.token,
          200,
        );
        await assertSessionStatus(
          origin,
          "the next minimum lastSeen session",
          second.token,
          403,
        );
        await assertSessionStatus(origin, "the third session", third.token, 200);
        await assertSessionStatus(origin, "the fourth session", fourth.token, 200);
        await assertSessionStatus(origin, "the fifth session", fifth.token, 200);
        assert.equal(
          calls.switch.length,
          1,
          "probing a session must never reach the host as a switch",
        );
      });
    },
  );

  test(
    "breaks an exact lastSeen tie by earliest insertion",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin }) => {
        /* One frozen instant: all four sessions carry exactly the same lastSeen. */
        const first = await openSession(directory);
        const second = await openSession(directory);
        const third = await openSession(directory);
        const fourth = await openSession(directory);
        const fifth = await openSession(directory);

        await assertSessionStatus(
          origin,
          "the earliest inserted tied session",
          first.token,
          403,
        );
        await assertSessionStatus(origin, "the second tied session", second.token, 200);
        await assertSessionStatus(origin, "the third tied session", third.token, 200);
        await assertSessionStatus(origin, "the fourth tied session", fourth.token, 200);
        await assertSessionStatus(origin, "the fifth session", fifth.token, 200);
      });
    },
  );

  test(
    "refuses an invalid or malformed launch at capacity without displacing a session",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }) => {
        const first = await openSession(directory);
        const second = await openSession(directory);
        const third = await openSession(directory);
        const fourth = await openSession(directory);
        const live = [first, second, third, fourth];

        const invalid = await attemptBootstrap(origin, "A".repeat(43));
        assert.equal(invalid.status, 403, "an unknown capability must be refused");
        await assertEverySessionServed(origin, live, "an invalid capability");

        const malformed = await attemptBootstrap(
          origin,
          readLauncher(directory).launchToken,
          jsonBody({ extra: 1 }),
        );
        assert.equal(malformed.status, 400, "a body other than {} must be refused");
        await assertEverySessionServed(origin, live, "a malformed launch body");
        assert.deepEqual(calls.switch, [], "a refused launch must never switch");

        const fifth = await openSession(directory);
        await assertSessionStatus(origin, "the fifth session", fifth.token, 200);
        await assertSessionStatus(
          origin,
          "the earliest tied session",
          first.token,
          403,
        );
        await assertSessionStatus(origin, "the second session", second.token, 200);
        await assertSessionStatus(origin, "the third session", third.token, 200);
        await assertSessionStatus(origin, "the fourth session", fourth.token, 200);
      });
    },
  );

  test(
    "serves every concurrent exchange of the same reusable capability",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }) => {
        const first = await openSession(directory);
        const second = await openSession(directory);

        const { launchToken } = readLauncher(directory);
        const results = await Promise.all([
          attemptBootstrap(origin, launchToken),
          attemptBootstrap(origin, launchToken),
        ]);

        assert.deepEqual(
          results.map((result) => result.status),
          [200, 200],
          "both concurrent exchanges of one launcher must be served",
        );
        const tokens = results.map((result) => result.token as string);
        assert.match(
          tokens[0],
          /^[A-Za-z0-9_-]{43}$/,
          "each concurrent session must be 256 bits of base64url",
        );
        assert.notEqual(
          tokens[0],
          tokens[1],
          "concurrent exchanges must not share a session bearer",
        );

        await assertSessionStatus(origin, "the first session", first.token, 200);
        await assertSessionStatus(origin, "the second session", second.token, 200);
        await assertSessionStatus(origin, "the first concurrent session", tokens[0], 200);
        await assertSessionStatus(origin, "the second concurrent session", tokens[1], 200);
        assert.deepEqual(calls.switch, [], "a concurrent exchange must never switch");
      });
    },
  );

  test(
    "denies /switch from a replaced session without activating",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }) => {
        const replaced = await openSession(directory);
        const second = await openSession(directory);
        const third = await openSession(directory);
        const fourth = await openSession(directory);
        const fifth = await openSession(directory);

        await assertSessionStatus(origin, "the replaced session", replaced.token, 403);

        const live = await send(origin, {
          method: "POST",
          path: "/switch",
          headers: {
            ...trustedHeaders(origin),
            Authorization: `Bearer ${fifth.token}`,
          },
          body: jsonBody({ target: 3, revision: "r1", resume: false }),
        });
        assert.equal(live.status, 200, "a live session must still be able to switch");
        assert.equal(calls.switch.length, 1);

        const denied = await send(origin, {
          method: "POST",
          path: "/switch",
          headers: {
            ...trustedHeaders(origin),
            Authorization: `Bearer ${replaced.token}`,
          },
          body: jsonBody({ target: 3, revision: "r1", resume: false }),
        });
        assert.equal(denied.status, 403, "a replaced session must be refused");
        assert.equal(
          calls.switch.length,
          1,
          "a replaced session must never reach activation",
        );
        await assertSessionStatus(origin, "the second session", second.token, 200);
        await assertSessionStatus(origin, "the third session", third.token, 200);
        await assertSessionStatus(origin, "the fourth session", fourth.token, 200);
      });
    },
  );

  test(
    "frees an expired session before choosing an eviction victim",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }, clock) => {
        /*
         * Three sessions just inside the fifteen minute idle window and one
         * well outside it. The launcher is one reusable capability, so the
         * single long hop needs no relaunch: the same token opens the fifth
         * session, and pruning must drop the idle session instead of a live one.
         */
        const stale = await openSession(directory);
        clock.advance(59_000);
        const second = await openSession(directory);
        clock.advance(59_000);
        const third = await openSession(directory);
        clock.advance(59_000);
        const fourth = await openSession(directory);

        clock.advance(750_000);
        const launch = readLauncher(directory).launchToken;
        await assertSessionStatus(origin, "the idle session", stale.token, 403);

        const fifth = await openSession(directory);
        assert.equal(
          readLauncher(directory).launchToken,
          launch,
          "the long idle hop must not rewrite the launcher",
        );

        await assertSessionStatus(origin, "the fifth session", fifth.token, 200);
        await assertSessionStatus(origin, "the second session", second.token, 200);
        await assertSessionStatus(origin, "the third session", third.token, 200);
        await assertSessionStatus(origin, "the fourth session", fourth.token, 200);
        assert.deepEqual(calls.switch, [], "pruning must never switch");
      });
    },
  );

  test(
    "denies a protected POST that completes after its session is replaced",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }) => {
        const first = await openSession(directory);
        const second = await openSession(directory);
        const third = await openSession(directory);
        const fourth = await openSession(directory);

        /*
         * Tied frozen time: neither held request has been authenticated yet, so
         * neither can renew, and `first` stays the earliest inserted session —
         * exactly the one the next exchange replaces while its requests are
         * still in flight.
         */
        const switchBody = jsonBody({ target: 3, revision: "r1", resume: false });
        const heldSwitch = holdProtectedPost(origin, "/switch", first.token, switchBody, 8);
        const heldView = holdProtectedPost(origin, "/view", first.token, "{}", 1);
        await Promise.all([heldSwitch.flushed, heldView.flushed]);
        await yieldToServer();

        const fifth = await openSession(directory);
        await assertSessionStatus(origin, "the replaced session", first.token, 403);

        heldSwitch.finish();
        heldView.finish();
        const [switchReply, viewReply] = await Promise.all([
          heldSwitch.response,
          heldView.response,
        ]);

        assert.equal(
          heldSwitch.deniedBeforeBody(),
          false,
          "the held switch must not be refused before its body completes",
        );
        assert.equal(
          heldView.deniedBeforeBody(),
          false,
          "the held view must not be refused before its body completes",
        );
        assert.equal(
          switchReply.status,
          403,
          "a switch completed by a replaced session must be refused",
        );
        assert.equal(
          viewReply.status,
          403,
          "a view completed by a replaced session must be refused",
        );
        assert.deepEqual(
          calls.switch,
          [],
          "a completed switch must never reach the host",
        );
        assert.equal(calls.view, 0, "a completed view must never reach the host");
        await assertSessionStatus(origin, "the second session", second.token, 200);
        await assertSessionStatus(origin, "the third session", third.token, 200);
        await assertSessionStatus(origin, "the fourth session", fourth.token, 200);
        await assertSessionStatus(origin, "the fifth session", fifth.token, 200);
      });
    },
  );

  test(
    "keeps the launch capability usable at exactly sixty seconds",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }, clock) => {
        const first = await openSession(directory);
        const second = await openSession(directory);
        const live = [first, second];

        /* No launch TTL exists: one minute of age must not affect the launcher. */
        clock.advance(LAUNCH_AGE_MS);
        const boundary = await attemptBootstrap(
          origin,
          readLauncher(directory).launchToken,
        );
        assert.equal(
          boundary.status,
          200,
          "a capability must still be usable at exactly sixty seconds",
        );
        await assertEverySessionServed(origin, live, "a launch at the sixty second boundary");
        await assertSessionStatus(
          origin,
          "the session opened at the sixty second boundary",
          boundary.token as string,
          200,
        );
        assert.deepEqual(calls.switch, [], "a launch must never switch");
      });
    },
  );
});

/* ------------------------------------------------------------------ */
/* optional host preferences and next dispatch                         */
/* ------------------------------------------------------------------ */

/**
 * Three optional host methods sit behind the same authenticated surface:
 * `getPreferences()` decorates `/view` without changing its body,
 * `updatePreferences(patch)` backs `/preferences`, and `next(request)` backs
 * `/next`. Each is optional and asynchronous. A missing, throwing or malformed
 * answer fails closed; a refused, stale or expired-body request mutates
 * nothing; `/preferences` and `/next` renew no session; and `/switch` keeps
 * exactly its old request and reply shape.
 */
type RichCalls = Calls & {
  getPreferences?: number;
  updatePreferences?: unknown[];
  next?: unknown[];
};

function richCalls(calls: Calls): Required<RichCalls> {
  const rich = calls as RichCalls;
  rich.getPreferences ??= 0;
  rich.updatePreferences ??= [];
  rich.next ??= [];
  return rich as Required<RichCalls>;
}

type OptionalHostMethods = Readonly<{
  getPreferences?: () => Promise<unknown>;
  updatePreferences?: (patch: unknown) => Promise<unknown>;
  next?: (request: unknown) => Promise<unknown>;
}>;

/** The usual fake view and switch, plus only the optional methods supplied. */
function optionalHost(
  calls: Calls,
  methods: OptionalHostMethods = {},
): unknown {
  const rich = richCalls(calls);
  const host: Record<string, unknown> = {
    async view() {
      rich.view += 1;
      return VIEW_PAYLOAD;
    },
    async switch(request: unknown) {
      rich.switch.push(request);
      return { outcome: "activated", recovery: "scheduled" };
    },
  };
  const getPreferences = methods.getPreferences;
  if (getPreferences !== undefined) {
    host.getPreferences = async () => {
      rich.getPreferences += 1;
      return getPreferences();
    };
  }
  const updatePreferences = methods.updatePreferences;
  if (updatePreferences !== undefined) {
    host.updatePreferences = async (patch: unknown) => {
      rich.updatePreferences.push(patch);
      return updatePreferences(patch);
    };
  }
  const next = methods.next;
  if (next !== undefined) {
    host.next = async (request: unknown) => {
      rich.next.push(request);
      return next(request);
    };
  }
  return host;
}

const HOST_PREFERENCES: Readonly<Record<string, unknown>> = Object.freeze({
  language: "ru",
  automaticTraversal: false,
});

function patchPreferences(
  current: Readonly<Record<string, unknown>>,
  patch: unknown,
): Record<string, unknown> {
  return { ...current, ...(patch as Record<string, unknown>) };
}

/** One authenticated POST with the exact loopback Origin and Host. */
function postRoute(
  origin: string,
  path: string,
  token: string,
  body: string,
  headers: Record<string, string | number> = {},
): Promise<RawResponse> {
  return send(origin, {
    method: "POST",
    path,
    headers: {
      ...trustedHeaders(origin),
      Authorization: `Bearer ${token}`,
      ...headers,
    },
    body,
  });
}

function assertNoPreferenceHeaders(
  response: RawResponse,
  label: string,
): void {
  assert.equal(
    response.headers["x-rotation-language"],
    undefined,
    `${label} must omit X-Rotation-Language`,
  );
  assert.equal(
    response.headers["x-rotation-automatic-traversal"],
    undefined,
    `${label} must omit X-Rotation-Automatic-Traversal`,
  );
}

/* ------------------------------------------------------------------ */
/* view preference headers                                             */
/* ------------------------------------------------------------------ */

describe("view preference headers", () => {
  test(
    "pairs the unchanged view with the exact language and traversal headers",
    { skip: CONTROL_PENDING },
    async () => {
      let current: unknown = HOST_PREFERENCES;
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);

          const first = await postRoute(origin, "/view", session.token, "{}");
          assert.equal(first.status, 200);
          assert.deepEqual(
            JSON.parse(first.body),
            VIEW_PAYLOAD,
            "the view body must stay byte-for-byte the host view",
          );
          assert.equal(first.headers["x-rotation-language"], "ru");
          assert.equal(first.headers["x-rotation-automatic-traversal"], "0");

          current = { language: "en", automaticTraversal: true };
          const second = await postRoute(origin, "/view", session.token, "{}");
          assert.equal(second.status, 200);
          assert.deepEqual(JSON.parse(second.body), VIEW_PAYLOAD);
          assert.equal(second.headers["x-rotation-language"], "en");
          assert.equal(second.headers["x-rotation-automatic-traversal"], "1");

          assert.equal(rich.getPreferences, 2, "each view reads preferences once");
          assert.equal(rich.view, 2);
          assert.deepEqual(rich.switch, [], "reading preferences must not switch");
        },
        (calls) => optionalHost(calls, { getPreferences: async () => current }),
      );
    },
  );

  test(
    "omits both headers when the host has no preference reader",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const response = await postRoute(origin, "/view", session.token, "{}");
          assert.equal(response.status, 200);
          assert.deepEqual(JSON.parse(response.body), VIEW_PAYLOAD);
          assertNoPreferenceHeaders(response, "a host without getPreferences");
          assert.equal(rich.getPreferences, 0);
        },
        (calls) => optionalHost(calls),
      );
    },
  );

  test(
    "omits both headers when the preference read is invalid or throws",
    { skip: CONTROL_PENDING },
    async () => {
      const replies: readonly (unknown | Error)[] = [
        undefined,
        null,
        "en",
        [],
        { language: "fr", automaticTraversal: true },
        { language: "en" },
        { language: "en", automaticTraversal: "1" },
        { language: "en", automaticTraversal: 1 },
        { language: "en", automaticTraversal: true, extra: true },
        new Error("preferences unavailable"),
      ];
      let index = 0;
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          for (const reply of replies) {
            const response = await postRoute(origin, "/view", session.token, "{}");
            assert.equal(
              response.status,
              200,
              `view with ${String(reply)} must still succeed`,
            );
            assert.deepEqual(
              JSON.parse(response.body),
              VIEW_PAYLOAD,
              "an unusable preference must not change the view",
            );
            assertNoPreferenceHeaders(
              response,
              `an invalid preference (${String(reply)})`,
            );
          }
          assert.equal(rich.getPreferences, replies.length);
          assert.equal(rich.view, replies.length);
        },
        (calls) =>
          optionalHost(calls, {
            getPreferences: async () => {
              const reply = replies[index];
              index += 1;
              if (reply instanceof Error) throw reply;
              return reply;
            },
          }),
      );
    },
  );

  test(
    "refuses a view whose session expires while preferences are read",
    { skip: CONTROL_PENDING },
    async () => {
      const entered = deferred();
      const release = deferred();
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }, clock) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          clock.advance(IDLE_WINDOW_MS - 1_000);
          const pending = postRoute(origin, "/view", session.token, "{}");
          await entered.promise;
          clock.advance(2_000);
          release.resolve();

          const response = await pending;
          assert.equal(
            response.status,
            403,
            "a view that completes after expiry must be refused",
          );
          assertNoPreferenceHeaders(response, "an expired view");
          assert.equal(rich.view, 1, "the doomed view must still reach the host");
          await assertSessionStatus(
            origin,
            "the expired session",
            session.token,
            403,
          );
        },
        (calls) =>
          optionalHost(calls, {
            getPreferences: async () => {
              entered.resolve();
              await release.promise;
              return HOST_PREFERENCES;
            },
          }),
      );
    },
  );
});

/* ------------------------------------------------------------------ */
/* preferences route                                                   */
/* ------------------------------------------------------------------ */

describe("preferences route", () => {
  test(
    "applies one exact language patch and returns the complete pair",
    { skip: CONTROL_PENDING },
    async () => {
      let current: Record<string, unknown> = { ...HOST_PREFERENCES };
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const response = await postRoute(
            origin,
            "/preferences",
            session.token,
            jsonBody({ language: "en" }),
          );
          assert.equal(response.status, 200);
          assert.deepEqual(JSON.parse(response.body), {
            language: "en",
            automaticTraversal: false,
          });
          assert.deepEqual(
            rich.updatePreferences,
            [{ language: "en" }],
            "exactly the single-field patch must reach the host",
          );
          assert.equal(response.body.includes(session.token), false);
          assert.equal(rich.getPreferences, 0, "the writer alone serves the patch");
          assert.equal(rich.view, 0);
          assert.deepEqual(rich.switch, []);
          assert.deepEqual(rich.next, []);
        },
        (calls) =>
          optionalHost(calls, {
            updatePreferences: async (patch) => {
              current = patchPreferences(current, patch);
              return current;
            },
          }),
      );
    },
  );

  test(
    "applies one exact automaticTraversal patch and returns the complete pair",
    { skip: CONTROL_PENDING },
    async () => {
      let current: Record<string, unknown> = { ...HOST_PREFERENCES };
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const response = await postRoute(
            origin,
            "/preferences",
            session.token,
            jsonBody({ automaticTraversal: true }),
          );
          assert.equal(response.status, 200);
          assert.deepEqual(JSON.parse(response.body), {
            language: "ru",
            automaticTraversal: true,
          });
          assert.deepEqual(rich.updatePreferences, [{ automaticTraversal: true }]);
        },
        (calls) =>
          optionalHost(calls, {
            updatePreferences: async (patch) => {
              current = patchPreferences(current, patch);
              return current;
            },
          }),
      );
    },
  );

  test(
    "rejects every other patch shape without touching the host",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const bodies = [
            "{}",
            jsonBody({ language: "en", automaticTraversal: true }),
            jsonBody({ language: "en", extra: true }),
            jsonBody({ language: "fr" }),
            jsonBody({ language: "EN" }),
            jsonBody({ language: 1 }),
            jsonBody({ language: null }),
            jsonBody({ automaticTraversal: "true" }),
            jsonBody({ automaticTraversal: 1 }),
            jsonBody({ automaticTraversal: null }),
            jsonBody({ automatic_traversal: true }),
            jsonBody({ automaticTraversal: true, language: "en" }),
            "[]",
            "null",
            '"text"',
            "7",
            "{",
          ];
          for (const body of bodies) {
            const response = await postRoute(
              origin,
              "/preferences",
              session.token,
              body,
            );
            assert.equal(
              response.status,
              400,
              `patch ${body.slice(0, 80)} must be refused`,
            );
          }
          const wrongType = await postRoute(
            origin,
            "/preferences",
            session.token,
            jsonBody({ language: "en" }),
            { "content-type": "text/plain" },
          );
          assert.equal(wrongType.status, 400, "a non-JSON body must be refused");
          assert.deepEqual(
            rich.updatePreferences,
            [],
            "a refused patch must never reach the host",
          );
        },
        (calls) =>
          optionalHost(calls, {
            updatePreferences: async (patch) => patch,
          }),
      );
    },
  );

  test(
    "returns 503 when the host has no preference writer",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const response = await postRoute(
            origin,
            "/preferences",
            session.token,
            jsonBody({ language: "en" }),
          );
          assert.equal(response.status, 503);
          const body = JSON.parse(response.body) as Record<string, unknown>;
          assert.equal("language" in body, false, "no pair may be fabricated");
          assert.equal("automaticTraversal" in body, false);
          assert.deepEqual(rich.updatePreferences, []);
        },
        (calls) => optionalHost(calls, { getPreferences: async () => HOST_PREFERENCES }),
      );
    },
  );

  test(
    "returns 503 when the preference writer is invalid or throws",
    { skip: CONTROL_PENDING },
    async () => {
      const replies: readonly (unknown | Error)[] = [
        undefined,
        null,
        { language: "fr", automaticTraversal: false },
        { language: "en" },
        { language: "en", automaticTraversal: "true" },
        { language: "en", automaticTraversal: true, extra: true },
        new Error("write failed"),
      ];
      let index = 0;
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          for (const reply of replies) {
            const response = await postRoute(
              origin,
              "/preferences",
              session.token,
              jsonBody({ language: "en" }),
            );
            assert.equal(
              response.status,
              503,
              `writer reply ${String(reply)} must fail closed`,
            );
            const body = JSON.parse(response.body) as Record<string, unknown>;
            assert.equal("language" in body, false);
            assert.equal("automaticTraversal" in body, false);
          }
          assert.equal(rich.updatePreferences.length, replies.length);
        },
        (calls) =>
          optionalHost(calls, {
            updatePreferences: async () => {
              const reply = replies[index];
              index += 1;
              if (reply instanceof Error) throw reply;
              return reply;
            },
          }),
      );
    },
  );

  test(
    "requires the exact Origin and Host",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const port = Number(new URL(origin).port);
          const attempts: Array<Record<string, string>> = [
            { Host: new URL(origin).host, Authorization: `Bearer ${session.token}` },
            ...[
              `http://localhost:${port}`,
              `https://127.0.0.1:${port}`,
              `http://127.0.0.1:${port + 1}`,
              "null",
              "https://evil.example",
            ].map((candidate) => ({
              Origin: candidate,
              Host: new URL(origin).host,
              Authorization: `Bearer ${session.token}`,
            })),
            ...[
              "evil.example",
              `127.0.0.1:${port + 1}`,
              `localhost:${port}`,
              `evil.example:${port}`,
            ].map((host) => ({
              Origin: origin,
              Host: host,
              Authorization: `Bearer ${session.token}`,
            })),
          ];
          for (const headers of attempts) {
            const response = await send(origin, {
              method: "POST",
              path: "/preferences",
              headers,
              body: jsonBody({ language: "en" }),
            });
            assert.equal(
              response.status,
              403,
              `headers ${JSON.stringify(headers)} must be refused`,
            );
          }
          assert.deepEqual(rich.updatePreferences, []);
        },
        (calls) =>
          optionalHost(calls, {
            updatePreferences: async (patch) => patch,
          }),
      );
    },
  );

  test(
    "requires a live bearer session",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const { launchToken } = readLauncher(directory);
          const session = await openSession(directory);
          const attempts = [
            { ...trustedHeaders(origin) },
            { ...trustedHeaders(origin), Authorization: "Bearer" },
            { ...trustedHeaders(origin), Authorization: "Basic abc" },
            { ...trustedHeaders(origin), Authorization: `Bearer ${launchToken}` },
            { ...trustedHeaders(origin), Authorization: `Bearer ${session.token}x` },
            { ...trustedHeaders(origin), Authorization: `Bearer ${"0".repeat(43)}` },
          ];
          for (const headers of attempts) {
            const response = await send(origin, {
              method: "POST",
              path: "/preferences",
              headers,
              body: jsonBody({ language: "en" }),
            });
            assert.equal(response.status, 403);
          }
          assert.deepEqual(
            rich.updatePreferences,
            [],
            "an unauthenticated patch must never reach the host",
          );
        },
        (calls) =>
          optionalHost(calls, {
            updatePreferences: async (patch) => patch,
          }),
      );
    },
  );

  test(
    "does not renew the session or rewrite the launcher",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin }, clock) => {
          const session = await openSession(directory);
          const before = readLauncher(directory).launchToken;
          clock.advance(IDLE_WINDOW_MS - 1_000);

          const response = await postRoute(
            origin,
            "/preferences",
            session.token,
            jsonBody({ language: "en" }),
          );
          assert.equal(response.status, 200, "a live session may patch");
          assert.equal(
            readLauncher(directory).launchToken,
            before,
            "a preference patch must not rewrite the launcher",
          );

          clock.advance(2_000);
          await assertSessionStatus(
            origin,
            "the session after a preference patch",
            session.token,
            403,
          );
        },
        (calls) =>
          optionalHost(calls, {
            updatePreferences: async (patch) =>
              patchPreferences(HOST_PREFERENCES, patch),
          }),
      );
    },
  );

  test(
    "refuses an expired session before mutating",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }, clock) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          clock.advance(IDLE_WINDOW_MS + 1);
          const response = await postRoute(
            origin,
            "/preferences",
            session.token,
            jsonBody({ language: "en" }),
          );
          assert.equal(response.status, 403);
          assert.deepEqual(rich.updatePreferences, []);
        },
        (calls) =>
          optionalHost(calls, {
            updatePreferences: async (patch) => patch,
          }),
      );
    },
  );

  test(
    "refuses a patch whose session expires while the body is held",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }, clock) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const held = holdProtectedPost(
            origin,
            "/preferences",
            session.token,
            jsonBody({ language: "en" }),
            7,
          );
          await held.flushed;
          await yieldToServer();
          clock.advance(IDLE_WINDOW_MS + 1);
          held.finish();

          const response = await held.response;
          assert.equal(
            held.deniedBeforeBody(),
            false,
            "the held patch must not be refused before its body completes",
          );
          assert.equal(
            response.status,
            403,
            "a patch completed after expiry must be refused",
          );
          assert.deepEqual(
            rich.updatePreferences,
            [],
            "an expired body must never mutate preferences",
          );
        },
        (calls) =>
          optionalHost(calls, {
            updatePreferences: async (patch) => patch,
          }),
      );
    },
  );
});

/* ------------------------------------------------------------------ */
/* next route                                                          */
/* ------------------------------------------------------------------ */

describe("next route", () => {
  test(
    "forwards the exact request and returns each allowed activated recovery",
    { skip: CONTROL_PENDING },
    async () => {
      const bodies = [
        { revision: "rev-1", resume: false },
        { revision: "rev-2", resume: true },
        { revision: "a".repeat(256), resume: false },
      ];
      const recoveries = ["not-requested", "scheduled", "ineligible"] as const;
      let reply: unknown = {
        outcome: "activated",
        recovery: "not-requested",
      };
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          for (const [index, body] of bodies.entries()) {
            const recovery = recoveries[index];
            reply = { outcome: "activated", recovery };
            const response = await postRoute(
              origin,
              "/next",
              session.token,
              jsonBody(body),
            );
            assert.equal(response.status, 200, `recovery ${recovery} must activate`);
            assert.deepEqual(JSON.parse(response.body), {
              outcome: "activated",
              recovery,
            });
            assert.deepEqual(
              rich.next[index],
              body,
              "the exact revision and resume must reach the host",
            );
          }
          assert.equal(rich.next.length, bodies.length);
          assert.equal(rich.getPreferences, 0);
          assert.equal(rich.view, 0);
          assert.deepEqual(rich.switch, []);
          assert.deepEqual(rich.updatePreferences, []);
        },
        (calls) => optionalHost(calls, { next: async () => reply }),
      );
    },
  );

  test(
    "maps no-candidate, stale and failed to a conflict with not-requested",
    { skip: CONTROL_PENDING },
    async () => {
      const outcomes = ["no-candidate", "stale", "failed"] as const;
      let reply: unknown = { outcome: "no-candidate", recovery: "not-requested" };
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          for (const outcome of outcomes) {
            reply = { outcome, recovery: "not-requested" };
            const response = await postRoute(
              origin,
              "/next",
              session.token,
              jsonBody({ revision: "rev-1", resume: true }),
            );
            assert.equal(response.status, 409, `${outcome} must be a conflict`);
            assert.deepEqual(JSON.parse(response.body), {
              outcome,
              recovery: "not-requested",
            });
          }
          assert.equal(rich.next.length, outcomes.length);
        },
        (calls) => optionalHost(calls, { next: async () => reply }),
      );
    },
  );

  test(
    "maps unavailable to 503 with not-requested",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const response = await postRoute(
            origin,
            "/next",
            session.token,
            jsonBody({ revision: "rev-1", resume: false }),
          );
          assert.equal(response.status, 503);
          assert.deepEqual(JSON.parse(response.body), {
            outcome: "unavailable",
            recovery: "not-requested",
          });
          assert.equal(rich.next.length, 1);
        },
        (calls) =>
          optionalHost(calls, {
            next: async () => ({ outcome: "unavailable", recovery: "not-requested" }),
          }),
      );
    },
  );

  test(
    "rejects every other request shape without dispatching",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const bodies = [
            "{}",
            jsonBody({ revision: "rev-1" }),
            jsonBody({ resume: true }),
            jsonBody({ revision: "", resume: false }),
            jsonBody({ revision: "a".repeat(257), resume: false }),
            jsonBody({ revision: "rev\n1", resume: false }),
            jsonBody({ revision: "rev\t1", resume: false }),
            jsonBody({ revision: 7, resume: false }),
            jsonBody({ revision: "rev-1", resume: "false" }),
            jsonBody({ revision: "rev-1", resume: 0 }),
            jsonBody({ revision: "rev-1", resume: 1 }),
            jsonBody({ revision: "rev-1", resume: false, target: 3 }),
            jsonBody({ revision: "rev-1", resume: false, language: "en" }),
            "[]",
            "null",
            '"text"',
            "{",
          ];
          for (const body of bodies) {
            const response = await postRoute(
              origin,
              "/next",
              session.token,
              body,
            );
            assert.equal(
              response.status,
              400,
              `next body ${body.slice(0, 80)} must be refused`,
            );
          }
          assert.deepEqual(
            rich.next,
            [],
            "a refused request must never reach the host",
          );
        },
        (calls) =>
          optionalHost(calls, {
            next: async () => ({ outcome: "activated", recovery: "scheduled" }),
          }),
      );
    },
  );

  test(
    "returns 503 unavailable when the host has no next handler",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const response = await postRoute(
            origin,
            "/next",
            session.token,
            jsonBody({ revision: "rev-1", resume: false }),
          );
          assert.equal(response.status, 503);
          assert.deepEqual(JSON.parse(response.body), {
            outcome: "unavailable",
            recovery: "not-requested",
          });
          assert.deepEqual(rich.next, []);
        },
        (calls) => optionalHost(calls),
      );
    },
  );

  test(
    "returns 503 when the next reply is invalid or throws",
    { skip: CONTROL_PENDING },
    async () => {
      const replies: readonly (unknown | Error)[] = [
        undefined,
        null,
        { outcome: "activated", recovery: "bogus" },
        { outcome: "activated" },
        { outcome: "no-candidate", recovery: "scheduled" },
        { outcome: "unknown", recovery: "not-requested" },
        { outcome: "activated", recovery: "scheduled", extra: true },
        new Error("dispatch failed"),
      ];
      let index = 0;
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          for (const reply of replies) {
            const response = await postRoute(
              origin,
              "/next",
              session.token,
              jsonBody({ revision: "rev-1", resume: false }),
            );
            assert.equal(
              response.status,
              503,
              `next reply ${String(reply)} must fail closed`,
            );
            assert.deepEqual(JSON.parse(response.body), {
              outcome: "unavailable",
              recovery: "not-requested",
            });
          }
          assert.equal(rich.next.length, replies.length);
        },
        (calls) =>
          optionalHost(calls, {
            next: async () => {
              const reply = replies[index];
              index += 1;
              if (reply instanceof Error) throw reply;
              return reply;
            },
          }),
      );
    },
  );

  test(
    "requires the exact Origin, Host and live session",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const { launchToken } = readLauncher(directory);
          const session = await openSession(directory);
          const port = Number(new URL(origin).port);
          const attempts: Array<Record<string, string>> = [
            { Host: new URL(origin).host, Authorization: `Bearer ${session.token}` },
            ...[
              `http://localhost:${port}`,
              `http://127.0.0.1:${port + 1}`,
              "null",
              "https://evil.example",
            ].map((candidate) => ({
              Origin: candidate,
              Host: new URL(origin).host,
              Authorization: `Bearer ${session.token}`,
            })),
            ...[
              "evil.example",
              `127.0.0.1:${port + 1}`,
              `localhost:${port}`,
              `evil.example:${port}`,
            ].map((host) => ({
              Origin: origin,
              Host: host,
              Authorization: `Bearer ${session.token}`,
            })),
            { ...trustedHeaders(origin) },
            { ...trustedHeaders(origin), Authorization: "Bearer" },
            { ...trustedHeaders(origin), Authorization: "Basic abc" },
            { ...trustedHeaders(origin), Authorization: `Bearer ${launchToken}` },
            { ...trustedHeaders(origin), Authorization: `Bearer ${"0".repeat(43)}` },
          ];
          for (const headers of attempts) {
            const response = await send(origin, {
              method: "POST",
              path: "/next",
              headers,
              body: jsonBody({ revision: "rev-1", resume: false }),
            });
            assert.equal(
              response.status,
              403,
              `headers ${JSON.stringify(headers)} must be refused`,
            );
          }
          assert.deepEqual(rich.next, []);
        },
        (calls) =>
          optionalHost(calls, {
            next: async () => ({ outcome: "activated", recovery: "scheduled" }),
          }),
      );
    },
  );

  test(
    "does not renew the session or rewrite the launcher",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin }, clock) => {
          const session = await openSession(directory);
          const before = readLauncher(directory).launchToken;
          clock.advance(IDLE_WINDOW_MS - 1_000);

          const response = await postRoute(
            origin,
            "/next",
            session.token,
            jsonBody({ revision: "rev-1", resume: false }),
          );
          assert.equal(response.status, 200);
          assert.equal(
            readLauncher(directory).launchToken,
            before,
            "a next dispatch must not rewrite the launcher",
          );

          clock.advance(2_000);
          await assertSessionStatus(
            origin,
            "the session after a next dispatch",
            session.token,
            403,
          );
        },
        (calls) =>
          optionalHost(calls, {
            next: async () => ({ outcome: "activated", recovery: "scheduled" }),
          }),
      );
    },
  );

  test(
    "refuses an expired session before dispatching",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }, clock) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          clock.advance(IDLE_WINDOW_MS + 1);
          const response = await postRoute(
            origin,
            "/next",
            session.token,
            jsonBody({ revision: "rev-1", resume: false }),
          );
          assert.equal(response.status, 403);
          assert.deepEqual(rich.next, []);
        },
        (calls) =>
          optionalHost(calls, {
            next: async () => ({ outcome: "activated", recovery: "scheduled" }),
          }),
      );
    },
  );

  test(
    "refuses a dispatch whose session expires while the body is held",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }, clock) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const held = holdProtectedPost(
            origin,
            "/next",
            session.token,
            jsonBody({ revision: "rev-1", resume: true }),
            9,
          );
          await held.flushed;
          await yieldToServer();
          clock.advance(IDLE_WINDOW_MS + 1);
          held.finish();

          const response = await held.response;
          assert.equal(
            held.deniedBeforeBody(),
            false,
            "the held dispatch must not be refused before its body completes",
          );
          assert.equal(
            response.status,
            403,
            "a dispatch completed after expiry must be refused",
          );
          assert.deepEqual(
            rich.next,
            [],
            "an expired body must never dispatch",
          );
        },
        (calls) =>
          optionalHost(calls, {
            next: async () => ({ outcome: "activated", recovery: "scheduled" }),
          }),
      );
    },
  );
});

/* ------------------------------------------------------------------ */
/* route isolation                                                     */
/* ------------------------------------------------------------------ */

describe("optional host route isolation", () => {
  test(
    "dispatches each route to only its own host method",
    { skip: CONTROL_PENDING },
    async () => {
      let current: Record<string, unknown> = { ...HOST_PREFERENCES };
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);

          const view = await postRoute(origin, "/view", session.token, "{}");
          assert.equal(view.status, 200);
          assert.equal(rich.getPreferences, 1);
          assert.deepEqual(rich.switch, []);
          assert.deepEqual(rich.updatePreferences, []);
          assert.deepEqual(rich.next, []);

          const switchBody = { target: 2, revision: "rev-1", resume: false };
          const switched = await postRoute(
            origin,
            "/switch",
            session.token,
            jsonBody(switchBody),
          );
          assert.equal(switched.status, 200);
          assert.deepEqual(rich.switch, [switchBody]);
          assert.equal(rich.getPreferences, 1, "/switch must not read preferences");
          assert.deepEqual(rich.updatePreferences, []);
          assert.deepEqual(rich.next, []);

          const patched = await postRoute(
            origin,
            "/preferences",
            session.token,
            jsonBody({ language: "en" }),
          );
          assert.equal(patched.status, 200);
          assert.deepEqual(rich.updatePreferences, [{ language: "en" }]);
          assert.equal(rich.getPreferences, 1);
          assert.equal(rich.switch.length, 1);
          assert.deepEqual(rich.next, []);

          const nextBody = { revision: "rev-1", resume: true };
          const dispatched = await postRoute(
            origin,
            "/next",
            session.token,
            jsonBody(nextBody),
          );
          assert.equal(dispatched.status, 200);
          assert.deepEqual(rich.next, [nextBody]);
          assert.equal(rich.getPreferences, 1);
          assert.equal(rich.switch.length, 1);
          assert.equal(rich.updatePreferences.length, 1);
          assert.equal(current.language, "en", "the fake writer applies one patch");
        },
        (calls) =>
          optionalHost(calls, {
            getPreferences: async () => HOST_PREFERENCES,
            updatePreferences: async (patch) => {
              current = patchPreferences(current, patch);
              return current;
            },
            next: async () => ({ outcome: "activated", recovery: "scheduled" }),
          }),
      );
    },
  );

  test(
    "keeps the switch request and reply shape unchanged",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          const body = { target: 1, revision: "rev-1", resume: true };
          const response = await postRoute(
            origin,
            "/switch",
            session.token,
            jsonBody(body),
          );
          assert.equal(response.status, 200);
          assert.deepEqual(JSON.parse(response.body), {
            outcome: "activated",
            recovery: "scheduled",
          });
          assert.deepEqual(
            Object.keys(JSON.parse(response.body) as Record<string, unknown>).sort(),
            ["outcome", "recovery"],
            "the switch reply must carry exactly outcome and recovery",
          );
          assert.deepEqual(rich.switch, [body]);
          assert.equal(
            response.headers["x-rotation-language"],
            undefined,
            "a switch must not be decorated with preferences",
          );
          assert.equal(response.headers["x-rotation-automatic-traversal"], undefined);
          assert.equal(rich.getPreferences, 0);
          assert.deepEqual(rich.updatePreferences, []);
          assert.deepEqual(rich.next, []);
        },
        (calls) =>
          optionalHost(calls, {
            getPreferences: async () => HOST_PREFERENCES,
            updatePreferences: async (patch) =>
              patchPreferences(HOST_PREFERENCES, patch),
            next: async () => ({ outcome: "activated", recovery: "scheduled" }),
          }),
      );
    },
  );

  test(
    "rejects the other routes' bodies on /switch without dispatching",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(
        BASE_TIME,
        async ({ directory, origin, calls }) => {
          const rich = richCalls(calls);
          const session = await openSession(directory);
          for (const body of [
            { language: "en" },
            { automaticTraversal: true },
            { revision: "rev-1", resume: false },
            { target: 1, revision: "rev-1", resume: false, automaticTraversal: true },
          ]) {
            const response = await postRoute(
              origin,
              "/switch",
              session.token,
              jsonBody(body),
            );
            assert.equal(
              response.status,
              400,
              `switch body ${JSON.stringify(body)} must be refused`,
            );
          }
          assert.deepEqual(rich.switch, []);
          assert.equal(rich.getPreferences, 0);
          assert.deepEqual(rich.updatePreferences, []);
          assert.deepEqual(rich.next, []);
        },
        (calls) =>
          optionalHost(calls, {
            getPreferences: async () => HOST_PREFERENCES,
            updatePreferences: async (patch) =>
              patchPreferences(HOST_PREFERENCES, patch),
            next: async () => ({ outcome: "activated", recovery: "scheduled" }),
          }),
      );
    },
  );

  test(
    "rejects a host whose optional methods are not functions",
    { skip: CONTROL_PENDING },
    async () => {
      await withFlags(OPT_IN, async () => {
        const startDashboard = await loadStartDashboard();
        const base = {
          async view() {
            return VIEW_PAYLOAD;
          },
          async switch() {
            return { outcome: "activated", recovery: "scheduled" };
          },
        };
        for (const override of [
          { getPreferences: 1 },
          { updatePreferences: "patch" },
          { next: {} },
          { onClose: true },
        ]) {
          const directory = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
          const controller = new AbortController();
          try {
            await assert.rejects(() =>
              startDashboard(
                { ...base, ...override },
                directory,
                controller.signal,
              ),
            );
            assert.deepEqual(
              readdirSync(directory),
              [],
              "an invalid host must write nothing",
            );
          } finally {
            controller.abort();
            rmSync(directory, { recursive: true, force: true });
          }
        }
      });
    },
  );
});
