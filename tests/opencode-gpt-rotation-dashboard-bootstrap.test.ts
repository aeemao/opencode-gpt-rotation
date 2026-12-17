/**
 * Live shell bootstrap handshake (`dashboard-live.ts`).
 *
 * The user-visible symptom this file pins down is the shell notice
 * `Сервер не выдал сессию`: it must appear only when the server answered the
 * launch exchange with a 5xx or with a 200 that carried no usable session, and
 * that answer must never be retried and must never be followed by a `POST /view`.
 *
 * Contract under test (inline client inside `renderLiveShell(nonce)`):
 * - the launch capability from `location.hash` is exchanged exactly once by
 *   `POST /bootstrap` with the body `{}` and `Authorization: Bearer <launch>`;
 * - a reply with `{ token }` (non-empty string, different from the launch)
 *   becomes the bearer of the first `POST /view`;
 * - an absent capability sends nothing at all and shows `Not connected` with
 *   the reconnect notice, because the launcher file is reusable;
 * - 400, 401 and 403 mean the launch exchange was not accepted: the shell
 *   shows `Not connected` plus the reconnect notice and ends the attempt
 *   without a retry, without arming the 2 second poll timer and without
 *   requesting `/view`;
 * - a 5xx, an unparseable body, or a missing, empty or non-string `token`
 *   means the server issued no session: the shell shows `Server unavailable`
 *   plus the bootstrap-failure notice, again without a retry or a `/view`;
 * - neither branch may warn about a key: the capability is bookmarked and
 *   reusable, so no key, one-use or expiry wording is shown in either locale.
 *
 * The script is executed with `node:vm` against a minimal fake DOM and a
 * synthetic `fetch`. No listener, socket, launcher file, credential or real
 * network involved; all values are synthetic.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createContext, runInContext } from "node:vm";

import { renderLiveShell } from "../plugins/opencode-gpt-rotation/dashboard-live.ts";

/** Synthetic launch capability, shape of the launcher's `#<base64url>` link. */
const LAUNCH = "Lcap_4f8b2c9d1e6a7b3f5d0c8e2a9b1f7d4c6e";
/** Synthetic session bearer, deliberately different from `LAUNCH`. */
const SESSION = "St0ken_7c1d9e3b5a8f4c2d6e0b9a7f3d1c5e8b";
const NONCE = "n0nce-bootstrap";

/** Documented poll interval of the inline client (`POLL_MS`). */
const POLL_MS = 2000;

/** Status and notices of the two documented bootstrap outcomes. */
const NO_SESSION_NOTICE =
  "The server did not issue a session. Open dashboard-launch.html again and retry.";
/** Status shown when the launch exchange was refused or no capability is present. */
const NOT_CONNECTED = "Not connected";
/** Reconnect notice for a refused exchange and for an absent capability. */
const RECONNECT_NOTICE = "Open dashboard-launch.html to connect again.";
/** Status shown when a 5xx or a 200 without a usable token answered. */
const SERVER_UNAVAILABLE = "Server unavailable";

/**
 * Wording that belonged to the removed one-use launch key. The capability is
 * now a reusable bookmark, so neither locale may warn about a key at all.
 */
const STALE_KEY_WORDING = [
  "Key rejected",
  "No launch key",
  "launch key",
  "one-use",
  "one-time key",
  "already used",
  "Ключ отклонён",
  "ключа запуска",
  "без ключа",
  "одноразов",
  "уже использован",
  "Ключ панели",
];

const VIEW_BODY = {
  data: {
    profiles: [],
    switches: [],
    active: null,
    unattributed: 0,
  },
  profiles: [],
  history: [],
  revision: "rev-1",
  recoverable: false,
};

class FakeElement {
  readonly tagName: string;
  className = "";
  textContent = "";
  hidden = false;
  disabled = false;
  tabIndex = 0;
  readonly attributes: Record<string, string> = {};
  readonly children: FakeElement[] = [];

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  get firstChild(): FakeElement | null {
    return this.children.length > 0 ? this.children[0] : null;
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value);
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null;
  }

  addEventListener(): void {
    /* no interaction is exercised: the shell is inspected, not clicked */
  }

  querySelector(): null {
    return null;
  }

  focus(): void {
    /* no-op */
  }
}

type Reply =
  | { status: number; body: unknown }
  /** A 2xx status whose body is not JSON, so `response.json()` rejects. */
  | { status: number; invalidJson: true };

type RecordedRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  credentials: string;
};

type RecordedTimer = { delay: number };

