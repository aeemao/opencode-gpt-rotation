/**
 * Opt-in manual-switch control (`dashboard-control.ts`) — gate surface only.
 *
 * Contract under test:
 *   startDashboard(host, directory, signal): Promise<DashboardHandle>
 *   DashboardHost = { view(): Promise<LiveView|undefined>, switch(request) }
 *   DashboardHandle = { close(): Promise<void> }
 *
 * The control must refuse to exist unless `OPENAI_OAUTH_DASHBOARD` is enabled,
 * must validate host, directory and signal before it sets anything up, and must
 * never begin listening when it refuses.
 *
 * Deliberately no socket is opened here: every case below is refused before
 * `listen()`, so nothing binds. The request-level behaviour behind the loopback
 * listener (capability exchange, HTTP trust checks, idle shutdown) is covered by
 * `opencode-gpt-rotation-control.test.ts`; the adapter half of the same contract
 * — the `DashboardHost` that `index.ts` hands to `startDashboard`, its view
 * revision, the single-use revision on switch, a bare switch that activates once
 * and sends nothing, the denial set and `provider.auth` corroboration — is
 * covered by the second half of this file, with `./dashboard-control.ts`
 * replaced for the `index.ts` parent only. No listener is created there either.
 */
import test, { afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import {
  startDashboard,
  type DashboardHost,
} from "../plugins/opencode-gpt-rotation/dashboard-control.ts";
import { RECOVERY_TEXT } from "../plugins/opencode-gpt-rotation/continuation.ts";

const FLAG = "OPENAI_OAUTH_DASHBOARD";
// The control surface needs the master patch switch as well: `dashboardEnabled`
// is `patchesEnabled() && <dashboard flag>`, so a dashboard-only case below
// would be disabled for the wrong reason unless both are set explicitly.
const MASTER = "OPENAI_OAUTH_PATCHES";
// `paths.ts` `privateStorageSupported()` reports win32 as unsupported unless
// this opt-in is present, and a started surface writes a launcher to disk. The
// key is set only where the platform actually consults it and restored after
// every case; on a POSIX platform it stays absent, as it is by default.
const STORAGE = "OPENAI_OAUTH_WIN32_STORAGE";
const STORAGE_VALUE = process.platform === "win32" ? "1" : undefined;

const liveView = {
  data: {
    startedAt: 0,
    updatedAt: 0,
    active: null,
    profiles: [],
    switches: [],
    unattributed: 0,
  },
  profiles: [],
  history: [],
  revision: "rev-1",
  recoverable: false,
};

const host: DashboardHost = {
  view: async () => liveView,
  switch: async () => ({ outcome: "stale" as const, recovery: "not-requested" as const }),
};

let saved: {
  master: string | undefined;
  dashboard: string | undefined;
  storage: string | undefined;
};

beforeEach(() => {
  saved = {
    master: process.env[MASTER],
    dashboard: process.env[FLAG],
    storage: process.env[STORAGE],
  };
  delete process.env[MASTER];
  delete process.env[FLAG];
  delete process.env[STORAGE];
});

afterEach(() => {
  for (const [key, value] of [
    [MASTER, saved.master],
    [FLAG, saved.dashboard],
    [STORAGE, saved.storage],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Set both gates explicitly; an omitted key stays unset, never `"undefined"`. */
function setFlags(values: {
  master?: string;
  dashboard?: string;
  storage?: string;
}): void {
  for (const [key, value] of [
    [MASTER, values.master],
    [FLAG, values.dashboard],
    [STORAGE, values.storage],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-gpt-rotation-dashboard-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const signal = () => new AbortController().signal;

// The real `startDashboard(host, directory, signal)` signature. Deliberately
// malformed hosts go through `invalidHost`, a single narrow cast, because
// refusing them is the behaviour under test.
const start = (value: DashboardHost, dir: string, abort: AbortSignal) =>
  startDashboard(value, dir, abort);

const invalidHost = (value: unknown): DashboardHost => value as DashboardHost;

describe("opt-in gate", () => {
  test("refuses to start without OPENAI_OAUTH_DASHBOARD", async () => {
    await withDir(async (dir) => {
      // Master switch on, dashboard flag absent: the dashboard flag is the gate.
      setFlags({ master: "1" });
      await assert.rejects(
        start(host, join(dir, "control"), signal()),
        /Dashboard disabled/,
      );
    });
  });

  test("treats an explicit 0 as disabled", async () => {
    await withDir(async (dir) => {
      for (const value of ["0", "false", "yes"]) {
        setFlags({ master: "1", dashboard: value });
        await assert.rejects(
          start(host, join(dir, "control"), signal()),
          /Dashboard disabled/,
          `OPENAI_OAUTH_DASHBOARD=${JSON.stringify(value)} must not enable the surface`,
        );
      }
      // Same value, master switch off: both flags are required together.
      setFlags({ dashboard: "1" });
      await assert.rejects(
        start(host, join(dir, "control"), signal()),
        /Dashboard disabled/,
        "the dashboard flag alone must not enable the surface",
      );
    });
  });

  test("creates no directory and no launcher while disabled", async () => {
    await withDir(async (dir) => {
      setFlags({ master: "1" });
      const target = join(dir, "control");
      await assert.rejects(start(host, target, signal()), /Dashboard disabled/);
      assert.deepEqual(
        await readdir(dir),
        [],
        "a disabled surface must create neither its directory nor its launcher",
      );
    });
  });
});

describe("argument validation before listen", () => {
  // Both gates are on in every case here, so each refusal comes from the
  // argument check and not from the opt-in gate. The win32 storage opt-in is
  // part of "on": a started surface writes its launcher to disk.
  const enabled = () =>
    setFlags({ master: "1", dashboard: "1", storage: STORAGE_VALUE });

  test("rejects a host without view", async () => {
    await withDir(async (dir) => {
      enabled();
      await assert.rejects(
        start(invalidHost({ switch: host.switch }), join(dir, "c"), signal()),
        /Invalid dashboard host/,
      );
      assert.deepEqual(
        await readdir(dir),
        [],
        "a refused host must not create the launcher directory",
      );
    });
  });

  test("rejects a host without switch", async () => {
    await withDir(async (dir) => {
      enabled();
      await assert.rejects(
        start(invalidHost({ view: host.view }), join(dir, "c"), signal()),
        /Invalid dashboard host/,
      );
      assert.deepEqual(
        await readdir(dir),
        [],
        "a refused host must not create the launcher directory",
      );
    });
  });

  test("rejects a relative directory", async () => {
    await withDir(async (dir) => {
      enabled();
      for (const value of ["relative/dashboard", ""]) {
        await assert.rejects(
          start(host, value, signal()),
          /Invalid dashboard directory/,
          `directory ${JSON.stringify(value)} must be refused`,
        );
      }
      assert.deepEqual(
        await readdir(dir),
        [],
        "a refused directory must not create the launcher directory",
      );
    });
  });

  test("rejects an already-aborted signal", async () => {
    await withDir(async (dir) => {
      enabled();
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        start(host, join(dir, "c"), controller.signal),
        /Dashboard aborted/,
      );
      assert.deepEqual(
        await readdir(dir),
        [],
        "an aborted start must not create the launcher directory",
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Adapter wiring: the DashboardHost that `index.ts` builds.
//
// `./dashboard-control.ts` is replaced — for the `index.ts` parent only, never
// for this file — by a stub whose `startDashboard` records the host and returns
// a no-op handle, so the adapter's own view/switch behaviour is exercised
// without a socket, an SDK call or a model request. `@opencode/plugin`,
// `./usage.ts` and `./reporting.ts` are stubbed as in
// `opencode-gpt-rotation.test.ts` so no credential, file, notification or
// provider is touched.
//
// The host contract (from `dashboard-control.ts` and AGENTS.md):
//   - `view()` returns a revision that every switch must present;
//   - a revision is single-use, so a reused one is refused without activating;
//   - `switch({target, revision, resume:false})` activates at most once and
//     sends no message at all;
//   - a failure outside the trigger set (403, country/region, network, generic
//     rate limit, any unattributed failure) never activates;
//   - `provider.auth` activates only with the documented corroboration.
//
// Fixture capture is asserted with an explicit diagnostic, so an adapter that
// never calls `startDashboard` fails here by name instead of with `undefined`.
// ---------------------------------------------------------------------------

const DASHBOARD_STUB_URL = "stub:dashboard-control";
const ADAPTER_PLUGIN_STUB_URL = "stub:adapter-plugin";
const ADAPTER_REPORTING_STUB_URL = "stub:adapter-reporting";
const ADAPTER_USAGE_STUB_URL = "stub:adapter-usage";

const SHARED_GATE = Symbol.for("openai-oauth-rotation.v1");
const DASHBOARD_HOST_KEY = Symbol.for(
  "opencode-gpt-rotation.test.dashboard-host",
);
const DASHBOARD_EVENTS_KEY = Symbol.for(
  "opencode-gpt-rotation.test.dashboard-events",
);
const DASHBOARD_ERRORS_KEY = Symbol.for(
  "opencode-gpt-rotation.test.dashboard-errors",
);
const DASHBOARD_NUMBERS_KEY = Symbol.for(
  "opencode-gpt-rotation.test.dashboard-numbers",
);
const DASHBOARD_PREFS_KEY = Symbol.for(
  "opencode-gpt-rotation.test.dashboard-preferences",
);

const ADAPTER_PLUGIN_SOURCE = `
const generic = new Proxy(function () {}, {
  get: () => generic,
  apply: () => generic,
});
export const Plugin = { define: (plugin) => plugin };
export const Connection = generic;
export const Credential = generic;
export const Integration = generic;
export const Model = generic;
export const Provider = generic;
export const Agent = generic;
export const Command = generic;
export const Location = generic;
export const Mcp = generic;
export const PersistentPty = generic;
export const Reference = generic;
export const Rpc = generic;
export const Skill = generic;
export const Vcs = generic;
export const WebSearch = generic;
export const Worktree = generic;
export default { define: (plugin) => plugin };
`;

const ADAPTER_REPORTING_SOURCE = `
const EVENTS_KEY = Symbol.for("opencode-gpt-rotation.test.dashboard-events");
function record(event) {
  const events = globalThis[EVENTS_KEY];
  if (Array.isArray(events)) events.push(event);
}
export function formatEvidence() { return ""; }
export function createReporter() { return async (event) => record(event); }
export function localReporter() { return async (event) => record(event); }
export default { formatEvidence, createReporter, localReporter };
`;

const ADAPTER_USAGE_SOURCE = `
const ERRORS_KEY = Symbol.for("opencode-gpt-rotation.test.dashboard-errors");
const NUMBERS_KEY = Symbol.for("opencode-gpt-rotation.test.dashboard-numbers");
function errors() {
  const list = globalThis[ERRORS_KEY];
  return Array.isArray(list) ? list : [];
}
// Canonical preference state of this fixture. A dashboard-enabled plugin reads
// it once at start; without the two methods the control treats preferences as
// unavailable and fails closed, suppressing every automatic rotation.
const PREFS_KEY = Symbol.for("opencode-gpt-rotation.test.dashboard-preferences");
const DEFAULT_PREFERENCES = Object.freeze({
  language: "en",
  automaticTraversal: true,
});
function canonicalPreferences(value) {
  const source = value !== null && typeof value === "object" ? value : {};
  return {
    language: source.language === "ru" ? "ru" : "en",
    automaticTraversal: source.automaticTraversal !== false,
  };
}
function mergePreferencePatch(current, patch) {
  const source = patch !== null && typeof patch === "object" ? patch : {};
  return {
    language:
      source.language === "ru"
        ? "ru"
        : source.language === "en"
          ? "en"
          : current.language,
    automaticTraversal:
      typeof source.automaticTraversal === "boolean"
        ? source.automaticTraversal
        : current.automaticTraversal,
  };
}
function makeUsage() {
  let attempts = 0;
  let handles = 0;
  const override = globalThis[PREFS_KEY];
  let preferences = canonicalPreferences(
    override === undefined ? DEFAULT_PREFERENCES : override,
  );
  return {
    inventory() {},
    profileNumbers(ids) {
      const list = Array.isArray(ids) ? [...ids] : [];
      const lookup = globalThis[NUMBERS_KEY];
      if (typeof lookup === "function") return lookup(list);
      return list.map((_id, index) => index + 1);
    },
    terminal() {},
    switched() {},
    beginAuto() {
      attempts += 1;
      return attempts;
    },
    finishAuto() {},
    recordError(entry) {
      handles += 1;
      errors().push({ kind: "record", handle: handles, entry });
      return handles;
    },
    updateError(handle, entry) {
      errors().push({ kind: "update", handle, entry });
    },
    async getPreferences() {
      return canonicalPreferences(preferences);
    },
    async updatePreferences(patch) {
      // One-field patch merged over the current value. A malformed patch leaves
      // it unchanged; the control validates the canonical result again.
      preferences = canonicalPreferences(
        mergePreferencePatch(preferences, patch),
      );
      return canonicalPreferences(preferences);
    },
    async flush() {},
  };
}
export function createUsage() { return makeUsage(); }
export function localUsage() { return makeUsage(); }
export function createUsageObserver() { return makeUsage(); }
export function localUsageObserver() { return makeUsage(); }
export default Object.assign(() => makeUsage(), {
  createUsage,
  localUsage,
  createUsageObserver,
  localUsageObserver,
});
`;

// Captures the host and never listens: the handle is a no-op whose close count
// is observable, so a test can prove the adapter cleans the surface up.
const DASHBOARD_STUB_SOURCE = `
const HOST_KEY = Symbol.for("opencode-gpt-rotation.test.dashboard-host");
export async function startDashboard(host, directory, signal) {
  const captured = { host, directory, signal, closed: 0 };
  globalThis[HOST_KEY] = captured;
  return {
    async close() {
      captured.closed += 1;
    },
  };
}
export default { startDashboard };
`;

// Exact file URL of the adapter entry point, query stripped. `import.meta.url`
// carries the same encoding the dynamic import below produces, so a resolved
// parent of `index.ts?dashboard=N` matches and nothing else does: never this
// file's static import of `./dashboard-control.ts`, never a same-named module
// in another directory and never a bare package specifier.
const ADAPTER_ENTRY_URL = new URL(
  "../plugins/opencode-gpt-rotation/index.ts",
  import.meta.url,
).href;

const isAdapterParent = (parentURL: unknown): boolean =>
  typeof parentURL === "string" &&
  parentURL.split("?")[0] === ADAPTER_ENTRY_URL;

// The SDK stub is for the plugin directory only: inside it, a bare
// `@opencode/plugin` import is the adapter's dependency; anywhere else (this
// file, the runtime, an installed package) it must resolve normally.
const ADAPTER_DIRECTORY_URL = new URL(
  "../plugins/opencode-gpt-rotation/",
  import.meta.url,
).href;

const isAdapterModule = (parentURL: unknown): boolean =>
  typeof parentURL === "string" &&
  parentURL.split("?")[0].startsWith(ADAPTER_DIRECTORY_URL);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      isAdapterModule(context.parentURL) &&
      (specifier === "@opencode/plugin" ||
        specifier === "@opencode-ai/plugin" ||
        specifier.startsWith("@opencode/plugin/") ||
        specifier.startsWith("@opencode-ai/plugin/v2/promise"))
    ) {
      return { url: ADAPTER_PLUGIN_STUB_URL, shortCircuit: true };
    }
    const parent = isAdapterParent(context.parentURL);
    if (parent && specifier === "./dashboard-control.ts") {
      return { url: DASHBOARD_STUB_URL, shortCircuit: true };
    }
    if (parent && specifier === "./reporting.ts") {
      return { url: ADAPTER_REPORTING_STUB_URL, shortCircuit: true };
    }
    if (parent && specifier === "./usage.ts") {
      return { url: ADAPTER_USAGE_STUB_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === ADAPTER_PLUGIN_STUB_URL) {
      return { format: "module", source: ADAPTER_PLUGIN_SOURCE, shortCircuit: true };
    }
    if (url === DASHBOARD_STUB_URL) {
      return { format: "module", source: DASHBOARD_STUB_SOURCE, shortCircuit: true };
    }
    if (url === ADAPTER_REPORTING_STUB_URL) {
      return {
        format: "module",
        source: ADAPTER_REPORTING_SOURCE,
        shortCircuit: true,
      };
    }
    if (url === ADAPTER_USAGE_STUB_URL) {
      return { format: "module", source: ADAPTER_USAGE_SOURCE, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

type CapturedHost = {
  view(): Promise<{
    data: Record<string, unknown>;
    profiles: ReadonlyArray<{ number: number; selectable: boolean }>;
    history: readonly unknown[];
    revision: string;
    recoverable: boolean;
  }>;
  switch(request: {
    target: number;
    revision: string;
    resume: boolean;
  }): Promise<{ outcome: string; recovery: string }>;
  /**
   * Optional preference and traversal actions of the same host contract. They
   * are declared optional because an older adapter omits them; a test that
   * exercises one must check `typeof` first so missing wiring is reported by
   * name rather than as a `TypeError`.
   */
  getPreferences?(): Promise<unknown>;
  updatePreferences?(patch: unknown): Promise<unknown>;
  next?(request: {
    revision: string;
    resume: boolean;
  }): Promise<{ outcome: string; recovery: string }>;
};

type CapturedDashboard = {
  host: CapturedHost;
  directory: string;
  signal: AbortSignal;
  closed: number;
};

type AdapterEventStream = {
  push(event: unknown): void;
  close(): void;
};

type AdapterSession = {
  captured: CapturedDashboard | undefined;
  activated: string[];
  prompts: unknown[];
  commands: unknown[];
  stream: AdapterEventStream;
  statuses: Record<string, string>;
  modelRequest(sessionID: string): Promise<void>;
  settle(ms?: number): Promise<void>;
  events(): unknown[];
  errors(): Array<Record<string, unknown>>;
};

const adapterSettle = (ms = 25) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function createAdapterStream(): AdapterEventStream {
  const queue: unknown[] = [];
  const waiters: Array<(result: IteratorResult<unknown>) => void> = [];
  let closed = false;
  return {
    push(event: unknown) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: event, done: false });
      else queue.push(event);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const waiter of waiters.splice(0)) {
        waiter({ value: undefined, done: true });
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<unknown>> {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift(), done: false });
          }
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise<IteratorResult<unknown>>((resolve) => {
            waiters.push(resolve);
          });
        },
        return(): Promise<IteratorResult<unknown>> {
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  } as AdapterEventStream & { [Symbol.asyncIterator](): AsyncIterator<unknown> };
}

const adapterConnection = (id: string) => ({
  type: "credential",
  id,
  label: id.toUpperCase(),
  method: "oauth",
});

const ADAPTER_CONNECTION_IDS = ["a", "b", "c"] as const;

/** What `ctx.session.get` / `ctx.session.context` return for one session. */
type AdapterSessionMock = {
  get?: unknown;
  context?: unknown;
};

type AdapterEnvOptions = {
  nestedStatus?: string | undefined;
  /**
   * Mutable per-connection nested status. A healthy OAuth connection omits
   * `status` entirely, so an id absent from this map carries no `status` field;
   * the inventory returned by `integration.get` reads the map on every call, so
   * a test can prove the confirmation read is fresh by changing it after the
   * model request.
   */
  connectionStatus?: Record<string, string> | undefined;
  sessionMock?: ((sessionID: string) => AdapterSessionMock | undefined) | undefined;
  /** Initial stored preferences of this fixture, read once at plugin setup. */
  preferences?:
    | { language?: "en" | "ru"; automaticTraversal?: boolean }
    | undefined;
  /**
   * Optional delivery behaviour of `ctx.session.prompt`. The harness still
   * records the attempt before delegating, so a failure can be distinguished
   * from a request that was never made.
   */
  promptImpl?: ((input: unknown) => unknown | Promise<unknown>) | undefined;
};

function createAdapterEnv(options: AdapterEnvOptions) {
  const activated: string[] = [];
  const prompts: unknown[] = [];
  const commands: unknown[] = [];
  const hooks: Array<{
    name: string;
    cb: (input: unknown) => unknown;
    options: unknown;
  }> = [];
  const stream = createAdapterStream();
  const statuses: Record<string, string> = options.connectionStatus ?? {};
  // `connections` is built per call from the live `statuses` map: an inventory
  // read is never a cached array handed out once at setup.
  const connections = () =>
    ADAPTER_CONNECTION_IDS.map((id) => {
      const base = adapterConnection(id);
      const status = statuses[id];
      return status === undefined ? base : { ...base, status: { status } };
    });
  const state = { activeID: "a" };
  const sessionIDOf = (input: unknown): string => {
    const value =
      typeof input === "object" && input !== null
        ? (input as { sessionID?: unknown }).sessionID
        : undefined;
    return typeof value === "string" ? value : "";
  };

  const ctx: Record<string, unknown> = {
    app: { log: async () => undefined },
    location: { directory: "/" },
    options: {},
    event: {
      subscribe: (_options?: unknown) => stream,
    },
    session: {
      hook: async (
        name: string,
        cb: (input: unknown) => unknown,
        hookOptions?: unknown,
      ) => {
        hooks.push({ name, cb, options: hookOptions });
        return { dispose: async () => undefined };
      },
      get: async (input: unknown) =>
        options.sessionMock?.(sessionIDOf(input))?.get,
      context: async (input: unknown) =>
        options.sessionMock?.(sessionIDOf(input))?.context,
      prompt: async (input: unknown) => {
        prompts.push(input);
        if (options.promptImpl !== undefined) {
          return await options.promptImpl(input);
        }
        return undefined;
      },
      command: async (input: unknown) => {
        commands.push(input);
        return undefined;
      },
    },
    integration: {
      get: async (input: { integrationID?: string }) => {
        assert.equal(input?.integrationID, "openai");
        const info = {
          id: "openai",
          name: "OpenAI",
          methods: [],
          connections: connections(),
        };
        return { location: { directory: "/" }, data: info, ...info };
      },
      connection: {
        active: async (integrationID: string) => {
          assert.equal(integrationID, "openai");
          return connections().find((entry) => entry.id === state.activeID);
        },
        resolve: async () => undefined,
        status: async () =>
          options.nestedStatus === undefined
            ? undefined
            : { status: { status: options.nestedStatus } },
      },
      reload: async () => undefined,
    },
    credential: {
      activate: async (input: string | { credentialID?: string }) => {
        const id = typeof input === "string" ? input : input?.credentialID;
        assert.equal(typeof id, "string");
        activated.push(id as string);
        state.activeID = id as string;
      },
      list: async () => connections(),
    },
    storage: {
      get: async () => undefined,
      set: async () => undefined,
    },
  };

  const modelRequest = async (
    sessionID: string,
    assistantMessageID = "",
    variant?: string,
  ) => {
    const hook = hooks.find((entry) => entry.name === "model.request");
    assert.ok(hook, "expected a model.request hook");
    await hook.cb({
      sessionID,
      agent: "build",
      model: {
        providerID: "openai",
        id: "gpt-5",
        ...(variant !== undefined ? { variant } : {}),
      },
      kind: "primary",
      headers: {},
      ...(assistantMessageID.length > 0 ? { assistantMessageID } : {}),
    });
  };

  return {
    ctx,
    activated,
    prompts,
    commands,
    stream,
    statuses,
    modelRequest,
    settle: adapterSettle,
    events: (): unknown[] => {
      const recorded = Reflect.get(globalThis, DASHBOARD_EVENTS_KEY);
      return Array.isArray(recorded) ? [...recorded] : [];
    },
    errors: (): Array<Record<string, unknown>> => {
      const recorded = Reflect.get(globalThis, DASHBOARD_ERRORS_KEY);
      return Array.isArray(recorded) ? [...recorded] : [];
    },
  };
}

let adapterInstance = 0;

async function loadAdapterForDashboard() {
  const url = new URL(
    "../plugins/opencode-gpt-rotation/index.ts",
    import.meta.url,
  );
  url.search = `?dashboard=${(adapterInstance += 1)}`;
  return await import(url.href);
}

const ADAPTER_ENV_KEYS = [
  "OPENAI_OAUTH_PATCHES",
  "OPENAI_OAUTH_DASHBOARD",
] as const;

// Every root `paths.ts` resolves the plugin data directory from. The adapter
// under test reads `rotation-flags.json` from that directory, so pointing all
// of them at a throwaway folder both hides this machine's file (which enables
// `authGuard` / `win32Storage`) and keeps `guard.json`, `usage.json` and
// `rotation.log` inside the temp tree.
const DATA_DIR_ENV_KEYS = ["LOCALAPPDATA", "HOME", "XDG_STATE_HOME"] as const;

async function withAdapterEnv<T>(
  values: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T>,
): Promise<T> {
  const keys = [...ADAPTER_ENV_KEYS, ...DATA_DIR_ENV_KEYS];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  const dataRoot = await mkdtemp(
    join(tmpdir(), "opencode-gpt-rotation-adapter-"),
  );
  try {
    for (const key of keys) delete process.env[key];
    for (const key of DATA_DIR_ENV_KEYS) process.env[key] = dataRoot;
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dataRoot, { recursive: true, force: true });
  }
}

async function withAdapter<T>(
  options: AdapterEnvOptions & { env?: Record<string, string> },
  fn: (session: AdapterSession) => Promise<T>,
): Promise<T> {
  const values: Record<string, string | undefined> = {
    OPENAI_OAUTH_PATCHES: "1",
    OPENAI_OAUTH_DASHBOARD: "1",
    ...options.env,
  };
  return await withAdapterEnv(values, async () => {
    Reflect.deleteProperty(globalThis, SHARED_GATE);
    Reflect.set(globalThis, DASHBOARD_HOST_KEY, undefined);
    Reflect.set(globalThis, DASHBOARD_EVENTS_KEY, []);
    Reflect.set(globalThis, DASHBOARD_ERRORS_KEY, []);
    Reflect.set(globalThis, DASHBOARD_NUMBERS_KEY, (ids: readonly string[]) =>
      ids.map((_id, index) => index + 1),
    );
    Reflect.set(globalThis, DASHBOARD_PREFS_KEY, {
      language: options.preferences?.language ?? "en",
      automaticTraversal: options.preferences?.automaticTraversal ?? true,
    });

    const env = createAdapterEnv(options);
    const mod = await loadAdapterForDashboard();
    const plugin = (mod as { default?: { setup?: unknown } }).default;
    assert.equal(
      typeof plugin?.setup,
      "function",
      "index.ts must export a plugin with setup()",
    );

    let cleanup: unknown;
    try {
      cleanup = await (plugin as { setup(input: unknown): unknown }).setup(
        env.ctx,
      );
      const captured = Reflect.get(globalThis, DASHBOARD_HOST_KEY) as
        | CapturedDashboard
        | undefined;
      return await fn({ ...env, captured });
    } finally {
      env.stream.close();
      if (typeof cleanup === "function") await cleanup();
      Reflect.deleteProperty(globalThis, SHARED_GATE);
    }
  });
}

function requireHost(
  captured: CapturedDashboard | undefined,
): CapturedDashboard {
  assert.ok(
    captured !== undefined,
    "index.ts never called startDashboard with a dashboard host: the adapter has no './dashboard-control.ts' wiring, so the host fixture was never captured",
  );
  return captured;
}

function adapterStepStarted(
  sessionID: string,
  assistantMessageID: string,
  variant?: string,
  credentialID?: string,
) {
  return {
    id: `evt-${sessionID}-${assistantMessageID}-started`,
    created: Date.now(),
    type: "session.step.started",
    data: {
      sessionID,
      assistantMessageID,
      agent: "build",
      model: {
        providerID: "openai",
        id: "gpt-5",
        ...(variant !== undefined ? { variant } : {}),
      },
      ...(credentialID !== undefined ? { credentialID } : {}),
      started: Date.now(),
    },
  };
}

function adapterStepFailed(
  sessionID: string,
  assistantMessageID: string,
  error: Record<string, unknown>,
) {
  return {
    id: `evt-${sessionID}-${assistantMessageID}-failed-${String(error.type)}`,
    created: Date.now(),
    type: "session.step.failed",
    data: { sessionID, assistantMessageID, error },
  };
}

// Every failure class the adapter observes becomes one allowlisted
// `observed-error` record: `session.*.failed` maps to `step`/`execution`/
// `tool`/`compaction`, a scheduled retry to `retry`. Nothing else from the
// event may reach the reporter.
const OBSERVED_CAUSES: ReadonlySet<string> = new Set([
  "quota",
  "workspace-quota",
  "account-needs-auth",
  "account-invalid-user",
  "account-invalid-context",
  "region-restricted",
  "forbidden",
  "transport",
  "timeout",
  "rate-limit",
  "provider-error",
  "auth-unconfirmed",
  "invalid-error",
  "unknown",
]);

const OBSERVED_KEYS: ReadonlySet<string> = new Set([
  "reason",
  "source",
  "cause",
  "profile",
]);

// Non-empty, obviously fake canaries for the two leak surfaces: the bearer
// text inside the error message and the account address. An empty canary would
// make `includes("")` true for every record, so each one must be a real
// substring of what is injected below.
const SENSITIVE_TOKEN = "canary-token-not-a-secret-7f3c";
const SENSITIVE_EMAIL = "alice@example.com";
const SENSITIVE_MESSAGE = `rate limited for ${SENSITIVE_EMAIL} token=${SENSITIVE_TOKEN}`;

function observedErrors(adapter: AdapterSession): Array<Record<string, unknown>> {
  return adapter
    .events()
    .filter(
      (event): event is Record<string, unknown> =>
        typeof event === "object" &&
        event !== null &&
        (event as { reason?: unknown }).reason === "observed-error",
    );
}

async function waitForObserved(
  adapter: AdapterSession,
  count: number,
  attempt = 0,
): Promise<Array<Record<string, unknown>>> {
  const found = observedErrors(adapter);
  if (found.length >= count) return found;
  assert.ok(
    attempt < 200,
    `expected ${count} observed-error records, saw ${found.length}`,
  );
  await adapter.settle(10);
  return await waitForObserved(adapter, count, attempt + 1);
}

// A `provider.auth` failure with no parsed response body: the only way it can
// rotate is the fresh nested `connection.status.status === 'needs_auth'` read.
const AUTH_ERROR = { type: "provider.auth", message: "authentication failed" };

// A quota failure is an already-confirmed rotation cause, so it is the only
// failure the switch-and-resume surface may resume without a second
// confirmation step (audit fix1: resume requires `evidence.cause`).
const QUOTA_ERROR = {
  type: "provider.chatgpt-limit",
  message: "quota exhausted",
};

const assistantID = (sessionID: string) => `m-${sessionID}`;

/**
 * Strongly attributed terminal failure: the model request completes, the step
 * starts and is bound to that request, then the step fails terminally.
 */
async function failBoundStep(
  adapter: AdapterSession,
  sessionID: string,
  error: Record<string, unknown>,
): Promise<void> {
  await adapter.modelRequest(sessionID);
  adapter.stream.push(adapterStepStarted(sessionID, assistantID(sessionID)));
  await adapter.settle(10);
  adapter.stream.push(
    adapterStepFailed(sessionID, assistantID(sessionID), error),
  );
  await adapter.settle(40);
}

async function waitForPrompts(
  adapter: AdapterSession,
  count: number,
  attempt = 0,
): Promise<unknown[]> {
  if (adapter.prompts.length >= count) return [...adapter.prompts];
  assert.ok(
    attempt < 400,
    `expected ${count} prompt(s), saw ${adapter.prompts.length}`,
  );
  await adapter.settle(10);
  return await waitForPrompts(adapter, count, attempt + 1);
}

/**
 * A valid idle-session snapshot whose only turn is the failed assistant step
 * of `sessionID` after its user message, as the recovery inspection expects.
 */
function recoverySessionMockFor(
  sessionID: string,
  failedAssistantMessageID: string,
  variant?: string,
) {
  const model = {
    providerID: "openai",
    id: "gpt-5",
    ...(variant !== undefined ? { variant } : {}),
  };
  return {
    get: {
      id: sessionID,
      agent: "build",
      model,
      time: { idle: Date.now() },
    },
    context: {
      messages: [
        { role: "user", id: `u-${sessionID}` },
        {
          role: "assistant",
          id: failedAssistantMessageID,
          agent: "build",
          model,
          content: [],
          finish: "error",
        },
      ],
    },
  };
}

function recoverySessionMock(sessionID: string) {
  return recoverySessionMockFor(sessionID, assistantID(sessionID));
}

describe("adapter dashboard host", () => {
  test(
    "hands startDashboard an absolute directory and a host whose view carries a revision",
    { timeout: 5000 },
    async () => {
      await withAdapter({}, async (adapter) => {
        const captured = requireHost(adapter.captured);
        assert.ok(
          isAbsolute(captured.directory),
          `dashboard directory must be absolute, got ${captured.directory}`,
        );
        assert.ok(
          captured.signal instanceof AbortSignal,
          "the adapter must pass its own abort signal to the control surface",
        );

        const view = await captured.host.view();
        assert.equal(typeof view.revision, "string");
        assert.ok(view.revision.length > 0, "a view must carry a revision");
        assert.ok(Array.isArray(view.profiles), "a view must list profiles");
        assert.equal(
          typeof view.recoverable,
          "boolean",
          "a view must state whether a resume is offered",
        );
      });
    },
  );

  test(
    "switch({target, revision, resume:false}) activates exactly once and sends no prompt",
    { timeout: 5000 },
    async () => {
      await withAdapter({}, async (adapter) => {
        const captured = requireHost(adapter.captured);
        const view = await captured.host.view();

        const reply = await captured.host.switch({
          target: 2,
          revision: view.revision,
          resume: false,
        });

        assert.equal(reply.outcome, "activated");
        assert.equal(reply.recovery, "not-requested");
        assert.deepEqual(adapter.activated, ["b"]);
        assert.equal(
          adapter.prompts.length,
          0,
          "a bare switch must send no prompt",
        );
        assert.equal(
          adapter.commands.length,
          0,
          "a bare switch must run no command",
        );
      });
    },
  );

  test(
    "a reused revision is refused with 'stale' and never activates a second profile",
    { timeout: 5000 },
    async () => {
      await withAdapter({}, async (adapter) => {
        const captured = requireHost(adapter.captured);
        const view = await captured.host.view();
        const first = await captured.host.switch({
          target: 2,
          revision: view.revision,
          resume: false,
        });
        assert.equal(first.outcome, "activated");

        const reused = await captured.host.switch({
          target: 3,
          revision: view.revision,
          resume: false,
        });
        assert.equal(reused.outcome, "stale");
        assert.deepEqual(
          adapter.activated,
          ["b"],
          "a consumed revision must not activate again",
        );
        assert.equal(adapter.prompts.length, 0);

        const next = await captured.host.view();
        assert.notEqual(
          next.revision,
          view.revision,
          "a consumed revision must not be reissued by the next view",
        );
      });
    },
  );

  test(
    "never activates on a non-step, country, region, network or rate-limited failure",
    { timeout: 8000 },
    async () => {
      await withAdapter({}, async (adapter) => {
        requireHost(adapter.captured);
        const denied = [
          "provider.country-blocked",
          "provider.region-restricted",
          "provider.network",
          "provider.rate-limit",
          "provider.internal",
        ];
        for (const [index, type] of denied.entries()) {
          const sessionID = `s-deny-${index}`;
          const messageID = `m-deny-${index}`;
          await adapter.modelRequest(sessionID);
          adapter.stream.push(adapterStepStarted(sessionID, messageID));
          await adapter.settle(10);
          adapter.stream.push(
            adapterStepFailed(sessionID, messageID, {
              type,
              message: "denied",
            }),
          );
          await adapter.settle(20);
          assert.deepEqual(adapter.activated, [], `${type} must not activate`);
        }

        // A quota failure with no terminal step is unattributable: logged only.
        adapter.stream.push(
          adapterStepFailed("s-orphan", "m-orphan", {
            type: "provider.chatgpt-limit",
            message: "quota exhausted",
          }),
        );
        await adapter.settle(25);
        assert.deepEqual(
          adapter.activated,
          [],
          "a failure outside a tracked step must not activate",
        );

        assert.ok(
          adapter.events().length >= denied.length + 1,
          "every refused failure must still be logged",
        );
      });
    },
  );

  test(
    "activates on provider.auth only with the documented corroboration",
    { timeout: 8000 },
    async () => {
      await withAdapter({ nestedStatus: "needs_auth" }, async (adapter) => {
        requireHost(adapter.captured);

        // A flat auth error with no parsed body code is unconfirmed.
        await adapter.modelRequest("s-auth-flat");
        adapter.stream.push(adapterStepStarted("s-auth-flat", "m-auth-flat"));
        await adapter.settle(10);
        adapter.stream.push(
          adapterStepFailed("s-auth-flat", "m-auth-flat", {
            type: "provider.auth",
            message: "authentication failed",
          }),
        );
        await adapter.settle(25);
        assert.deepEqual(
          adapter.activated,
          [],
          "provider.auth without a corroborating signal must not activate",
        );

        // A strict body code is the documented corroboration.
        await adapter.modelRequest("s-auth-code");
        adapter.stream.push(adapterStepStarted("s-auth-code", "m-auth-code"));
        await adapter.settle(10);
        adapter.stream.push(
          adapterStepFailed("s-auth-code", "m-auth-code", {
            type: "provider.auth",
            message: "authentication failed",
            response: {
              body: JSON.stringify({
                error: { code: "subscription_sharing_invalid_user" },
              }),
            },
          }),
        );
        await adapter.settle(50);
        assert.deepEqual(adapter.activated, ["b"]);
        assert.equal(adapter.prompts.length, 0);
      });
    },
  );

  test(
    "logs one sanitized observed-error record for a step, execution, tool and compaction failure and for a scheduled retry",
    { timeout: 8000 },
    async () => {
      const cases = [
        { event: "session.step.failed", source: "step" },
        { event: "session.execution.failed", source: "execution" },
        { event: "session.tool.failed", source: "tool" },
        { event: "session.compaction.failed", source: "compaction" },
        { event: "session.retry.scheduled", source: "retry" },
      ] as const;

      await withAdapter({}, async (adapter) => {
        requireHost(adapter.captured);

        for (const [index, entry] of cases.entries()) {
          const sessionID = `s-log-${index}`;
          const assistantMessageID = `m-log-${index}`;
          adapter.stream.push({
            id: `evt-log-${index}`,
            created: Date.now(),
            type: entry.event,
            data: {
              sessionID,
              assistantMessageID,
              attempt: index + 1,
              error: {
                type: "provider.rate-limit",
                message: SENSITIVE_MESSAGE,
              },
            },
          });
          await adapter.settle(20);
        }

        const observed = await waitForObserved(adapter, cases.length);

        // Sources are compared as a set: the recording stub is one shared sink
        // for both reporter factories, so a second sink would duplicate a
        // record, and duplication is not what this case measures.
        const sources = [...new Set(observed.map((record) => record.source))];
        assert.deepEqual(
          sources.sort(),
          cases.map((entry) => entry.source).sort(),
          "each failure class must be logged under its own sanitized source, and no other",
        );
        assert.ok(
          observed.length >= cases.length,
          `expected at least one record per failure class, saw ${observed.length}`,
        );

        for (const record of observed) {
          assert.equal(record.reason, "observed-error");
          assert.ok(
            typeof record.cause === "string" &&
              OBSERVED_CAUSES.has(record.cause),
            `cause must stay in the documented set, got ${String(record.cause)}`,
          );
          for (const key of Object.keys(record)) {
            assert.ok(
              OBSERVED_KEYS.has(key),
              `evidence field ${key} is not allowlisted`,
            );
          }
          if ("profile" in record) {
            const profile = record.profile;
            assert.ok(
              typeof profile === "number" &&
                Number.isSafeInteger(profile) &&
                profile > 0,
              "a reported profile must be a positive number, never a raw credential id",
            );
          }
        }

        const serialized = JSON.stringify(observed);
        // The message canaries must really sit in the injected error text, and
        // none may be empty: `includes("")` is always true, which would make
        // every absence check below vacuous.
        for (const canary of [SENSITIVE_TOKEN, SENSITIVE_EMAIL]) {
          assert.ok(
            canary.length > 0 && SENSITIVE_MESSAGE.includes(canary),
            `canary ${JSON.stringify(canary)} must be non-empty and present in the injected error text`,
          );
        }
        for (const secret of [
          SENSITIVE_TOKEN,
          SENSITIVE_EMAIL,
          "rate limited",
          "s-log-",
          "m-log-",
          "sessionID",
          "assistantMessageID",
          "provider.rate-limit",
        ]) {
          assert.ok(secret.length > 0, "no leak canary may be empty");
          assert.ok(
            !serialized.includes(secret),
            `logged evidence must not carry ${JSON.stringify(secret)}`,
          );
        }

        assert.equal(
          adapter.prompts.length,
          0,
          "observation must not send a prompt",
        );
        assert.equal(
          adapter.commands.length,
          0,
          "observation must not run a command",
        );
      });
    },
  );

  test(
    "starts no dashboard when only one of the two flags is set",
    { timeout: 5000 },
    async () => {
      const combinations = [
        { OPENAI_OAUTH_PATCHES: "1", OPENAI_OAUTH_DASHBOARD: "0" },
        { OPENAI_OAUTH_PATCHES: "0", OPENAI_OAUTH_DASHBOARD: "1" },
      ];
      for (const env of combinations) {
        await withAdapter({ env }, async (adapter) => {
          assert.equal(
            adapter.captured,
            undefined,
            `startDashboard must not run for ${JSON.stringify(env)}`,
          );
        });
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Nested `provider.auth` corroboration and explicit switch-and-resume.
//
// These are integration regressions over the real adapter (`index.ts`) with
// the fixture above: the failure is a strongly attributed terminal
// `provider.auth` step with no response body, and the only corroboration is
// the inventory's nested `connection.status.status`. Healthy OAuth profiles
// omit `status` entirely — inventing `connected` makes a connection
// non-activatable — so the inventory fixture reads the mutable `statuses` map
// on every call: a status set after the request was made proves the
// confirmation read is fresh.
// ---------------------------------------------------------------------------

describe("adapter nested provider.auth corroboration", () => {
  test(
    "rotates on a strongly attributed terminal provider.auth when a fresh inventory read finds the matching connection needs_auth",
    { timeout: 8000 },
    async () => {
      await withAdapter(
        { connectionStatus: {} },
        async (adapter) => {
          requireHost(adapter.captured);
          const sessionID = "s-nested-ok";
          await adapter.modelRequest(sessionID);
          adapter.stream.push(
            adapterStepStarted(sessionID, assistantID(sessionID)),
          );
          await adapter.settle(10);

          // Healthy OAuth profiles omit `status` entirely, so the inventory
          // read while the request was in flight saw no status on any
          // credential; only the confirmation read after the failure sees
          // `needs_auth` on the credential the request ran on.
          adapter.statuses.a = "needs_auth";
          adapter.stream.push(
            adapterStepFailed(sessionID, assistantID(sessionID), AUTH_ERROR),
          );
          await adapter.settle(80);

          assert.deepEqual(
            adapter.activated,
            ["b"],
            "a fresh nested needs_auth on the matching credential must rotate to the next profile",
          );
        },
      );
    },
  );

  test(
    "does not rotate when the fresh nested needs_auth belongs to another credential",
    { timeout: 8000 },
    async () => {
      await withAdapter(
        { connectionStatus: { b: "needs_auth" } },
        async (adapter) => {
          requireHost(adapter.captured);
          await failBoundStep(adapter, "s-nested-other", AUTH_ERROR);

          assert.deepEqual(
            adapter.activated,
            [],
            "a needs_auth status on a different connection must not corroborate the observed credential",
          );
        },
      );
    },
  );

  test(
    "does not rotate on a stale epoch even when the fresh nested status is needs_auth",
    { timeout: 8000 },
    async () => {
      await withAdapter(
        { connectionStatus: {} },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          const sessionID = "s-stale-epoch";
          await adapter.modelRequest(sessionID);
          adapter.stream.push(
            adapterStepStarted(sessionID, assistantID(sessionID)),
          );
          await adapter.settle(10);

          // A bare manual switch advances the shared epoch without touching
          // the tracked session, so the in-flight step is now from an old one.
          const view = await captured.host.view();
          const activeProfile = view.profiles.find(
            (profile) => profile.number === 1,
          );
          assert.ok(activeProfile, "profile #1 must be listed in the view");
          assert.equal(
            activeProfile.selectable,
            false,
            "the active profile #1 must not be offered as a switch target",
          );
          assert.equal(
            view.data.active,
            1,
            "the view must report profile #1 as active before the manual switch",
          );
          const targetProfile = view.profiles.find(
            (profile) => profile.number === 2,
          );
          assert.ok(targetProfile, "profile #2 must be listed in the view");
          assert.equal(
            targetProfile.selectable,
            true,
            "profile #2 must be selectable before the manual switch",
          );
          const switched = await captured.host.switch({
            target: 2,
            revision: view.revision,
            resume: false,
          });
          assert.equal(switched.outcome, "activated");

          adapter.statuses.a = "needs_auth";
          adapter.stream.push(
            adapterStepFailed(sessionID, assistantID(sessionID), AUTH_ERROR),
          );
          await adapter.settle(80);

          assert.deepEqual(
            adapter.activated,
            ["b"],
            "a failure observed before the epoch advanced must not rotate again",
          );
          assert.ok(
            adapter
              .events()
              .some(
                (event) =>
                  typeof event === "object" &&
                  event !== null &&
                  (event as { reason?: unknown }).reason ===
                    "unmatched-epoch",
              ),
            "the stale failure must be logged as unmatched-epoch",
          );
        },
      );
    },
  );
});

describe("adapter switch-and-resume binding", () => {
  test(
    "resume:true is refused when the displayed interruption is gone",
    { timeout: 8000 },
    async () => {
      await withAdapter({}, async (adapter) => {
        const captured = requireHost(adapter.captured);
        const sessionID = "s-resume-absent";
        await failBoundStep(adapter, sessionID, AUTH_ERROR);
        const view = await captured.host.view();
        assert.equal(
          view.recoverable,
          true,
          "the single failed turn must be offered for resume",
        );

        // New user activity in the same session cancels the pending turn.
        await adapter.modelRequest(sessionID);

        const reply = await captured.host.switch({
          target: 2,
          revision: view.revision,
          resume: true,
        });
        await adapter.settle(800);

        assert.equal(
          reply.recovery,
          "ineligible",
          "resume must be refused when no displayed interruption is pending",
        );
        assert.equal(
          adapter.prompts.length,
          0,
          "a refused resume must send no recovery message",
        );
      });
    },
  );

  test(
    "resume:true never substitutes a new interruption for the displayed one",
    { timeout: 8000 },
    async () => {
      const replacementID = "s-resume-replacement";
      await withAdapter(
        {
          sessionMock: (id) =>
            id === replacementID ? recoverySessionMock(id) : undefined,
        },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          const shownID = "s-resume-shown";
          await failBoundStep(adapter, shownID, AUTH_ERROR);
          const view = await captured.host.view();
          assert.equal(
            view.recoverable,
            true,
            "the single failed turn must be offered for resume",
          );

          // The displayed turn is cancelled, then a different turn fails.
          // Its inspection mock is valid, so a substitution would really
          // schedule its recovery message.
          await adapter.modelRequest(shownID);
          await failBoundStep(adapter, replacementID, AUTH_ERROR);

          const reply = await captured.host.switch({
            target: 2,
            revision: view.revision,
            resume: true,
          });
          await adapter.settle(800);

          assert.equal(
            reply.recovery,
            "ineligible",
            "resume must not pick the replacement interruption in place of the displayed one",
          );
          assert.equal(
            adapter.prompts.length,
            0,
            "the replacement turn must not receive the displayed turn's recovery message",
          );
        },
      );
    },
  );

  test(
    "resume:true schedules the fixed recovery message once for the displayed chat interruption",
    { timeout: 8000 },
    async () => {
      const sessionID = "s-resume-ok";
      await withAdapter(
        {
          // A confirmed quota cause is required: resume is offered only for a
          // captured interruption whose evidence carries a rotation cause
          // (audit fix1). Automatic traversal stays off so the switch is the
          // only activation this test observes.
          preferences: { automaticTraversal: false },
          sessionMock: (id) =>
            id === sessionID ? recoverySessionMock(id) : undefined,
        },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          await failBoundStep(adapter, sessionID, QUOTA_ERROR);
          const view = await captured.host.view();
          assert.equal(
            view.recoverable,
            true,
            "the single failed turn must be offered for resume",
          );

          const reply = await captured.host.switch({
            target: 2,
            revision: view.revision,
            resume: true,
          });
          assert.equal(reply.outcome, "activated");
          assert.equal(
            reply.recovery,
            "scheduled",
            "an eligible displayed interruption must be scheduled for resume",
          );

          const prompts = await waitForPrompts(adapter, 1);
          await adapter.settle(700);
          assert.equal(
            adapter.prompts.length,
            1,
            "the recovery message must be sent exactly once",
          );
          const prompt = prompts[0] as Record<string, unknown>;
          assert.equal(prompt.sessionID, sessionID);
          assert.equal(prompt.text, RECOVERY_TEXT);
          assert.deepEqual(prompt.metadata, { openaiOAuthRecovery: 1 });
          assert.equal(prompt.delivery, "queue");
        },
      );
    },
  );

  test(
    "resume:true is refused for a captured interruption without a confirmed rotation cause",
    { timeout: 8000 },
    async () => {
      // `provider.auth` with no corroboration stays `confirm-account`: the
      // interruption is captured (and displayed) but its evidence carries no
      // rotation cause, so it may never be resumed (audit fix1).
      const sessionID = "s-resume-unconfirmed";
      await withAdapter({}, async (adapter) => {
        const captured = requireHost(adapter.captured);
        await failBoundStep(adapter, sessionID, AUTH_ERROR);
        const view = await captured.host.view();
        assert.equal(
          view.recoverable,
          true,
          "the unconfirmed interruption is still displayed",
        );

        const reply = await captured.host.switch({
          target: 2,
          revision: view.revision,
          resume: true,
        });
        await adapter.settle(800);

        assert.equal(
          reply.outcome,
          "unavailable",
          "an unconfirmed cause is not a resumable interruption",
        );
        assert.equal(
          reply.recovery,
          "ineligible",
          "the refusal must not claim a scheduled recovery",
        );
        assert.deepEqual(
          adapter.activated,
          [],
          "an unconfirmed cause must activate no profile",
        );
        assert.equal(
          adapter.prompts.length,
          0,
          "an unconfirmed cause must send no recovery message",
        );
      });
    },
  );
});

// ---------------------------------------------------------------------------
// Request-less quota fallback.
//
// A `session.step.started` that carries its own `credentialID` but never got a
// matching `model.request` still has one trustworthy attribution: the step's
// credential on the current epoch. A confirmed quota `session.step.failed` must
// rotate after the policy's fresh active check when that attribution is unique
// and current, and must fail closed when it is missing or the session is
// ambiguous.
// ---------------------------------------------------------------------------

describe("adapter request-less quota fallback", () => {
  test(
    "activates the next profile on a confirmed quota step.failed when the unique nonterminal step carries the credential and has no request",
    { timeout: 8000 },
    async () => {
      const sessionID = "s-fallback-quota";
      const messageID = assistantID(sessionID);
      await withAdapter({}, async (adapter) => {
        requireHost(adapter.captured);

        // No `adapter.modelRequest`: the step is the only attribution.
        adapter.stream.push(
          adapterStepStarted(sessionID, messageID, undefined, "a"),
        );
        await adapter.settle(10);
        adapter.stream.push(
          adapterStepFailed(sessionID, messageID, QUOTA_ERROR),
        );
        await adapter.settle(80);

        assert.deepEqual(
          adapter.activated,
          ["b"],
          "a request-less quota failure on a unique credential-bearing step must rotate to the next profile",
        );
      });
    },
  );

  test(
    "fails closed on a quota step.failed when the step carries no credentialID",
    { timeout: 8000 },
    async () => {
      const sessionID = "s-fallback-no-credential";
      const messageID = assistantID(sessionID);
      await withAdapter({}, async (adapter) => {
        requireHost(adapter.captured);

        adapter.stream.push(adapterStepStarted(sessionID, messageID));
        await adapter.settle(10);
        adapter.stream.push(
          adapterStepFailed(sessionID, messageID, QUOTA_ERROR),
        );
        await adapter.settle(80);

        assert.deepEqual(
          adapter.activated,
          [],
          "without a step credential there is no attribution to rotate away from",
        );
      });
    },
  );

  test(
    "fails closed on a quota step.failed when the session has multiple nonterminal steps",
    { timeout: 8000 },
    async () => {
      const sessionID = "s-fallback-ambiguous";
      await withAdapter({}, async (adapter) => {
        requireHost(adapter.captured);

        adapter.stream.push(
          adapterStepStarted(sessionID, "m-ambiguous-one", undefined, "a"),
        );
        await adapter.settle(10);
        adapter.stream.push(
          adapterStepStarted(sessionID, "m-ambiguous-two", undefined, "a"),
        );
        await adapter.settle(10);
        adapter.stream.push(
          adapterStepFailed(sessionID, "m-ambiguous-two", QUOTA_ERROR),
        );
        await adapter.settle(80);

        assert.deepEqual(
          adapter.activated,
          [],
          "an ambiguous session with more than one nonterminal step must never rotate",
        );
      });
    },
  );

  test(
    "never treats a confirm-account provider.auth as a request-less quota fallback",
    { timeout: 8000 },
    async () => {
      const sessionID = "s-fallback-confirm-account";
      const messageID = assistantID(sessionID);
      await withAdapter({ nestedStatus: "needs_auth" }, async (adapter) => {
        requireHost(adapter.captured);

        adapter.stream.push(
          adapterStepStarted(sessionID, messageID, undefined, "a"),
        );
        await adapter.settle(10);
        adapter.stream.push(
          adapterStepFailed(sessionID, messageID, AUTH_ERROR),
        );
        await adapter.settle(80);

        assert.deepEqual(
          adapter.activated,
          [],
          "confirm-account is not quota-eligible, so a missing request must still fail closed",
        );
      });
    },
  );
});

// ---------------------------------------------------------------------------
// Manual traversal with automatic traversal switched off.
//
// The stored preference is read once at setup. With `automaticTraversal:false`
// a qualifying failure must capture exactly one interruption for the dashboard
// and activate nothing; only the explicit host actions may switch.
// ---------------------------------------------------------------------------

describe("adapter manual traversal with preferences off", () => {

  test(
    "keeps one recoverable interruption and activates no profile automatically",
    { timeout: 8000 },
    async () => {
      await withAdapter(
        { preferences: { automaticTraversal: false } },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          await failBoundStep(adapter, "s-off-quota", QUOTA_ERROR);
          await adapter.settle(100);

          assert.deepEqual(
            adapter.activated,
            [],
            "automatic traversal off must not switch to another profile",
          );
          const view = await captured.host.view();
          assert.equal(
            view.recoverable,
            true,
            "the single captured confirmed interruption must stay recoverable",
          );
          assert.equal(
            view.data.active,
            1,
            "the failed profile stays active until an explicit action",
          );

          // A second independent failure makes two candidates: `recoverable`
          // drops, which proves the first view reported exactly one.
          await failBoundStep(adapter, "s-off-quota-second", QUOTA_ERROR);
          await adapter.settle(100);
          const ambiguous = await captured.host.view();
          assert.equal(
            ambiguous.recoverable,
            false,
            "two captured interruptions must not be offered as one",
          );
          assert.deepEqual(
            adapter.activated,
            [],
            "no automatic activation even with two failures",
          );
        },
      );
    },
  );

  test(
    "host.next resume:false activates the next eligible profile once and sends nothing",
    { timeout: 8000 },
    async () => {
      await withAdapter(
        { preferences: { automaticTraversal: false } },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          await failBoundStep(adapter, "s-next-bare", QUOTA_ERROR);
          await adapter.settle(100);

          const view = await captured.host.view();
          assert.equal(
            view.recoverable,
            true,
            "the bare next needs a displayed interruption",
          );
          const next = captured.host.next;
          assert.ok(
            typeof next === "function",
            "index.ts must wire the optional host.next(request) action",
          );

          const reply = await next.call(captured.host, {
            revision: view.revision,
            resume: false,
          });
          assert.deepEqual(reply, {
            outcome: "activated",
            recovery: "not-requested",
          });
          assert.deepEqual(
            adapter.activated,
            ["b"],
            "a bare next activates the next eligible profile exactly once",
          );

          await adapter.settle(600);
          assert.equal(
            adapter.prompts.length,
            0,
            "a bare next sends no recovery prompt",
          );
          assert.equal(
            adapter.commands.length,
            0,
            "a bare next runs no command",
          );

          const reused = await next.call(captured.host, {
            revision: view.revision,
            resume: false,
          });
          assert.equal(
            reused.outcome,
            "stale",
            "the revision is single-use",
          );
          assert.deepEqual(
            adapter.activated,
            ["b"],
            "a consumed revision activates nothing further",
          );
        },
      );
    },
  );

  test(
    "host.next resume:true schedules the continuation for the unique interruption",
    { timeout: 8000 },
    async () => {
      const sessionID = "s-next-resume";
      await withAdapter(
        {
          preferences: { automaticTraversal: false },
          sessionMock: (id) =>
            id === sessionID ? recoverySessionMock(id) : undefined,
        },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          await failBoundStep(adapter, sessionID, QUOTA_ERROR);
          await adapter.settle(100);

          const view = await captured.host.view();
          assert.equal(
            view.recoverable,
            true,
            "the unique interruption must be offered for resume",
          );
          const next = captured.host.next;
          assert.ok(
            typeof next === "function",
            "index.ts must wire the optional host.next(request) action",
          );

          const reply = await next.call(captured.host, {
            revision: view.revision,
            resume: true,
          });

          if (reply.outcome === "activated") {
            assert.equal(
              reply.recovery,
              "scheduled",
              "a verified activation must schedule the captured continuation",
            );
            assert.deepEqual(
              adapter.activated,
              ["b"],
              "the recovery hop activates exactly one verified profile",
            );
            const prompts = await waitForPrompts(adapter, 1);
            await adapter.settle(500);
            assert.equal(
              adapter.prompts.length,
              1,
              "the recovery message is sent exactly once",
            );
            const prompt = prompts[0] as Record<string, unknown>;
            assert.equal(prompt.sessionID, sessionID);
            assert.equal(prompt.text, RECOVERY_TEXT);
            assert.deepEqual(prompt.metadata, { openaiOAuthRecovery: 1 });
          } else {
            // The contract allows a truthful refusal when no verified
            // continuation can be produced; then nothing may be activated or
            // prompted, and the reply may not claim one.
            assert.equal(
              reply.outcome,
              "unavailable",
              `unexpected next resume outcome ${String(reply.outcome)}`,
            );
            assert.equal(reply.recovery, "not-requested");
            assert.deepEqual(
              adapter.activated,
              [],
              "a refused resume activates nothing",
            );
            assert.equal(
              adapter.prompts.length,
              0,
              "a refused resume sends no recovery prompt",
            );
          }

          const reused = await next.call(captured.host, {
            revision: view.revision,
            resume: true,
          });
          assert.equal(
            reused.outcome,
            "stale",
            "the revision cannot resume twice",
          );
        },
      );
    },
  );

  test(
    "a failed recovery prompt revokes the traversal grant",
    { timeout: 12000 },
    async () => {
      const modes: ReadonlyArray<{
        label: string;
        impl: () => never | Promise<never>;
      }> = [
        {
          label: "synchronous throw",
          impl: () => {
            throw new Error("prompt failed synchronously");
          },
        },
        {
          label: "rejected thenable",
          impl: () => Promise.reject(new Error("prompt rejected")),
        },
      ];

      for (const [index, mode] of modes.entries()) {
        const sessionID = `s-next-prompt-${index}`;
        await withAdapter(
          {
            preferences: { automaticTraversal: false },
            sessionMock: (id) =>
              id === sessionID ? recoverySessionMock(id) : undefined,
            promptImpl: mode.impl,
          },
          async (adapter) => {
            const captured = requireHost(adapter.captured);
            await failBoundStep(adapter, sessionID, QUOTA_ERROR);
            await adapter.settle(100);

            const view = await captured.host.view();
            assert.equal(
              view.recoverable,
              true,
              `${mode.label}: the unique interruption must be offered`,
            );
            const next = captured.host.next;
            assert.ok(
              typeof next === "function",
              "index.ts must wire the optional host.next(request) action",
            );

            const reply = await next.call(captured.host, {
              revision: view.revision,
              resume: true,
            });
            assert.equal(reply.outcome, "activated", `${mode.label}: hop`);
            assert.equal(
              reply.recovery,
              "scheduled",
              `${mode.label}: the continuation was attempted`,
            );

            await waitForPrompts(adapter, 1);
            await adapter.settle(500);
            assert.equal(
              adapter.prompts.length,
              1,
              `${mode.label}: the failing prompt is attempted once`,
            );
            assert.deepEqual(
              adapter.activated,
              ["b"],
              `${mode.label}: the hop activated b once`,
            );

            // A new eligible failure on the now-active b must not use the
            // grant whose prompt delivery failed: no second hop, no prompt.
            await adapter.modelRequest(sessionID);
            adapter.stream.push(
              adapterStepStarted(sessionID, `m2-${sessionID}`),
            );
            await adapter.settle(10);
            adapter.stream.push(
              adapterStepFailed(sessionID, `m2-${sessionID}`, QUOTA_ERROR),
            );
            await adapter.settle(150);

            assert.deepEqual(
              adapter.activated,
              ["b"],
              `${mode.label}: a dead grant must not activate a second profile`,
            );
            assert.equal(
              adapter.prompts.length,
              1,
              `${mode.label}: a dead grant must not prompt again`,
            );
          },
        );
      }
    },
  );

  test(
    "host.next resume:true leaves a source that turned needs_auth after the failure",
    { timeout: 8000 },
    async () => {
      const sessionID = "s-next-needs-auth";
      await withAdapter(
        {
          preferences: { automaticTraversal: false },
          sessionMock: (id) =>
            id === sessionID ? recoverySessionMock(id) : undefined,
        },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          // The quota failure is captured while the source is healthy.
          await failBoundStep(adapter, sessionID, QUOTA_ERROR);
          await adapter.settle(100);

          // The source credential now needs a fresh sign-in. It stays the
          // observed active profile but may never be an activation target.
          adapter.statuses.a = "needs_auth";
          const view = await captured.host.view();
          assert.equal(
            view.recoverable,
            true,
            "a needs_auth source must not erase the captured interruption",
          );

          const next = captured.host.next;
          assert.ok(
            typeof next === "function",
            "index.ts must wire the optional host.next(request) action",
          );
          const reply = await next.call(captured.host, {
            revision: view.revision,
            resume: true,
          });
          assert.equal(reply.outcome, "activated");
          assert.equal(reply.recovery, "scheduled");
          assert.deepEqual(
            adapter.activated,
            ["b"],
            "the needs_auth source is skipped and b is activated",
          );

          const prompts = await waitForPrompts(adapter, 1);
          await adapter.settle(500);
          assert.equal(
            adapter.prompts.length,
            1,
            "the continuation is scheduled exactly once",
          );
          const prompt = prompts[0] as Record<string, unknown>;
          assert.equal(prompt.sessionID, sessionID);
          assert.equal(prompt.text, RECOVERY_TEXT);
        },
      );
    },
  );

  test(
    "an admitted continuation hops once more and then stops at the frozen membership",
    { timeout: 15000 },
    async () => {
      const sessionID = "s-next-multihop";
      let lastAssistantID = assistantID(sessionID);
      await withAdapter(
        {
          preferences: { automaticTraversal: false },
          sessionMock: (id) =>
            id === sessionID
              ? recoverySessionMockFor(id, lastAssistantID)
              : undefined,
        },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          await failBoundStep(adapter, sessionID, QUOTA_ERROR);
          await adapter.settle(100);

          const view = await captured.host.view();
          assert.equal(view.recoverable, true);
          const next = captured.host.next;
          assert.ok(
            typeof next === "function",
            "index.ts must wire the optional host.next(request) action",
          );

          const first = await next.call(captured.host, {
            revision: view.revision,
            resume: true,
          });
          assert.equal(first.outcome, "activated");
          assert.equal(first.recovery, "scheduled");
          await waitForPrompts(adapter, 1);
          await adapter.settle(500);
          assert.deepEqual(adapter.activated, ["b"]);
          assert.equal(adapter.prompts.length, 1);

          // The delivered continuation request fails on b. It is admitted as
          // the grant's own request, so one further hop is allowed.
          lastAssistantID = `m2-${sessionID}`;
          await adapter.modelRequest(sessionID, lastAssistantID);
          adapter.stream.push(
            adapterStepStarted(sessionID, lastAssistantID),
          );
          await adapter.settle(10);
          adapter.stream.push(
            adapterStepFailed(sessionID, lastAssistantID, QUOTA_ERROR),
          );
          for (
            let attempt = 0;
            attempt < 500 && adapter.activated.length < 2;
            attempt += 1
          ) {
            await adapter.settle(10);
          }
          assert.deepEqual(
            adapter.activated,
            ["b", "c"],
            "the admitted continuation performs exactly one further hop",
          );
          const prompts = await waitForPrompts(adapter, 2);
          await adapter.settle(500);
          assert.equal(
            adapter.prompts.length,
            2,
            "each hop delivers one continuation prompt",
          );
          const secondPrompt = prompts[1] as Record<string, unknown>;
          assert.equal(secondPrompt.sessionID, sessionID);
          assert.equal(secondPrompt.text, RECOVERY_TEXT);

          // A third failure on c exhausts the frozen membership: no further
          // activation and no further prompt.
          lastAssistantID = `m3-${sessionID}`;
          await adapter.modelRequest(sessionID, lastAssistantID);
          adapter.stream.push(
            adapterStepStarted(sessionID, lastAssistantID),
          );
          await adapter.settle(10);
          adapter.stream.push(
            adapterStepFailed(sessionID, lastAssistantID, QUOTA_ERROR),
          );
          await adapter.settle(200);
          assert.deepEqual(
            adapter.activated,
            ["b", "c"],
            "the exhausted membership activates nothing further",
          );
          assert.equal(
            adapter.prompts.length,
            2,
            "the exhausted membership prompts nothing further",
          );
        },
      );
    },
  );

  // Audit fix5: an already-paused failure-related Goal must be resumed by
  // `next` resume:true instead of being rejected before the goal command runs.
  test(
    "host.next resume:true resumes an already-paused failure-related Goal",
    { timeout: 8000 },
    async () => {
      const sessionID = "s-next-goal-paused";
      await withAdapter(
        {
          preferences: { automaticTraversal: false },
          sessionMock: (id) =>
            id === sessionID ? recoverySessionMock(id) : undefined,
        },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          await failBoundStep(adapter, sessionID, QUOTA_ERROR);
          await adapter.settle(100);

          // The Goal is paused because of this failure, so it is a legitimate
          // continuation target rather than an unrelated Goal change.
          adapter.stream.push({
            id: `evt-goal-${sessionID}`,
            created: Date.now(),
            type: "rpc.opencode.goal.changed",
            data: {
              sessionID,
              goal: {
                id: "g-paused",
                status: "paused",
                updatedAt: Date.now(),
                reason: "The session failed: quota exhausted",
              },
            },
          });
          await adapter.settle(20);

          const view = await captured.host.view();
          assert.equal(
            view.recoverable,
            true,
            "the paused Goal must not erase the captured interruption",
          );
          const next = captured.host.next;
          assert.ok(
            typeof next === "function",
            "index.ts must wire the optional host.next(request) action",
          );

          const reply = await next.call(captured.host, {
            revision: view.revision,
            resume: true,
          });
          for (
            let attempt = 0;
            attempt < 300 && adapter.commands.length === 0;
            attempt += 1
          ) {
            await adapter.settle(10);
          }

          assert.equal(reply.outcome, "activated");
          assert.equal(
            reply.recovery,
            "scheduled",
            "a paused failure-related Goal must be resumed, not rejected",
          );
          assert.equal(
            adapter.commands.length,
            1,
            "the paused Goal must receive exactly one resume command",
          );
          assert.deepEqual(
            adapter.commands[0],
            { sessionID, name: "goal", text: "resume" },
            "the continuation is the Goal resume command",
          );
          assert.equal(
            adapter.prompts.length,
            0,
            "a Goal resume must not fall back to a chat prompt",
          );
        },
      );
    },
  );

  // Audit fix7: `model.request` may arrive before its step and without an
  // assistant message id; the matching `step.started` must preserve the grant.
  test(
    "a request-first model.request without a message id preserves the grant for the matching step",
    { timeout: 10000 },
    async () => {
      const sessionID = "s-next-request-first";
      let lastAssistantID = assistantID(sessionID);
      await withAdapter(
        {
          preferences: { automaticTraversal: false },
          sessionMock: (id) =>
            id === sessionID
              ? recoverySessionMockFor(id, lastAssistantID)
              : undefined,
        },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          await failBoundStep(adapter, sessionID, QUOTA_ERROR);
          await adapter.settle(100);

          const view = await captured.host.view();
          assert.equal(view.recoverable, true);
          const next = captured.host.next;
          assert.ok(typeof next === "function", "host.next must be wired");
          const first = await next.call(captured.host, {
            revision: view.revision,
            resume: true,
          });
          assert.equal(first.outcome, "activated");
          assert.equal(first.recovery, "scheduled");
          await waitForPrompts(adapter, 1);
          await adapter.settle(300);

          // Request first, step second, and the request carries no
          // assistantMessageID: the step must still be admitted to the grant.
          lastAssistantID = `m2-${sessionID}`;
          await adapter.modelRequest(sessionID);
          adapter.stream.push(
            adapterStepStarted(sessionID, lastAssistantID),
          );
          await adapter.settle(10);
          adapter.stream.push(
            adapterStepFailed(sessionID, lastAssistantID, QUOTA_ERROR),
          );
          for (
            let attempt = 0;
            attempt < 500 && adapter.activated.length < 2;
            attempt += 1
          ) {
            await adapter.settle(10);
          }

          assert.deepEqual(
            adapter.activated,
            ["b", "c"],
            "the matching step must keep the grant and perform the further hop",
          );
          const prompts = await waitForPrompts(adapter, 2);
          await adapter.settle(300);
          assert.equal(
            adapter.prompts.length,
            2,
            "each hop delivers exactly one continuation prompt",
          );
          const second = prompts[1] as Record<string, unknown>;
          assert.equal(second.sessionID, sessionID);
          assert.equal(second.text, RECOVERY_TEXT);
        },
      );
    },
  );

  // Audit fix11: a model variant change is a different request identity and
  // must revoke the traversal grant instead of hopping on it.
  test(
    "a model variant change revokes the recovery grant",
    { timeout: 8000 },
    async () => {
      const sessionID = "s-next-variant";
      await withAdapter(
        {
          preferences: { automaticTraversal: false },
          sessionMock: (id) =>
            id === sessionID
              ? recoverySessionMockFor(id, assistantID(id), "low")
              : undefined,
        },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          // The interrupted step ran the `low` variant, so the captured
          // binding carries it.
          await adapter.modelRequest(sessionID, assistantID(sessionID));
          adapter.stream.push(
            adapterStepStarted(sessionID, assistantID(sessionID), "low"),
          );
          await adapter.settle(10);
          adapter.stream.push(
            adapterStepFailed(sessionID, assistantID(sessionID), QUOTA_ERROR),
          );
          await adapter.settle(100);

          const view = await captured.host.view();
          assert.equal(view.recoverable, true);
          const next = captured.host.next;
          assert.ok(typeof next === "function", "host.next must be wired");
          const first = await next.call(captured.host, {
            revision: view.revision,
            resume: true,
          });
          assert.equal(first.outcome, "activated");
          assert.equal(first.recovery, "scheduled");
          await waitForPrompts(adapter, 1);
          await adapter.settle(300);

          // The recovered request comes back on another variant: the grant
          // must be revoked, so the failure performs no second hop.
          const switchedID = `m2-${sessionID}`;
          await adapter.modelRequest(sessionID, switchedID, "high");
          adapter.stream.push(
            adapterStepStarted(sessionID, switchedID, "high"),
          );
          await adapter.settle(10);
          adapter.stream.push(
            adapterStepFailed(sessionID, switchedID, QUOTA_ERROR),
          );
          await adapter.settle(250);

          assert.deepEqual(
            adapter.activated,
            ["b"],
            "a variant change must not activate a second profile",
          );
          assert.equal(
            adapter.prompts.length,
            1,
            "a variant change must not schedule another continuation",
          );
        },
      );
    },
  );

  // Audit fix6: a step whose grant is stale is detached, so the next valid
  // failure in that session is attributed instead of being called ambiguous.
  test(
    "a stale grant detaches its step so a later valid failure is not ambiguous",
    { timeout: 10000 },
    async () => {
      const sessionID = "s-next-stale-grant";
      await withAdapter(
        {
          preferences: { automaticTraversal: false },
          sessionMock: (id) =>
            id === sessionID ? recoverySessionMock(id) : undefined,
        },
        async (adapter) => {
          const captured = requireHost(adapter.captured);
          await failBoundStep(adapter, sessionID, QUOTA_ERROR);
          await adapter.settle(100);

          const view = await captured.host.view();
          assert.equal(view.recoverable, true);
          const next = captured.host.next;
          assert.ok(typeof next === "function", "host.next must be wired");
          const first = await next.call(captured.host, {
            revision: view.revision,
            resume: true,
          });
          assert.equal(first.outcome, "activated");
          assert.equal(first.recovery, "scheduled");
          await waitForPrompts(adapter, 1);
          await adapter.settle(300);

          // Bind the grant to a step, then make the grant stale by advancing the
          // shared epoch with a bare switch (a new request would leave a second
          // unbound request behind, which is genuinely ambiguous).
          const grantedID = `m2-${sessionID}`;
          await adapter.modelRequest(sessionID, grantedID);
          adapter.stream.push(adapterStepStarted(sessionID, grantedID));
          await adapter.settle(10);
          const resumedView = await captured.host.view();
          const staleResult = await captured.host.switch({
            target: 3,
            revision: resumedView.revision,
            resume: false,
          });
          assert.equal(staleResult.outcome, "activated");
          const activatedAfterSwitch = [...adapter.activated];
          assert.deepEqual(
            activatedAfterSwitch,
            ["b", "c"],
            "the bare switch activates the third profile once",
          );

          adapter.stream.push(
            adapterStepFailed(sessionID, grantedID, QUOTA_ERROR),
          );
          await adapter.settle(120);
          assert.deepEqual(
            adapter.activated,
            activatedAfterSwitch,
            "the stale grant must not activate a further profile",
          );
          assert.equal(
            adapter.prompts.length,
            1,
            "the stale grant must not schedule another continuation",
          );
          const staleEvents = adapter
            .events()
            .filter(
              (event): event is Record<string, unknown> =>
                typeof event === "object" &&
                event !== null &&
                (event as { reason?: unknown }).reason === "quota" &&
                typeof (event as { result?: unknown }).result === "object",
            )
            .filter(
              (event) =>
                (event.result as { outcome?: unknown }).outcome === "stale",
            );
          assert.ok(
            staleEvents.length >= 1,
            "the stale grant must be reported as a stale quota observation",
          );

          // A later, ordinary failure in the same session must still be
          // captured: if the stale step had ambiguous the session, the
          // interruption could not be offered.
          const laterID = `m3-${sessionID}`;
          await adapter.modelRequest(sessionID, laterID);
          adapter.stream.push(adapterStepStarted(sessionID, laterID));
          await adapter.settle(10);
          adapter.stream.push(
            adapterStepFailed(sessionID, laterID, QUOTA_ERROR),
          );
          await adapter.settle(120);

          const after = await captured.host.view();
          assert.equal(
            after.recoverable,
            true,
            "a later valid failure must be captured, not suppressed as ambiguous",
          );
          assert.ok(
            !adapter
              .events()
              .some(
                (event) =>
                  typeof event === "object" &&
                  event !== null &&
                  (event as { reason?: unknown }).reason === "ambiguous",
              ),
            "the stale step must not leave the session ambiguous",
          );
        },
      );
    },
  );
});