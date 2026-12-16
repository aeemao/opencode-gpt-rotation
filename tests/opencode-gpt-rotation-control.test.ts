/**
 * Control-surface contract for the opt-in manual-switch dashboard.
 *
 * Scope, and nothing else:
 * - `flags.ts` `dashboardEnabled()`: the opt-in needs the master
 *   `OPENAI_OAUTH_PATCHES` switch plus `OPENAI_OAUTH_DASHBOARD`.
 * - `dashboard-control.ts` `startDashboard(host, directory, signal)`: an
 *   owner-only launcher on a random loopback port, an authenticated JSON
 *   surface (`/bootstrap`, `/view`, `/switch`), a one-use launch capability,
 *   bounded bodies, exact Origin and Host, abort cleanup and no secrets.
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
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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

const FLAG_KEYS = ["OPENAI_OAUTH_PATCHES", "OPENAI_OAUTH_DASHBOARD"] as const;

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
  mode: number;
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
    mode: statSync(file).mode & 0o777,
  };
}

/** Wait for the post-exchange rotation, then read the fresh capability. */
async function waitForNewLauncher(
  directory: string,
  previous: string,
): Promise<{ origin: string; launchToken: string }> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(join(directory, LAUNCHER))) {
      const current = readLauncher(directory);
      if (current.launchToken !== previous) return current;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the launcher was not refreshed after an exchange");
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

/** Exchange the current one-use launch capability for a session bearer. */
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

/** Both switches on, the only state in which the surface may exist. */
const OPT_IN = {
  OPENAI_OAUTH_PATCHES: "1",
  OPENAI_OAUTH_DASHBOARD: "1",
} as const;

/** Start one dashboard in a temporary directory, then always tear it down. */
async function withDashboard(
  run: (flow: Flow) => Promise<void>,
  reply?: SwitchReply,
): Promise<void> {
  await withFlags(OPT_IN, async () => {
    const startDashboard = await loadStartDashboard();
    const directory = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
    const calls = newCalls();
    const controller = new AbortController();
    let handle: unknown;
    try {
      handle = await startDashboard(fakeHost(calls, reply), directory, controller.signal);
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
        const { mode } = readLauncher(directory);
        assert.equal(mode, 0o600, "the launcher must stay owner-only");
        assert.equal(
          statSync(directory).mode & 0o777,
          0o700,
          "the directory must stay owner-only",
        );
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
    "closes the listener and removes the launcher on abort",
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
          const { origin } = readLauncher(directory);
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
          assert.equal(
            existsSync(join(directory, LAUNCHER)),
            false,
            "the launcher must be revoked",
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
/* idle expiry (mocked timer)                                          */
/* ------------------------------------------------------------------ */

const IDLE_WINDOW_MS = 15 * 60_000;

type MockClock = {
  advance: (ms: number) => void;
  fire: () => Promise<void>;
};

/**
 * Capture the dashboard's own timers without waiting 15 real minutes.
 * Only the callbacks the controller registered are recorded; the real
 * timers are restored before any assertion polls the listener.
 */
async function withMockedTimers<T>(run: (clock: MockClock) => Promise<T>): Promise<T> {
  const realNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const realClearTimeout = globalThis.clearTimeout;
  const realClearInterval = globalThis.clearInterval;
  let now = realNow();
  type Entry = {
    callback: (...args: unknown[]) => void;
    args: unknown[];
    active: boolean;
    repeat: boolean;
  };
  const entries = new Map<object, Entry>();
  const record =
    (repeat: boolean) =>
    (callback: unknown, _delay?: unknown, ...args: unknown[]): object => {
      const handle: Record<string | symbol, unknown> = {
        ref: () => handle,
        unref: () => handle,
        hasRef: () => false,
        refresh: () => handle,
        [Symbol.toPrimitive]: () => 0,
      };
      entries.set(handle, {
        callback: callback as (...value: unknown[]) => void,
        args,
        active: true,
        repeat,
      });
      return handle;
    };
  const clear = (handle: unknown): void => {
    if (typeof handle === "object" && handle !== null) {
      const entry = entries.get(handle);
      if (entry) entry.active = false;
    }
  };
  Date.now = () => now;
  const globals = globalThis as Record<string, unknown>;
  globals.setTimeout = record(false);
  globals.setInterval = record(true);
  globals.clearTimeout = clear;
  globals.clearInterval = clear;
  try {
    return await run({
      advance(ms: number): void {
        now += ms;
      },
      async fire(): Promise<void> {
        for (const entry of [...entries.values()]) {
          if (!entry.active) continue;
          if (!entry.repeat) entry.active = false;
          try {
            entry.callback(...entry.args);
          } catch {
            /* a timer callback must not mask the assertion */
          }
        }
        await new Promise((resolve) => realSetTimeout(resolve, 25));
      },
    });
  } finally {
    Date.now = realNow;
    globals.setTimeout = realSetTimeout;
    globals.setInterval = realSetInterval;
    globals.clearTimeout = realClearTimeout;
    globals.clearInterval = realClearInterval;
  }
}

describe("dashboard control idle expiry", () => {
  test(
    "stops listening after fifteen idle minutes",
    { skip: CONTROL_PENDING },
    async () => {
      await withFlags(OPT_IN, async () => {
        const startDashboard = await loadStartDashboard();
        const directory = mkdtempSync(join(tmpdir(), "gpt-rotation-control-"));
        const controller = new AbortController();
        let handle: unknown;
        let origin = "";
        try {
          await withMockedTimers(async (clock) => {
            handle = await startDashboard(
              fakeHost(newCalls()),
              directory,
              controller.signal,
            );
            origin = readLauncher(directory).origin;
            const shell = await send(origin, { method: "GET", path: "/" });
            assert.equal(
              shell.status,
              200,
              "the dashboard must serve before it idles out",
            );
            clock.advance(IDLE_WINDOW_MS + 1);
            await clock.fire();
          });

          let reachable = true;
          for (let attempt = 0; attempt < 40 && reachable; attempt += 1) {
            reachable =
              (await sendSafely(origin, { method: "GET", path: "/" })).status !==
              undefined;
            if (reachable) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
          assert.equal(
            reachable,
            false,
            "the control surface must stop listening after fifteen idle minutes",
          );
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
        const before = readLauncher(directory).launchToken;
        const { token } = await bootstrap(directory);
        assert.notEqual(token, before, "the session token must differ from the capability");
        const rotated = await waitForNewLauncher(directory, before);
        assert.notEqual(
          rotated.launchToken,
          before,
          "the exchange must rotate the launch capability",
        );
      });
    },
  );

  test(
    "treats the launch capability as one-use",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboard(async ({ directory, origin }) => {
        const spent = readLauncher(directory).launchToken;
        await bootstrap(directory);
        const rotated = await waitForNewLauncher(directory, spent);

        const replay = await send(origin, {
          method: "POST",
          path: "/bootstrap",
          headers: {
            ...trustedHeaders(origin),
            Authorization: `Bearer ${spent}`,
          },
          body: "{}",
        });
        assert.equal(replay.status, 403, "a spent capability must not be reused");

        const fresh = await send(origin, {
          method: "POST",
          path: "/bootstrap",
          headers: {
            ...trustedHeaders(rotated.origin),
            Authorization: `Bearer ${rotated.launchToken}`,
          },
          body: "{}",
        });
        assert.equal(fresh.status, 200, "the refreshed capability must work");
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
    "rejects a bootstrap body that is not exactly {}",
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
        const spent = readLauncher(directory).launchToken;
        await bootstrap(directory);
        for (const token of [spent, "A".repeat(43), ""]) {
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
          "a refused navigation must not rotate the launcher",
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
 * displace a session: an invalid, expired, replayed or malformed launch is
 * refused and leaves every live session intact. Only `/switch` renews a
 * session, so `/view` can probe a token without changing the replacement order.
 *
 * `Date.now` is replaced for the duration of a case, so the 60 second launch
 * TTL and the 15 minute idle window are exercised with controlled timestamps
 * rather than sleeps; real timers stay intact because the launcher rotation and
 * the request round trips still have to complete.
 */
const LAUNCH_TTL_MS = 60_000;
const BASE_TIME = 1_700_000_000_000;
const STEP_MS = 10_000;

type FakeClock = Readonly<{ advance: (ms: number) => void }>;

/** Freeze `Date.now` before the dashboard starts, then always restore it. */
async function withDashboardAt(
  start: number,
  run: (flow: Flow, clock: FakeClock) => Promise<void>,
): Promise<void> {
  const realNow = Date.now;
  let current = start;
  Date.now = () => current;
  try {
    await withDashboard((flow) =>
      run(flow, {
        advance(ms: number): void {
          current += ms;
        },
      }),
    );
  } finally {
    Date.now = realNow;
  }
}

type ControlSession = Readonly<{ token: string; spentLaunch: string }>;

/** Exchange the current capability, then wait for the rotated launcher. */
async function openSession(directory: string): Promise<ControlSession> {
  const { launchToken } = readLauncher(directory);
  const { token } = await bootstrap(directory);
  await waitForNewLauncher(directory, launchToken);
  return { token, spentLaunch: launchToken };
}

/** `/view` is a read: it never renews, so a probe keeps the order unchanged. */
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

/** A refused exchange must leave every live session served. */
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
 * Open an authenticated `POST` and hold its body back. The server reads and
 * authenticates the headers, then waits for the rest, so the completion window
 * is explicit. `deniedBeforeBody()` reports whether a response arrived while the
 * body was still held, which lets a case prove that the request really was
 * authenticated before its body was completed instead of assuming it.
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
        await assertSessionStatus(origin, "the first session", first.token, 200);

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
    "refuses an invalid, malformed, replayed or expired launch at capacity without displacing a session",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }, clock) => {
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

        const replayed = await attemptBootstrap(origin, fourth.spentLaunch);
        assert.equal(replayed.status, 403, "a spent capability must stay spent");
        await assertEverySessionServed(origin, live, "a replayed capability");

        clock.advance(LAUNCH_TTL_MS + 1);
        const expiredLaunch = readLauncher(directory).launchToken;
        const expired = await attemptBootstrap(origin, expiredLaunch);
        assert.equal(expired.status, 403, "a capability older than sixty seconds must be refused");
        await waitForNewLauncher(directory, expiredLaunch);
        await assertEverySessionServed(origin, live, "an expired capability");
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
    "serves exactly one of two concurrent exchanges of the same capability",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }) => {
        const first = await openSession(directory);
        const second = await openSession(directory);
        const third = await openSession(directory);
        const fourth = await openSession(directory);

        const { launchToken } = readLauncher(directory);
        const results = await Promise.all([
          attemptBootstrap(origin, launchToken),
          attemptBootstrap(origin, launchToken),
        ]);

        const winners = results.filter((result) => result.status === 200);
        const losers = results.filter((result) => result.status !== 200);
        assert.equal(winners.length, 1, "a capability must be exchangeable exactly once");
        assert.equal(losers.length, 1, "the concurrent loser must be refused");
        assert.equal(losers[0].status, 403, "the concurrent loser must be unauthenticated");
        const winner = winners[0].token;
        assert.equal(typeof winner, "string", "the winning exchange must return a session");
        assert.match(
          winner as string,
          /^[A-Za-z0-9_-]{43}$/,
          "the winning session must be 256 bits of base64url",
        );

        await assertSessionStatus(origin, "the earliest tied session", first.token, 403);
        await assertSessionStatus(origin, "the second session", second.token, 200);
        await assertSessionStatus(origin, "the third session", third.token, 200);
        await assertSessionStatus(origin, "the fourth session", fourth.token, 200);
        await assertSessionStatus(origin, "the winning session", winner as string, 200);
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
         * well outside it. Every hop under the launch TTL opens directly; the
         * single long hop is crossed through the documented expiry path, since
         * the launch is only valid for sixty seconds.
         */
        const stale = await openSession(directory);
        clock.advance(59_000);
        const second = await openSession(directory);
        clock.advance(59_000);
        const third = await openSession(directory);
        clock.advance(59_000);
        const fourth = await openSession(directory);

        clock.advance(750_000);
        const expiredLaunch = readLauncher(directory).launchToken;
        const refused = await attemptBootstrap(origin, expiredLaunch);
        assert.equal(refused.status, 403, "the launch must have expired by now");
        await waitForNewLauncher(directory, expiredLaunch);
        await assertSessionStatus(origin, "the idle session", stale.token, 403);

        const fifth = await openSession(directory);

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
         * Tied frozen time: the renewing switch cannot lift `first` above its
         * peers, so `first` stays the earliest inserted session and is exactly
         * the one the next exchange replaces while its requests are in flight.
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
          "the held switch must be authenticated before its body is completed",
        );
        assert.equal(
          heldView.deniedBeforeBody(),
          false,
          "the held view must be authenticated before its body is completed",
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
    "refuses the launch capability at exactly sixty seconds",
    { skip: CONTROL_PENDING },
    async () => {
      await withDashboardAt(BASE_TIME, async ({ directory, origin, calls }, clock) => {
        const first = await openSession(directory);
        const second = await openSession(directory);
        const third = await openSession(directory);
        const fourth = await openSession(directory);
        const live = [first, second, third, fourth];

        /* The last rotation happened at the tied instant, so this is exactly TTL. */
        clock.advance(LAUNCH_TTL_MS);
        const boundary = await attemptBootstrap(
          origin,
          readLauncher(directory).launchToken,
        );
        assert.equal(
          boundary.status,
          403,
          "a capability must be dead at exactly sixty seconds",
        );
        await assertEverySessionServed(origin, live, "a launch at the sixty second boundary");
        assert.deepEqual(calls.switch, [], "an expired launch must never switch");
      });
    },
  );
});