type Harness = {
  requests: RecordedRequest[];
  timers: RecordedTimer[];
  /** Ordered trace of fragment removal and outgoing requests. */
  events: string[];
  byId: (id: string) => FakeElement | undefined;
  text: (id: string) => string;
  /** Drains further promise continuations, for a reply held back by a case. */
  settle: () => Promise<void>;
};

/** Fake DOM element per id; unknown ids resolve to `undefined`, like the DOM. */
const SEEDED_IDS = [
  "status",
  "status-text",
  "notice",
  "alert",
  "summary",
  "profiles-section",
  "profiles-body",
  "log-section",
  "log-body",
  "launcher-section",
  "stat-active",
  "stat-active-value",
  "stat-active-hint",
  "stat-profiles",
  "stat-switches",
  "stat-unattributed",
];

function extractScript(html: string): string {
  const match = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(match, "the shell must carry exactly one inline script");
  return match[1];
}

/**
 * Copy table embedded in the inline client.
 *
 * The shell renders English on load and only switches to Russian once an
 * authenticated `/view` carries the language header, which a failed bootstrap
 * never reaches. Reading the emitted table is therefore the only way to pin
 * both locales of the bootstrap copy without inventing a reachable session.
 */
function emittedTextTable(): Record<string, { en: string; ru: string }> {
  const match = extractScript(renderLiveShell(NONCE)).match(
    /var TEXT = (\{.*\});/,
  );
  assert.ok(match, "the shell must embed its copy table");
  return JSON.parse(match[1]) as Record<string, { en: string; ru: string }>;
}

/**
 * Runs the inline client once and returns what it did.
 *
 * `reply` receives the request URL so a case can answer `/bootstrap` and
 * `/view` differently. Timers are recorded instead of scheduled: a recorded
 * timer proves the poll loop was armed, so "no retry" means no request *and*
 * no armed retry.
 */
async function runShell(options: {
  hash: string;
  reply: (url: string) => Reply | Promise<Reply>;
}): Promise<Harness> {
  const requests: RecordedRequest[] = [];
  const timers: RecordedTimer[] = [];
  const elements = new Map<string, FakeElement>();
  for (const id of SEEDED_IDS) elements.set(id, new FakeElement("div"));
  const fields = new Map<string, FakeElement>();
  const events: string[] = [];
  let timerId = 0;

  const fakeDocument = {
    hidden: false,
    getElementById(id: string): FakeElement | undefined {
      if (elements.has(id)) return elements.get(id);
      let created = fields.get(id);
      if (created === undefined) {
        created = new FakeElement("div");
        fields.set(id, created);
      }
      return created;
    },
    createElement(tagName: string): FakeElement {
      return new FakeElement(tagName);
    },
    addEventListener(): void {
      /* visibility changes are not exercised here */
    },
  };

  const fakeWindow = {
    location: { hash: options.hash, pathname: "/", search: "" },
    history: {
      replaceState(): void {
        events.push("replace-state");
      },
    },
    setTimeout(_fn: unknown, delay?: number): number {
      timers.push({ delay: typeof delay === "number" ? delay : 0 });
      timerId += 1;
      return timerId;
    },
    clearTimeout(): void {
      /* nothing is scheduled outside the recorder */
    },
  };

  const fakeFetch = async (url: string, init: Record<string, unknown>) => {
    const headers = init.headers as Record<string, string>;
    events.push(`post:${url}`);
    requests.push({
      url,
      method: String(init.method),
      headers,
      body: String(init.body),
      credentials: String(init.credentials),
    });
    const reply = await options.reply(url);
    return {
      status: reply.status,
      ok: reply.status >= 200 && reply.status < 300,
      json: () => {
        if ("invalidJson" in reply) {
          return Promise.reject(new SyntaxError("Unexpected token < in JSON"));
        }
        // Clone through JSON so the vm realm never receives host objects.
        return Promise.resolve(JSON.parse(JSON.stringify(reply.body)));
      },
    };
  };

  const context = createContext({
    document: fakeDocument,
    window: fakeWindow,
    fetch: fakeFetch,
    console,
  });
  runInContext(extractScript(renderLiveShell(NONCE)), context, {
    filename: "dashboard-live-inline.js",
  });
  // The client's chain is promise-only; let every microtask and immediate
  // continuation drain before the harness is inspected.
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 8; round += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  };
  await settle();

  return {
    requests,
    timers,
    events,
    byId: (id) => fakeDocument.getElementById(id),
    text: (id) => fakeDocument.getElementById(id)?.textContent ?? "",
    settle,
  };
}

function viewRequests(harness: Harness): RecordedRequest[] {
  return harness.requests.filter((request) => request.url === "/view");
}

/**
 * Shared expectations of every failed launch exchange: one bootstrap attempt,
 * no session, no `/view`, no armed retry.
 */
function assertNoSession(harness: Harness): void {
  assert.equal(harness.requests.length, 1, "exactly one request is made");
  assert.equal(harness.requests[0].url, "/bootstrap", "only /bootstrap is tried");
  assert.deepEqual(
    viewRequests(harness),
    [],
    "the shell must not request /view without a session token",
  );
  assert.deepEqual(
    harness.timers.map((timer) => timer.delay),
    [],
    "no poll or idle timer may be armed, so nothing can retry",
  );
}

describe("live shell bootstrap handshake", () => {
  test("waits for the session token before requesting the view", async () => {
    let releaseBootstrap: (() => void) | undefined;
    const bootstrapHeld = new Promise<void>((resolve) => {
      releaseBootstrap = resolve;
    });
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: async (url) => {
        if (url === "/bootstrap") {
          await bootstrapHeld;
          return { status: 200, body: { token: SESSION } };
        }
        return { status: 200, body: VIEW_BODY };
      },
    });
    assert.deepEqual(
      harness.requests.map((request) => request.url),
      ["/bootstrap"],
      "nothing is requested while the exchange is unanswered",
    );
    releaseBootstrap?.();
    await harness.settle();
    assert.deepEqual(
      harness.requests.map((request) => request.url),
      ["/bootstrap", "/view"],
      "the view follows the answered exchange, proving the check above is live",
    );
  });

  test("sends POST /bootstrap with an empty JSON object and the launch bearer", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 200, body: { token: SESSION } }),
    });
    const request = harness.requests[0] ?? assert.fail("no request recorded");
    assert.equal(request.method, "POST", "the exchange is a POST");
    assert.equal(request.body, "{}", "the bootstrap body is exactly {}");
    assert.equal(
      request.headers["Content-Type"],
      "application/json",
      "the body is declared as JSON",
    );
    assert.equal(
      request.headers.Authorization,
      `Bearer ${LAUNCH}`,
      "the launch capability is the bootstrap bearer",
    );
  });

  test("keeps the launch capability out of the URL and out of the cookies", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 200, body: { token: SESSION } }),
    });
    const request = harness.requests[0] ?? assert.fail("no request recorded");
    const removedAt = harness.events.indexOf("replace-state");
    const sentAt = harness.events.indexOf("post:/bootstrap");
    assert.ok(
      removedAt >= 0 && removedAt < sentAt,
      "the fragment is removed before the launch capability is sent",
    );
    assert.ok(
      !request.url.includes(LAUNCH),
      "the launch capability never travels in a URL",
    );
    assert.equal(
      request.credentials,
      "omit",
      "no cookie or stored credential may accompany the exchange",
    );
  });

  test("uses the returned session token, not the launch, for the first /view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: (url) =>
        url === "/bootstrap"
          ? { status: 200, body: { token: SESSION } }
          : { status: 200, body: VIEW_BODY },
    });
    assert.notEqual(SESSION, LAUNCH, "the synthetic tokens are distinct");
    assert.equal(
      harness.requests.length,
      2,
      "one exchange and one view, nothing else",
    );
    const view = harness.requests[1];
    assert.equal(view.url, "/view", "the second request is the view");
    assert.equal(view.method, "POST", "the view is a POST");
    assert.equal(view.body, "{}", "the view body is exactly {}");
    assert.equal(
      view.headers.Authorization,
      `Bearer ${SESSION}`,
      "the view carries the session token returned by the server",
    );
    assert.equal(
      view.headers.Authorization.includes(LAUNCH),
      false,
      "the launch capability is a bookmark, never a session bearer",
    );
  });

  test("polls after a successful exchange, so a retry would be observable", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: (url) =>
        url === "/bootstrap"
          ? { status: 200, body: { token: SESSION } }
          : { status: 200, body: VIEW_BODY },
    });
    assert.ok(
      harness.timers.some((timer) => timer.delay === POLL_MS),
      "a successful session arms the 2 second poll timer",
    );
  });

  test("invalid JSON in a 200 reply is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 200, invalidJson: true }),
    });
    assertNoSession(harness);
    assert.equal(
      harness.text("notice"),
      NO_SESSION_NOTICE,
      "an unparseable body is reported as no issued session",
    );
  });

  test("a reply without a token is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 200, body: {} }),
    });
    assertNoSession(harness);
    assert.equal(
      harness.text("status-text"),
      SERVER_UNAVAILABLE,
      "a missing token leaves the server unusable, not the launch refused",
    );
    assert.equal(
      harness.text("notice"),
      NO_SESSION_NOTICE,
      "a missing token is reported as no issued session",
    );
  });

  test("an empty token is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 200, body: { token: "" } }),
    });
    assertNoSession(harness);
    assert.equal(
      harness.text("notice"),
      NO_SESSION_NOTICE,
      "an empty token is reported as no issued session",
    );
  });

  test("a non-string token is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 200, body: { token: 42 } }),
    });
    assertNoSession(harness);
    assert.equal(
      harness.text("notice"),
      NO_SESSION_NOTICE,
      "a non-string token is reported as no issued session",
    );
  });

  test("400 from bootstrap is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 400, body: { error: "bad-request" } }),
    });
    assertNoSession(harness);
    assert.equal(
      harness.text("status-text"),
      NOT_CONNECTED,
      "a refused exchange is reported as not connected",
    );
    assert.equal(
      harness.text("notice"),
      RECONNECT_NOTICE,
      "a refused exchange points at the reusable launcher file",
    );
  });

  test("401 and 403 reject the launch without a retry or a view", async () => {
    for (const status of [401, 403]) {
      const harness = await runShell({
        hash: `#${LAUNCH}`,
        reply: () => ({ status, body: { error: "forbidden" } }),
      });
      assertNoSession(harness);
      assert.equal(
        harness.text("status-text"),
        NOT_CONNECTED,
        `${status} is reported as not connected`,
      );
      assert.equal(
        harness.text("notice"),
        RECONNECT_NOTICE,
        `${status} points at the reusable launcher file instead of a key warning`,
      );
    }
  });

  test("503 from bootstrap is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 503, body: { error: "unavailable" } }),
    });
    assertNoSession(harness);
    assert.equal(
      harness.text("status-text"),
      SERVER_UNAVAILABLE,
      "a busy server is reported as unavailable",
    );
    assert.equal(
      harness.text("notice"),
      NO_SESSION_NOTICE,
      "a busy server is reported as no issued session",
    );
  });

  test("500 from bootstrap is reported the same way as any other server error", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 500, body: { error: "internal" } }),
    });
    assertNoSession(harness);
    assert.equal(
      harness.text("status-text"),
      SERVER_UNAVAILABLE,
      "the whole 5xx class stays on the server-unavailable branch",
    );
    assert.equal(
      harness.text("notice"),
      NO_SESSION_NOTICE,
      "a 500 is reported as no issued session too",
    );
  });

  test("sends nothing at all when the launcher fragment carries no capability", async () => {
    const harness = await runShell({
      hash: "",
      reply: () => ({ status: 200, body: { token: SESSION } }),
    });
    assert.deepEqual(harness.requests, [], "no request without a capability");
    assert.deepEqual(harness.timers, [], "no timer without a capability");
    assert.equal(
      harness.text("status-text"),
      NOT_CONNECTED,
      "the shell reports that it is not connected",
    );
    assert.equal(
      harness.text("notice"),
      RECONNECT_NOTICE,
      "the shell points at the reusable launcher file, not at a missing key",
    );
  });

  test("the bootstrap copy names no key in either locale", () => {
    const table = emittedTextTable();
    assert.deepEqual(
      table.statusNotConnected,
      { en: "Not connected", ru: "Не подключено" },
      "the refused-exchange status is translated in both locales",
    );
    assert.deepEqual(
      table.noticeReconnect,
      {
        en: "Open dashboard-launch.html to connect again.",
        ru: "Откройте dashboard-launch.html, чтобы подключиться снова.",
      },
      "the reconnect notice is translated in both locales",
    );
    assert.deepEqual(
      table.noticeBootstrapFailed,
      {
        en: "The server did not issue a session. Open dashboard-launch.html again and retry.",
        ru: "Сервер не выдал сессию. Откройте dashboard-launch.html заново и повторите.",
      },
      "the bootstrap-failure notice is translated in both locales",
    );
    for (const [key, pair] of Object.entries(table)) {
      for (const locale of ["en", "ru"] as const) {
        for (const phrase of STALE_KEY_WORDING) {
          assert.equal(
            pair[locale].toLowerCase().includes(phrase.toLowerCase()),
            false,
            `${key}.${locale} must not warn about a key ("${phrase}")`,
          );
        }
      }
    }
    const html = renderLiveShell(NONCE).toLowerCase();
    for (const phrase of STALE_KEY_WORDING) {
      assert.equal(
        html.includes(phrase.toLowerCase()),
        false,
        `the rendered shell must not carry stale key wording ("${phrase}")`,
      );
    }
  });
});

/* ------------------------------------------------------------------ */
/* session lifetime: visibility, idle expiry, failed, stale and late   */
/* ------------------------------------------------------------------ */

/**
 * Client-side idle window (`SESSION_IDLE_MS` in the inline client): an
 * authenticated panel closes itself after fifteen minutes without a switch,
 * halts polling and removes the profile data from the page.
 */
const SESSION_IDLE_MS = 900_000;

/** First instant of the synthetic clock, so recorded request times compare. */
const BASE_TIME = 1_700_000_000_000;

/** Sections the rendered shell ships hidden; only the client un-hides them. */
const HIDDEN_AT_LOAD = [
  "summary",
  "profiles-section",
  "log-section",
  "launcher-section",
];

/**
 * A valid `/view` reply carrying two profiles, one switch and one logged
 * error, so an applied view leaves observable profile data in the DOM.
 */
const POPULATED_VIEW = {
  data: {
    profiles: [
      { number: 1, requests: 12, errors: 1, lastUsedAt: 1_699_000_000_000 },
      { number: 2, requests: 3, errors: 0, lastUsedAt: 1_699_500_000_000 },
    ],
    switches: [{ at: 1_699_800_000_000, from: 1, to: 2, kind: "auto" }],
    active: 2,
    unattributed: 0,
  },
  profiles: [
    { number: 1, label: "профиль один", selectable: true },
    { number: 2, label: "профиль два", selectable: true },
  ],
  history: [
    {
      kind: "error",
      at: 1_699_900_000_000,
      profile: 1,
      cause: "quota",
      sources: ["step"],
      disposition: "stopped",
    },
  ],
  revision: "rev-2",
  recoverable: false,
};

/** A newer reply with three profiles, used to rank against a stale reply. */
const NEWER_VIEW = {
  data: {
    profiles: [
      { number: 1, requests: 1, errors: 0, lastUsedAt: 1_699_000_000_000 },
      { number: 2, requests: 2, errors: 0, lastUsedAt: 1_699_000_000_000 },
      { number: 3, requests: 3, errors: 0, lastUsedAt: 1_699_000_000_000 },
    ],
    switches: [],
    active: 3,
    unattributed: 0,
  },
  profiles: [
    { number: 3, label: "профиль три", selectable: true },
  ],
  history: [],
  revision: "rev-new",
  recoverable: false,
};

/** An older reply with a single profile, used to rank against `NEWER_VIEW`. */
const OLDER_VIEW = {
  data: {
    profiles: [
      { number: 1, requests: 1, errors: 0, lastUsedAt: 1_699_000_000_000 },
    ],
    switches: [],
    active: 1,
    unattributed: 0,
  },
  profiles: [{ number: 1, label: "профиль один", selectable: true }],
  history: [],
  revision: "rev-old",
  recoverable: false,
};

type LiveRequest = { url: string; at: number };

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {
    /* replaced synchronously by the promise constructor below */
  };
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Fake DOM node that keeps its listeners so the harness can dispatch clicks. */
function liveElement(tagName: string): FakeElement {
  const element = new FakeElement(tagName);
  const handlers: Record<string, Array<() => void>> = {};
  Object.defineProperty(element, "handlers", { value: handlers });
  element.addEventListener = (type?: string, handler?: () => void): void => {
    if (typeof type !== "string" || typeof handler !== "function") return;
    const list = handlers[type] ?? [];
    list.push(handler);
    handlers[type] = list;
  };
  return element;
}

function clickHandlers(element: FakeElement): Array<() => void> {
  const handlers = (
    element as unknown as { handlers?: Record<string, Array<() => void>> }
  ).handlers;
  return handlers?.click ?? [];
}

type LiveClock = {
  /** Absolute instant the shell started at, for comparing request times. */
  start: number;
  now: () => number;
  /** Runs every timer that becomes due inside the window, in order. */
  advance: (ms: number) => Promise<void>;
  /** Number of timers still armed. */
  pending: () => number;
};

type LiveHarness = {
  requests: LiveRequest[];
  clock: LiveClock;
  settle: () => Promise<void>;
  byId: (id: string) => FakeElement | undefined;
  text: (id: string) => string;
  childCount: (id: string) => number;
  viewCalls: () => number;
  /** Flips `document.hidden` and fires `visibilitychange`, as a browser does. */
  setHidden: (hidden: boolean) => void;
  /** Dispatches the click listener of the first rendered action button. */
  clickFirstAction: () => boolean;
};

/**
 * Runs the inline client against a controllable clock and visibility state.
 *
 * Unlike `runShell` above, this harness schedules timers instead of recording
 * them, so a case can let the 2 second poll loop tick and the 15 minute idle
 * deadline pass without waiting. `reply` receives the request URL and the
 * 1-based call number; returning a pending promise holds that reply back, which
 * is how a late or out-of-order response is produced.
 */
async function runLive(options: {
  reply: (url: string, call: number) => Reply | Promise<Reply>;
  hidden?: boolean;
  hash?: string;
}): Promise<LiveHarness> {
  const requests: LiveRequest[] = [];
  const elements = new Map<string, FakeElement>();
  for (const id of SEEDED_IDS) elements.set(id, liveElement("div"));
  for (const id of HIDDEN_AT_LOAD) {
    const element = elements.get(id);
    if (element) element.hidden = true;
  }
  const fields = new Map<string, FakeElement>();
  const timers = new Map<number, { at: number; fn: () => void }>();
  const visibility: Array<() => void> = [];
  let now = BASE_TIME;
  let nextTimerId = 1;

  const fakeDocument = {
    hidden: options.hidden === true,
    getElementById(id: string): FakeElement {
      const seeded = elements.get(id);
      if (seeded) return seeded;
      let created = fields.get(id);
      if (created === undefined) {
        created = liveElement("div");
        fields.set(id, created);
      }
      return created;
    },
    createElement(tagName: string): FakeElement {
      return liveElement(tagName);
    },
    addEventListener(type: string, listener: () => void): void {
      if (type === "visibilitychange" && typeof listener === "function") {
        visibility.push(listener);
      }
    },
  };

  const fakeWindow = {
    location: { hash: options.hash ?? `#${LAUNCH}`, pathname: "/", search: "" },
    history: {
      replaceState(): void {
        /* the launch fragment is not under test in these cases */
      },
    },
    setTimeout(handler: () => void, delay?: number): number {
      const id = nextTimerId;
      nextTimerId += 1;
      const wait =
        typeof delay === "number" && Number.isFinite(delay) ? Math.max(0, delay) : 0;
      timers.set(id, { at: now + wait, fn: handler });
      return id;
    },
    clearTimeout(id: number): void {
      timers.delete(Number(id));
    },
  };

  const fakeFetch = async (url: string) => {
    requests.push({ url, at: now });
    const reply = await options.reply(url, requests.length);
    return {
      status: reply.status,
      ok: reply.status >= 200 && reply.status < 300,
      json: () => {
        if ("invalidJson" in reply) {
          return Promise.reject(new SyntaxError("Unexpected token < in JSON"));
        }
        // Clone through JSON so the vm realm never receives host objects.
        return Promise.resolve(JSON.parse(JSON.stringify(reply.body)));
      },
    };
  };

  /** `Date` inside the sandbox reads the synthetic instant. */
  class ClockDate extends Date {
    constructor(value?: number) {
      super(value === undefined ? now : value);
    }

    static now(): number {
      return now;
    }
  }

  const context = createContext({
    document: fakeDocument,
    window: fakeWindow,
    fetch: fakeFetch,
    console,
    Date: ClockDate,
  });
  runInContext(extractScript(renderLiveShell(NONCE)), context, {
    filename: "dashboard-live-inline.js",
  });

  // Host immediates drain the client's promise chain; the client itself only
  // ever uses the fake `window` timers above.
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 6; round += 1) {
      await new Promise<void>((resolve) => setImmediate(() => resolve()));
    }
  };

  const advance = async (ms: number): Promise<void> => {
    const target = now + ms;
    let fired = 0;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | undefined;
      for (const [id, timer] of timers) {
        if (timer.at > target) continue;
        if (
          next === undefined ||
          timer.at < next.at ||
          (timer.at === next.at && id < next.id)
        ) {
          next = { id, at: timer.at, fn: timer.fn };
        }
      }
      if (next === undefined) break;
      fired += 1;
      assert.ok(fired < 20_000, "the fake clock must not run away");
      timers.delete(next.id);
      now = next.at;
      next.fn();
      await settle();
    }
    now = target;
    await settle();
  };

  await settle();

  const viewCalls = (): number =>
    requests.filter((request) => request.url === "/view").length;

  const firstActionButton = (): FakeElement | undefined => {
    const host = fakeDocument.getElementById("profiles-body");
    let found: FakeElement | undefined;
    const walk = (element: FakeElement): void => {
      if (found !== undefined) return;
      if (element.tagName === "button" && clickHandlers(element).length > 0) {
        found = element;
        return;
      }
      for (const child of element.children) walk(child);
    };
    walk(host);
    return found;
  };

  return {
    requests,
    clock: {
      start: BASE_TIME,
      now: () => now,
      advance,
      pending: () => timers.size,
    },
    settle,
    byId: (id) => fakeDocument.getElementById(id),
    text: (id) => fakeDocument.getElementById(id)?.textContent ?? "",
    childCount: (id) => fakeDocument.getElementById(id)?.children.length ?? 0,
    viewCalls,
    setHidden(value: boolean): void {
      fakeDocument.hidden = value;
      for (const listener of visibility) listener();
    },
    clickFirstAction(): boolean {
      const button = firstActionButton();
      if (button === undefined) return false;
      for (const handler of clickHandlers(button)) handler();
      return true;
    },
  };
}

/** Every `/view` the harness sent, in order. */
function liveViews(harness: LiveHarness): LiveRequest[] {
  return harness.requests.filter((request) => request.url === "/view");
}

function bootstrapThenView(view: unknown) {
  return (url: string): Reply =>
    url === "/bootstrap"
      ? { status: 200, body: { token: SESSION } }
      : { status: 200, body: view };
}

describe("live shell session lifetime", () => {
  test("visible valid views keep the session alive beyond thirty minutes", async () => {
    const harness = await runLive({ reply: bootstrapThenView(POPULATED_VIEW) });
    assert.equal(
      harness.byId("summary")?.hidden,
      false,
      "the first valid view un-hides the summary",
    );

    await harness.clock.advance(31 * 60_000);

    const lastView = liveViews(harness).at(-1);
    assert.ok(
      lastView !== undefined &&
        lastView.at >= harness.clock.start + 30 * 60_000,
      "a visible tab must still request /view after thirty minutes",
    );
    assert.ok(
      harness.text("status-text").startsWith("Connected"),
      "a visible, polled session must not be closed",
    );
    assert.equal(
      harness.text("notice").includes("15 idle minutes"),
      false,
      "the idle-expiry notice must not be shown to an actively polled tab",
    );
    assert.equal(
      harness.byId("summary")?.hidden,
      false,
      "the applied view must stay on screen past thirty minutes",
    );
    assert.equal(
      harness.byId("launcher-section")?.hidden,
      true,
      "the terminal launcher notice must stay hidden while the session lives",
    );
    assert.ok(
      harness.childCount("profiles-body") > 0,
      "the profile cards must not be removed while the tab is visible",
    );
  });

  test("hiding the tab suspends polling and showing it refreshes at once", async () => {
    const harness = await runLive({ reply: bootstrapThenView(POPULATED_VIEW) });
    const before = harness.viewCalls();
    assert.equal(before, 1, "the first view has been requested");

    harness.setHidden(true);
    await harness.clock.advance(5 * POLL_MS);

    assert.equal(
      harness.viewCalls(),
      before,
      "a hidden tab must not request /view on the poll interval",
    );
    assert.equal(
      harness.clock.pending(),
      1,
      "hiding must clear the poll timer and keep only the idle deadline",
    );
    assert.ok(
      harness.text("status-text").startsWith("Connected"),
      "hiding alone must not close the session",
    );

    harness.setHidden(false);
    await harness.settle();
    assert.equal(
      harness.viewCalls(),
      before + 1,
      "returning to the tab refreshes immediately instead of waiting for the poll",
    );
    assert.ok(
      harness.text("status-text").startsWith("Connected"),
      "the refreshed view reports a live connection",
    );
  });

  test("fifteen hidden minutes expire the session and wipe profile data", async () => {
    const harness = await runLive({ reply: bootstrapThenView(POPULATED_VIEW) });
    assert.ok(
      harness.childCount("profiles-body") > 0,
      "profile cards are rendered before expiry, so their removal is observable",
    );
    assert.ok(harness.childCount("log-body") > 0, "the journal is rendered before expiry");

    harness.setHidden(true);
    const hiddenAt = harness.viewCalls();
    await harness.clock.advance(SESSION_IDLE_MS + 60_000);

    assert.equal(
      harness.text("status-text"),
      "Session closed",
      "an abandoned session is closed after fifteen idle minutes",
    );
    assert.ok(
      harness.text("notice").includes("15 idle minutes"),
      "the notice names the fifteen minute idle window",
    );
    assert.equal(
      harness.childCount("profiles-body"),
      0,
      "profile data must be removed from the page",
    );
    assert.equal(harness.childCount("log-body"), 0, "the journal must be removed too");
    assert.equal(harness.childCount("alert"), 0, "the alert slot must be emptied");
    assert.equal(
      harness.byId("summary")?.hidden,
      true,
      "the statistics block is hidden again",
    );
    assert.equal(
      harness.byId("profiles-section")?.hidden,
      true,
      "the profile section is hidden again",
    );
    assert.equal(
      harness.byId("log-section")?.hidden,
      true,
      "the journal section is hidden again",
    );
    assert.equal(
      harness.byId("launcher-section")?.hidden,
      false,
      "the launcher instructions replace the data",
    );
    assert.equal(
      harness.viewCalls(),
      hiddenAt,
      "a hidden tab must not request /view while it expires",
    );
    assert.equal(
      harness.clock.pending(),
      0,
      "expiry must leave nothing armed, so nothing can poll again",
    );
  });

  test("a failing view cannot renew the session it is polling", async () => {
    const harness = await runLive({
      reply: (url, call) => {
        if (url === "/bootstrap") return { status: 200, body: { token: SESSION } };
        return call === 2
          ? { status: 200, body: POPULATED_VIEW }
          : { status: 503, body: { error: "unavailable" } };
      },
    });
    assert.equal(harness.text("status-text").startsWith("Connected"), true);

    await harness.clock.advance(10 * 60_000);
    assert.equal(
      harness.text("status-text"),
      "No data",
      "a failed view is reported and retried, not applied",
    );
    assert.ok(
      harness.viewCalls() > 1,
      "the client keeps retrying a failed view on the poll interval",
    );

    await harness.clock.advance(6 * 60_000);
    assert.equal(
      harness.text("status-text"),
      "Session closed",
      "failed polls must not extend the fifteen minute deadline",
    );
    assert.equal(
      harness.childCount("profiles-body"),
      0,
      "the data from the last good view is removed at expiry",
    );

    const closedAt = harness.viewCalls();
    await harness.clock.advance(5 * 60_000);
    assert.equal(
      harness.viewCalls(),
      closedAt,
      "a closed session must stop polling even though the server kept failing",
    );
  });

  test("a late valid reply cannot revive an expired session", async () => {
    const held = deferred<Reply>();
    const harness = await runLive({
      reply: (url, call) => {
        if (url === "/bootstrap") return { status: 200, body: { token: SESSION } };
        return call === 2 ? { status: 200, body: POPULATED_VIEW } : held.promise;
      },
    });
    assert.ok(
      harness.childCount("profiles-body") > 0,
      "the first view is applied before the second one is held",
    );
    // The next poll is what gets held back: let the 2 second timer fire.
    await harness.clock.advance(POLL_MS);
    assert.equal(harness.viewCalls(), 2, "the pending poll is the held reply");

    await harness.clock.advance(SESSION_IDLE_MS + 60_000);
    assert.equal(
      harness.text("status-text"),
      "Session closed",
      "the session expires while the reply is still outstanding",
    );

    held.resolve({ status: 200, body: NEWER_VIEW });
    await harness.settle();

    assert.equal(
      harness.text("status-text"),
      "Session closed",
      "a late reply must not overwrite the closed status",
    );
    assert.equal(
      harness.byId("summary")?.hidden,
      true,
      "a late reply must not un-hide the statistics block",
    );
    assert.equal(
      harness.byId("launcher-section")?.hidden,
      false,
      "the launcher instructions stay visible",
    );
    assert.equal(
      harness.childCount("profiles-body"),
      0,
      "a late reply must not put profile data back on the page",
    );
    assert.equal(
      harness.viewCalls(),
      2,
      "a late reply must not start another poll",
    );
    assert.equal(
      harness.clock.pending(),
      0,
      "a late reply must not arm a timer",
    );
  });

  test("a stale view reply cannot replace newer data", async () => {
    const older = deferred<Reply>();
    const newer = deferred<Reply>();
    let viewCall = 0;
    const harness = await runLive({
      reply: (url) => {
        if (url === "/bootstrap") return { status: 200, body: { token: SESSION } };
        if (url === "/switch") {
          return { status: 200, body: { outcome: "activated", recovery: "none" } };
        }
        viewCall += 1;
        if (viewCall === 1) return { status: 200, body: POPULATED_VIEW };
        return viewCall === 2 ? older.promise : newer.promise;
      },
    });
    assert.equal(
      harness.text("stat-profiles"),
      "2",
      "the first view reports its two profiles",
    );

    assert.equal(harness.clickFirstAction(), true, "a switch button is rendered");
    await harness.settle();
    assert.equal(harness.viewCalls(), 2, "the first switch forces a view, still pending");

    assert.equal(
      harness.clickFirstAction(),
      true,
      "a second switch is possible while the first view is outstanding",
    );
    await harness.settle();
    assert.equal(harness.viewCalls(), 3, "the second switch forces a second view");

    newer.resolve({ status: 200, body: NEWER_VIEW });
    await harness.settle();
    assert.equal(
      harness.text("stat-profiles"),
      "3",
      "the newer reply is applied",
    );

    older.resolve({ status: 200, body: OLDER_VIEW });
    await harness.settle();
    assert.equal(
      harness.text("stat-profiles"),
      "3",
      "the stale reply must be discarded instead of restoring older data",
    );
    assert.equal(
      harness.text("stat-active-value"),
      "#3",
      "the active profile stays the one from the newer reply",
    );
  });
});