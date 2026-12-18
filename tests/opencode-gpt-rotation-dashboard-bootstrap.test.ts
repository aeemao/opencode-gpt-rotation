/**
 * Live shell bootstrap handshake (`dashboard-live.ts`).
 *
 * The user-visible symptom this file pins down is the shell notice
 * `Сервер не выдал сессию`: it must appear only when the server answered the
 * launch exchange with a 5xx or with a 200 that carried no usable session, and
 * that answer must never be retried and must never be followed by a `POST /view`.
 *
 * Contract under test (inline client inside `renderLiveShell(nonce)`):
 * - the launch capability from `location.hash` is removed from the address
 *   bar before the first exchange and is sent as `POST /bootstrap` with the
 *   body `{}` and `Authorization: Bearer <launch>`; it stays only in closure
 *   memory and is reused for transparent reauthentication after an expired
 *   session or a rejected view token;
 * - a reply with `{ token }` (non-empty string, different from the launch)
 *   becomes the bearer of the first `POST /view`;
 * - an absent capability sends nothing at all and shows `Not connected` with
 *   the reconnect notice, because the launcher file is reusable;
 * - 400, 401 and 403 on the initial exchange mean the launch exchange was not
 *   accepted: the shell shows `Not connected` plus the reconnect notice and
 *   ends the attempt without a retry, without arming the 2 second poll timer
 *   and without requesting `/view`;
 * - a 5xx, a network failure, an unparseable body, or a missing, empty or
 *   non-string `token` on the initial exchange means the server issued no
 *   session: the shell shows `Server unavailable` or `No connection` plus the
 *   bootstrap-failure notice, arms no timer, and keeps the capability for a
 *   later visibility, online or user-action retry rather than polling;
 * - hidden tabs stop both poll and idle timers and send no requests; returning
 *   after more than fifteen hidden minutes performs one reauthentication and
 *   one view;
 * - a transient reauthentication failure (503 or network) pauses in a
 *   retryable pending state, keeps the capability, arms no timer, and retries
 *   only on visibility, online or a user action; repeated successful
 *   reauthentication cycles leave no duplicate timers;
 * - 400, 401 and 403 on reauthentication are terminal: the capability is
 *   cleared, no further retry occurs, and the neutral reconnect notice is
 *   shown;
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
/** Replacement session bearer issued by an automatic reauthentication. */
const SESSION2 = "St0ken_2a9c4e6f8b1d3a5c7e9f0b2d4a6c8e1f";
const SESSION3 = "St0ken_3b8d5f7a9c2e4b6d8f0a1c3e5b7d9f2a";
const SESSION4 = "St0ken_4c9e6a8b1d3f5c7e9a2b4d6f8c0e1a3b";
const NONCE = "n0nce-bootstrap";

/** Documented poll interval of the inline client (`POLL_MS`). */
const POLL_MS = 2000;

/** Status and notices of the documented bootstrap outcomes. */
const NO_SESSION_NOTICE =
  "The server did not issue a session. The launch capability is kept in this tab’s memory: return to the tab, restore the connection or try an action to reconnect. If the server was restarted, open dashboard-launch.html again and retry.";
/** Notice for an initial or reauthentication bootstrap network failure. */
const NO_PRELAUNCH_NOTICE =
  "The local server did not respond. Make sure the plugin is enabled: the dashboard is available while it runs. The launch capability is kept in this tab’s memory: return to the tab, restore the connection or try an action to reconnect. If the server was restarted, open the private dashboard-launch.html file again and retry.";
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
        en: "The server did not issue a session. The launch capability is kept in this tab’s memory: return to the tab, restore the connection or try an action to reconnect. If the server was restarted, open dashboard-launch.html again and retry.",
        ru: "Сервер не выдал сессию. Код запуска хранится в памяти этой вкладки: вернитесь во вкладку, восстановите соединение или попробуйте действие, чтобы подключиться снова. Если сервер был перезапущен, откройте dashboard-launch.html заново и повторите.",
      },
      "the bootstrap-failure notice is translated in both locales",
    );
    assert.deepEqual(
      table.noticeNoPrelaunchReply,
      {
        en: "The local server did not respond. Make sure the plugin is enabled: the dashboard is available while it runs. The launch capability is kept in this tab’s memory: return to the tab, restore the connection or try an action to reconnect. If the server was restarted, open the private dashboard-launch.html file again and retry.",
        ru: "Локальный сервер не ответил. Убедитесь, что плагин включён: панель доступна, пока он работает. Код запуска хранится в памяти этой вкладки: вернитесь во вкладку, восстановите соединение или попробуйте действие, чтобы подключиться снова. Если сервер был перезапущен, откройте приватный файл запуска dashboard-launch.html заново и повторите.",
      },
      "the network-failure notice is translated in both locales",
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

type LiveRequest = {
  url: string;
  at: number;
  method: string;
  headers: Record<string, string>;
  body: string;
  credentials: string;
};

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
  /** Final location after any `history.replaceState` calls. */
  location: { hash: string; pathname: string; search: string };
  /** URLs passed to `history.replaceState`. */
  urlHistory: string[];
  /** Every write to localStorage or sessionStorage. */
  storageWrites: Array<{ area: string; key: string; value: string }>;
  /** Every `document.cookie` assignment. */
  cookieWrites: string[];
  /** Flips `document.hidden` and fires `visibilitychange`, as a browser does. */
  setHidden: (hidden: boolean) => void;
  /** Fires the window `online` listener, as a browser does. */
  fireOnline: () => void;
  /** Dispatches the click listener of the first rendered action button. */
  clickFirstAction: () => boolean;
  /** Dispatches the `change` listener of a rendered preference control. */
  fireChange: (id: string) => boolean;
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
  reply: (
    url: string,
    call: number,
    request: LiveRequest,
  ) => Reply | Promise<Reply>;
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
  const online: Array<() => void> = [];
  const urlHistory: string[] = [];
  const storageWrites: Array<{ area: string; key: string; value: string }> = [];
  const cookieWrites: string[] = [];
  let now = BASE_TIME;
  let nextTimerId = 1;

  const makeStorage = (area: string) => {
    const data = new Map<string, string>();
    const api = {
      getItem(key: string): string | null {
        return data.has(String(key)) ? data.get(String(key)) ?? null : null;
      },
      setItem(key: string, value: string): void {
        data.set(String(key), String(value));
        storageWrites.push({ area, key: String(key), value: String(value) });
      },
      removeItem(key: string): void {
        data.delete(String(key));
        storageWrites.push({ area, key: String(key), value: "" });
      },
      clear(): void {
        data.clear();
        storageWrites.push({ area, key: "", value: "" });
      },
    };
    return new Proxy(api, {
      set(_target, prop, value) {
        if (typeof prop === "string") {
          data.set(prop, String(value));
          storageWrites.push({ area, key: prop, value: String(value) });
        }
        return true;
      },
      get(target, prop) {
        if (typeof prop === "string" && !(prop in target)) {
          return data.get(prop);
        }
        return Reflect.get(target, prop);
      },
    });
  };

  const location = {
    hash: options.hash ?? `#${LAUNCH}`,
    pathname: "/",
    search: "",
  };

  const fakeDocument = {
    hidden: options.hidden === true,
    cookie: "",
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
  Object.defineProperty(fakeDocument, "cookie", {
    get: () => "",
    set(value: string) {
      cookieWrites.push(String(value));
    },
    configurable: true,
  });

  const fakeWindow = {
    location,
    addEventListener(type: string, listener: () => void): void {
      if (type === "online" && typeof listener === "function") {
        online.push(listener);
      }
    },
    history: {
      replaceState(_state: unknown, _title: string, url?: string): void {
        const next = typeof url === "string" ? url : "";
        urlHistory.push(next);
        const hashAt = next.indexOf("#");
        const queryAt = next.indexOf("?");
        location.hash = hashAt >= 0 ? next.slice(hashAt) : "";
        location.search =
          queryAt >= 0 ? next.slice(queryAt, hashAt >= 0 ? hashAt : undefined) : "";
        location.pathname =
          queryAt >= 0
            ? next.slice(0, queryAt)
            : hashAt >= 0
              ? next.slice(0, hashAt)
              : next || "/";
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

  const fakeFetch = async (url: string, init?: Record<string, unknown>) => {
    const headers = (init?.headers as Record<string, string>) ?? {};
    const request: LiveRequest = {
      url,
      at: now,
      method: String(init?.method ?? ""),
      headers: { ...headers },
      body: String(init?.body ?? ""),
      credentials: String(init?.credentials ?? ""),
    };
    requests.push(request);
    const reply = await options.reply(url, requests.length, request);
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
    localStorage: makeStorage("localStorage"),
    sessionStorage: makeStorage("sessionStorage"),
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
    location,
    urlHistory,
    storageWrites,
    cookieWrites,
    setHidden(value: boolean): void {
      fakeDocument.hidden = value;
      for (const listener of visibility) listener();
    },
    fireOnline(): void {
      for (const listener of online) listener();
    },
    clickFirstAction(): boolean {
      const button = firstActionButton();
      if (button === undefined) return false;
      for (const handler of clickHandlers(button)) handler();
      return true;
    },
    fireChange(id: string): boolean {
      const element = fakeDocument.getElementById(id);
      const handlers = (
        element as unknown as
          | { handlers?: Record<string, Array<() => void>> }
          | undefined
      )?.handlers;
      const list = handlers?.change ?? [];
      if (list.length === 0) return false;
      for (const handler of list) handler();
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
      0,
      "hiding clears both the poll timer and the idle deadline timer",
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

  test("fifteen hidden minutes reconnect automatically when the capability is accepted", async () => {
    let bootstraps = 0;
    let sessionOneValid = true;
    const harness = await runLive({
      reply: (url, _call, request) => {
        if (url === "/bootstrap") {
          bootstraps += 1;
          return {
            status: 200,
            body: { token: bootstraps === 1 ? SESSION : SESSION2 },
          };
        }
        if (url === "/view") {
          if (request.headers.Authorization === `Bearer ${SESSION}`) {
            return sessionOneValid
              ? { status: 200, body: POPULATED_VIEW }
              : { status: 401, body: { error: "session-expired" } };
          }
          if (request.headers.Authorization === `Bearer ${SESSION2}`) {
            return { status: 200, body: POPULATED_VIEW };
          }
        }
        return { status: 500, body: { error: "unexpected" } };
      },
    });
    assert.ok(
      harness.childCount("profiles-body") > 0,
      "profile cards are rendered before expiry, so the reconnect is observable",
    );
    assert.ok(harness.childCount("log-body") > 0, "the journal is rendered before expiry");

    harness.setHidden(true);
    await harness.clock.advance(SESSION_IDLE_MS + 60_000);
    sessionOneValid = false;
    harness.setHidden(false);
    await harness.settle();
    if (bootstraps < 2) {
      await harness.clock.advance(POLL_MS);
      await harness.settle();
    }
    if (
      !liveViews(harness).some(
        (request) => request.headers.Authorization === `Bearer ${SESSION2}`,
      )
    ) {
      await harness.clock.advance(POLL_MS);
      await harness.settle();
    }

    const bootstrapRequests = harness.requests.filter(
      (request) => request.url === "/bootstrap",
    );
    assert.equal(
      bootstrapRequests.length,
      2,
      "idle expiry performs exactly one automatic bootstrap",
    );
    assert.equal(
      bootstrapRequests[1].headers.Authorization,
      `Bearer ${LAUNCH}`,
      "automatic reconnect reuses the capability retained in memory",
    );
    assert.equal(
      liveViews(harness).at(-1)?.headers.Authorization,
      `Bearer ${SESSION2}`,
      "polling resumes with the replacement session token",
    );
    assert.ok(
      harness.text("status-text").startsWith("Connected"),
      "the dashboard reconnects instead of closing the session",
    );
    assert.equal(
      harness.text("notice").includes("15 idle minutes"),
      false,
      "the idle-expiry notice is not shown after a successful reconnect",
    );
    assert.notEqual(
      harness.text("notice"),
      RECONNECT_NOTICE,
      "the neutral reconnect notice is not shown when reconnect succeeds",
    );
    assert.equal(
      harness.byId("summary")?.hidden,
      false,
      "the summary is visible after automatic reconnect",
    );
    assert.ok(
      harness.childCount("profiles-body") > 0,
      "profile data is present after automatic reconnect",
    );
    assert.equal(
      harness.byId("launcher-section")?.hidden,
      true,
      "the launcher instructions stay hidden after automatic reconnect",
    );
    assert.ok(
      harness.clock.pending() <= 2,
      "automatic reconnect leaves no duplicate poll or idle timers",
    );
    const before = harness.viewCalls();
    await harness.clock.advance(POLL_MS);
    assert.ok(
      harness.viewCalls() > before,
      "polling continues after automatic reconnect",
    );
  });

  test("fifteen hidden minutes with a rejected capability show the neutral reconnect notice", async () => {
    for (const status of [401, 403]) {
      let bootstraps = 0;
      let sessionOneValid = true;
      const harness = await runLive({
        reply: (url, _call, request) => {
          if (url === "/bootstrap") {
            bootstraps += 1;
            return bootstraps === 1
              ? { status: 200, body: { token: SESSION } }
              : { status, body: { error: "server-restarted" } };
          }
          if (
            url === "/view" &&
            request.headers.Authorization === `Bearer ${SESSION}`
          ) {
            return sessionOneValid
              ? { status: 200, body: POPULATED_VIEW }
              : { status: 401, body: { error: "session-expired" } };
          }
          return { status: 500, body: { error: "unexpected" } };
        },
      });
      assert.ok(
        harness.childCount("profiles-body") > 0,
        `${status}: profile cards are rendered before expiry`,
      );

      harness.setHidden(true);
      await harness.clock.advance(SESSION_IDLE_MS + 60_000);
      sessionOneValid = false;
      harness.setHidden(false);
      await harness.settle();
      if (bootstraps < 2) {
        await harness.clock.advance(POLL_MS);
        await harness.settle();
      }

      const bootstrapRequests = harness.requests.filter(
        (request) => request.url === "/bootstrap",
      );
      assert.equal(
        bootstrapRequests.length,
        2,
        `${status}: idle expiry tries one automatic bootstrap`,
      );
      assert.equal(
        bootstrapRequests[1].headers.Authorization,
        `Bearer ${LAUNCH}`,
        `${status}: the rejected attempt still uses the retained capability`,
      );
      assert.equal(
        harness.text("notice"),
        RECONNECT_NOTICE,
        `${status}: a rejected capability shows the neutral reconnect notice`,
      );
      assert.equal(
        harness.text("notice").includes("15 idle minutes"),
        false,
        `${status}: no idle-refresh notice is shown`,
      );
      assert.equal(
        harness.childCount("profiles-body"),
        0,
        `${status}: profile data is removed from the page`,
      );
      assert.equal(
        harness.childCount("log-body"),
        0,
        `${status}: the journal is removed too`,
      );
      assert.equal(
        harness.byId("launcher-section")?.hidden,
        false,
        `${status}: launcher instructions replace the data`,
      );
      assert.equal(
        harness.clock.pending(),
        0,
        `${status}: halt leaves nothing armed, so nothing can poll again`,
      );
      const after = harness.requests.length;
      await harness.clock.advance(5 * POLL_MS);
      assert.equal(
        harness.requests.length,
        after,
        `${status}: the halted shell sends no further requests`,
      );
    }
  });

  test("a failing view cannot renew the session it is polling", async () => {
    let bootstraps = 0;
    const harness = await runLive({
      reply: (url, call) => {
        if (url === "/bootstrap") {
          bootstraps += 1;
          return {
            status: 200,
            body: { token: bootstraps === 1 ? SESSION : SESSION2 },
          };
        }
        return call === 2
          ? { status: 200, body: POPULATED_VIEW }
          : { status: 503, body: { error: "unavailable" } };
      },
    });
    assert.equal(harness.text("status-text").startsWith("Connected"), true);
    assert.ok(
      harness.childCount("profiles-body") > 0,
      "the good view renders profile data before the server starts failing",
    );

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
    assert.equal(
      bootstraps,
      1,
      "failed views do not trigger reauthentication before the idle deadline",
    );

    await harness.clock.advance(6 * 60_000);
    const bootstrapRequests = harness.requests.filter(
      (request) => request.url === "/bootstrap",
    );
    assert.equal(
      bootstrapRequests.length,
      2,
      "idle expiry after failing polls performs exactly one automatic reauthentication",
    );
    assert.equal(
      bootstrapRequests[1].at,
      harness.clock.start + SESSION_IDLE_MS,
      "failed polls must not extend the fifteen minute deadline",
    );
    assert.equal(
      bootstrapRequests[1].headers.Authorization,
      `Bearer ${LAUNCH}`,
      "reauthentication reuses the retained capability, not the expired session",
    );
    assert.equal(
      bootstrapRequests[1].body,
      "{}",
      "reauthentication sends the bootstrap body",
    );
    assert.equal(
      bootstrapRequests[1].credentials,
      "omit",
      "reauthentication sends no cookie or stored credential",
    );
    assert.equal(
      liveViews(harness).at(-1)?.headers.Authorization,
      `Bearer ${SESSION2}`,
      "polling resumes with the replacement session token",
    );
    for (const request of harness.requests) {
      assert.equal(
        request.url.includes(LAUNCH),
        false,
        "the capability never appears in a request URL",
      );
      assert.equal(
        request.body.includes(LAUNCH),
        false,
        "the capability never appears in a request body",
      );
      if (request.url === "/view") {
        assert.notEqual(
          request.headers.Authorization,
          `Bearer ${LAUNCH}`,
          "the capability never becomes a session bearer",
        );
      }
    }
    assert.notEqual(
      harness.text("notice"),
      RECONNECT_NOTICE,
      "an accepted capability after idle expiry does not show the neutral reconnect notice",
    );
    assert.equal(
      harness.text("status-text"),
      "No data",
      "an accepted capability keeps the session open while views still fail",
    );
    assert.ok(
      harness.childCount("profiles-body") > 0,
      "profile data is not wiped while the capability is accepted",
    );
    assert.equal(
      harness.byId("launcher-section")?.hidden,
      true,
      "the terminal launcher panel stays hidden while the session is alive",
    );
    const before = harness.viewCalls();
    await harness.clock.advance(POLL_MS);
    assert.ok(
      harness.viewCalls() > before,
      "polling continues after the automatic reauthentication",
    );

    for (const status of [401, 403]) {
      let rejectedBootstraps = 0;
      const rejected = await runLive({
        reply: (url, call) => {
          if (url === "/bootstrap") {
            rejectedBootstraps += 1;
            return rejectedBootstraps === 1
              ? { status: 200, body: { token: SESSION } }
              : { status, body: { error: "server-restarted" } };
          }
          return call === 2
            ? { status: 200, body: POPULATED_VIEW }
            : { status: 503, body: { error: "unavailable" } };
        },
      });
      await rejected.clock.advance(10 * 60_000);
      assert.equal(
        rejected.text("status-text"),
        "No data",
        `${status}: a failed view is reported and retried before expiry`,
      );
      assert.equal(
        rejectedBootstraps,
        1,
        `${status}: failed views do not trigger reauthentication before the deadline`,
      );

      await rejected.clock.advance(6 * 60_000);
      const rejectedBootstrapRequests = rejected.requests.filter(
        (request) => request.url === "/bootstrap",
      );
      assert.equal(
        rejectedBootstrapRequests.length,
        2,
        `${status}: idle expiry tries one automatic reauthentication`,
      );
      assert.equal(
        rejectedBootstrapRequests[1].at,
        rejected.clock.start + SESSION_IDLE_MS,
        `${status}: failed polls must not extend the fifteen minute deadline`,
      );
      assert.equal(
        rejectedBootstrapRequests[1].headers.Authorization,
        `Bearer ${LAUNCH}`,
        `${status}: the rejected attempt uses the retained capability`,
      );
      assert.equal(
        rejectedBootstrapRequests[1].body,
        "{}",
        `${status}: the rejected attempt sends the bootstrap body`,
      );
      assert.equal(
        rejectedBootstrapRequests[1].credentials,
        "omit",
        `${status}: the rejected attempt sends no cookie or stored credential`,
      );
      assert.equal(
        rejected.text("notice"),
        RECONNECT_NOTICE,
        `${status}: a rejected capability shows the neutral reconnect notice`,
      );
      assert.notEqual(
        rejected.text("status-text"),
        "Session closed",
        `${status}: a rejected reauthentication is not shown as a closed session`,
      );
      assert.equal(
        rejected.childCount("profiles-body"),
        0,
        `${status}: profile data from the last good view is removed on rejection`,
      );
      assert.equal(
        rejected.childCount("log-body"),
        0,
        `${status}: the journal is removed on rejection`,
      );
      assert.equal(
        rejected.byId("launcher-section")?.hidden,
        false,
        `${status}: launcher instructions replace the data on rejection`,
      );
      assert.equal(
        rejected.clock.pending(),
        0,
        `${status}: a rejected capability leaves nothing armed`,
      );
      for (const request of rejected.requests) {
        assert.equal(
          request.url.includes(LAUNCH),
          false,
          `${status}: the capability never appears in a request URL`,
        );
        assert.equal(
          request.body.includes(LAUNCH),
          false,
          `${status}: the capability never appears in a request body`,
        );
        if (request.url === "/view") {
          assert.notEqual(
            request.headers.Authorization,
            `Bearer ${LAUNCH}`,
            `${status}: the capability never becomes a session bearer`,
          );
        }
      }
      const requestsAtHalt = rejected.requests.length;
      await rejected.clock.advance(5 * 60_000);
      assert.equal(
        rejected.requests.length,
        requestsAtHalt,
        `${status}: a halted session stops polling even though the server kept failing`,
      );
    }
  });

  test("a late valid reply cannot revive an expired session", async () => {
    for (const outcome of ["rejected", "accepted"] as const) {
      const held = deferred<Reply>();
      const reauthReply = deferred<Reply>();
      let bootstraps = 0;
      let oldViews = 0;
      const harness = await runLive({
        reply: (url, _call, request) => {
          if (url === "/bootstrap") {
            bootstraps += 1;
            return bootstraps === 1
              ? { status: 200, body: { token: SESSION } }
              : reauthReply.promise;
          }
          if (url === "/view") {
            if (request.headers.Authorization === `Bearer ${SESSION2}`) {
              return { status: 200, body: NEWER_VIEW };
            }
            if (request.headers.Authorization === `Bearer ${SESSION}`) {
              oldViews += 1;
              return oldViews === 1
                ? { status: 200, body: POPULATED_VIEW }
                : held.promise;
            }
          }
          return { status: 500, body: { error: "unexpected" } };
        },
      });
      assert.ok(
        harness.childCount("profiles-body") > 0,
        `${outcome}: the first view is applied before the next poll is held`,
      );
      // The next poll is what gets held back: let the 2 second timer fire.
      await harness.clock.advance(POLL_MS);
      assert.equal(
        harness.viewCalls(),
        2,
        `${outcome}: the pending poll is the held old-session reply`,
      );

      await harness.clock.advance(SESSION_IDLE_MS + 60_000);
      assert.equal(
        harness.text("status-text"),
        "Connecting…",
        `${outcome}: idle expiry enters reauthentication while the old reply is still outstanding`,
      );
      const bootstrapRequests = harness.requests.filter(
        (request) => request.url === "/bootstrap",
      );
      assert.equal(
        bootstrapRequests.length,
        2,
        `${outcome}: idle expiry posts one bootstrap for reauthentication`,
      );
      assert.equal(
        bootstrapRequests[1].headers.Authorization,
        `Bearer ${LAUNCH}`,
        `${outcome}: reauthentication reuses the retained capability`,
      );
      assert.equal(
        bootstrapRequests[1].body,
        "{}",
        `${outcome}: reauthentication sends the bootstrap body`,
      );
      assert.equal(
        harness.clock.pending(),
        0,
        `${outcome}: no timer is armed while reauthentication is outstanding`,
      );

      if (outcome === "rejected") {
        reauthReply.resolve({ status: 401, body: { error: "server-restarted" } });
        await harness.settle();
        assert.equal(
          harness.text("notice"),
          RECONNECT_NOTICE,
          `${outcome}: a rejected capability shows the neutral reconnect notice`,
        );
        assert.notEqual(
          harness.text("status-text"),
          "Session closed",
          `${outcome}: a rejected reauthentication is not shown as a closed session`,
        );
        assert.equal(
          harness.byId("launcher-section")?.hidden,
          false,
          `${outcome}: the launcher instructions replace the data`,
        );

        held.resolve({ status: 200, body: NEWER_VIEW });
        await harness.settle();

        assert.equal(
          harness.text("status-text"),
          "Session ended",
          `${outcome}: a late old-session reply must not overwrite the halted status`,
        );
        assert.equal(
          harness.text("notice"),
          RECONNECT_NOTICE,
          `${outcome}: the neutral reconnect notice stays after the late reply`,
        );
        assert.equal(
          harness.byId("summary")?.hidden,
          true,
          `${outcome}: a late reply must not un-hide the statistics block`,
        );
        assert.equal(
          harness.byId("launcher-section")?.hidden,
          false,
          `${outcome}: the launcher instructions stay visible`,
        );
        assert.equal(
          harness.childCount("profiles-body"),
          0,
          `${outcome}: a late reply must not put profile data back on the page`,
        );
        assert.equal(
          harness.viewCalls(),
          2,
          `${outcome}: a late reply must not start another view`,
        );
        assert.equal(
          harness.clock.pending(),
          0,
          `${outcome}: a late reply must not arm a timer`,
        );
        const requestsAtHalt = harness.requests.length;
        await harness.clock.advance(5 * POLL_MS);
        assert.equal(
          harness.requests.length,
          requestsAtHalt,
          `${outcome}: the halted shell sends nothing after the late reply`,
        );
        continue;
      }

      reauthReply.resolve({ status: 200, body: { token: SESSION2 } });
      await harness.settle();
      assert.ok(
        harness.text("status-text").startsWith("Connected"),
        `${outcome}: an accepted capability reconnects with the replacement session`,
      );
      assert.equal(
        harness.text("stat-profiles"),
        "3",
        `${outcome}: the new session renders its own newer view`,
      );
      assert.equal(
        harness.viewCalls(),
        3,
        `${outcome}: the new session requests one view with the replacement token`,
      );
      assert.ok(
        harness.clock.pending() <= 2,
        `${outcome}: reauthentication leaves at most one poll timer and one idle deadline`,
      );

      held.resolve({ status: 200, body: OLDER_VIEW });
      await harness.settle();

      assert.equal(
        harness.text("status-text").startsWith("Connected"),
        true,
        `${outcome}: a late old-session reply must not replace the new session status`,
      );
      assert.equal(
        harness.text("stat-profiles"),
        "3",
        `${outcome}: a late old-session reply must not overwrite the new session data`,
      );
      assert.equal(
        harness.text("stat-active-value"),
        "#3",
        `${outcome}: the active profile stays the one from the new session view`,
      );
      assert.equal(
        harness.byId("summary")?.hidden,
        false,
        `${outcome}: the summary stays visible after the late reply`,
      );
      assert.equal(
        harness.byId("launcher-section")?.hidden,
        true,
        `${outcome}: the launcher instructions stay hidden for the live session`,
      );
      assert.ok(
        harness.childCount("profiles-body") > 0,
        `${outcome}: the new session profile data stays rendered`,
      );
      assert.ok(
        harness.clock.pending() <= 2,
        `${outcome}: the late reply leaves no duplicate timer armed`,
      );

      const viewsBefore = harness.viewCalls();
      await harness.clock.advance(3 * POLL_MS);
      assert.equal(
        harness.viewCalls() - viewsBefore,
        3,
        `${outcome}: each poll interval yields exactly one view after the late reply`,
      );
      assert.equal(
        bootstraps,
        2,
        `${outcome}: continued polling does not bootstrap again`,
      );
      assert.ok(
        harness.clock.pending() <= 2,
        `${outcome}: no timer accumulates across continued polls`,
      );
    }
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

  test("a late 401 that arrives while the tab is hidden pauses without a bootstrap", async () => {
    const late = deferred<Reply>();
    let bootstraps = 0;
    const harness = await runLive({
      reply: (url, call) => {
        if (url === "/bootstrap") {
          bootstraps += 1;
          return {
            status: 200,
            body: { token: bootstraps === 1 ? SESSION : SESSION2 },
          };
        }
        return call === 2
          ? { status: 200, body: POPULATED_VIEW }
          : late.promise;
      },
    });
    assert.equal(
      harness.text("stat-profiles"),
      "2",
      "the visible view is applied before the poll is issued",
    );

    await harness.clock.advance(POLL_MS);
    assert.equal(harness.viewCalls(), 2, "the poll request is still outstanding");

    harness.setHidden(true);
    late.resolve({ status: 401, body: { error: "unauthorized" } });
    await harness.settle();
    assert.equal(
      bootstraps,
      1,
      "a hidden tab must not bootstrap a replacement session",
    );
    assert.equal(
      harness.clock.pending(),
      0,
      "the paused shell arms no poll or idle timer, so nothing retries while hidden",
    );
    assert.equal(
      harness.text("notice"),
      "",
      "pausing for the hidden tab is not reported as a failure",
    );

    harness.setHidden(false);
    await harness.settle();
    const bootstrapRequests = harness.requests.filter(
      (request) => request.url === "/bootstrap",
    );
    assert.equal(
      bootstrapRequests.length,
      2,
      "returning to the paused tab retries the retained capability exactly once",
    );
    assert.equal(
      bootstrapRequests[1].headers.Authorization,
      `Bearer ${LAUNCH}`,
      "the visibility retry reuses the retained capability",
    );
    assert.equal(
      liveViews(harness).at(-1)?.headers.Authorization,
      `Bearer ${SESSION2}`,
      "polling resumes with the replacement session token",
    );
  });
});

describe("live shell switch writes", () => {
  test("a switch drops the poll already in flight, so its late reply cannot publish", async () => {
    const poll = deferred<Reply>();
    const afterSwitch = deferred<Reply>();
    let views = 0;
    const harness = await runLive({
      reply: (url) => {
        if (url === "/bootstrap") {
          return { status: 200, body: { token: SESSION } };
        }
        if (url === "/switch") {
          return {
            status: 200,
            body: { outcome: "activated", recovery: "none" },
          };
        }
        views += 1;
        if (views === 1) return { status: 200, body: POPULATED_VIEW };
        return views === 2 ? poll.promise : afterSwitch.promise;
      },
    });
    assert.equal(
      harness.text("stat-profiles"),
      "2",
      "the first view reports its two profiles",
    );

    await harness.clock.advance(POLL_MS);
    assert.equal(harness.viewCalls(), 2, "the poll is in flight");

    assert.equal(harness.clickFirstAction(), true, "a switch button is rendered");
    await harness.settle();
    assert.equal(
      harness.viewCalls(),
      3,
      "the accepted switch asks for a fresh view",
    );

    poll.resolve({ status: 200, body: OLDER_VIEW });
    await harness.settle();
    assert.equal(
      harness.text("stat-profiles"),
      "2",
      "a poll superseded by the switch must not publish its older state",
    );

    afterSwitch.resolve({ status: 200, body: NEWER_VIEW });
    await harness.settle();
    assert.equal(
      harness.text("stat-profiles"),
      "3",
      "the post-switch view is still applied",
    );
  });

  test("a failed switch does not extend the idle deadline", async () => {
    const switchReply = deferred<Reply>();
    let bootstraps = 0;
    const harness = await runLive({
      reply: (url, call) => {
        if (url === "/bootstrap") {
          bootstraps += 1;
          return {
            status: 200,
            body: { token: bootstraps === 1 ? SESSION : SESSION2 },
          };
        }
        if (url === "/switch") return switchReply.promise;
        return call === 2
          ? { status: 200, body: POPULATED_VIEW }
          : { status: 503, body: {} };
      },
    });
    assert.equal(
      harness.text("stat-profiles"),
      "2",
      "the accepted view starts the idle window",
    );

    await harness.clock.advance(10 * 60_000);
    assert.equal(harness.clickFirstAction(), true, "a switch button is rendered");
    await harness.settle();

    await harness.clock.advance(4 * 60_000);
    switchReply.resolve({ status: 200, body: { outcome: "failed" } });
    await harness.settle();
    assert.equal(bootstraps, 1, "a failed switch is not an accepted write");

    await harness.clock.advance(60_000);
    const bootstrapRequests = harness.requests.filter(
      (request) => request.url === "/bootstrap",
    );
    assert.equal(
      bootstrapRequests.length,
      2,
      "the idle deadline still expires fifteen minutes after the last accepted view",
    );
    assert.equal(
      bootstrapRequests[1].at,
      harness.clock.start + SESSION_IDLE_MS,
      "a failed switch must not renew the idle deadline",
    );
  });

  test("an accepted switch renews the idle deadline", async () => {
    let bootstraps = 0;
    const harness = await runLive({
      reply: (url, call) => {
        if (url === "/bootstrap") {
          bootstraps += 1;
          return {
            status: 200,
            body: { token: bootstraps === 1 ? SESSION : SESSION2 },
          };
        }
        if (url === "/switch") {
          return { status: 200, body: { outcome: "already-active" } };
        }
        return call === 2
          ? { status: 200, body: POPULATED_VIEW }
          : { status: 503, body: {} };
      },
    });
    assert.equal(
      harness.text("stat-profiles"),
      "2",
      "the accepted view starts the idle window",
    );

    await harness.clock.advance(10 * 60_000);
    assert.equal(harness.clickFirstAction(), true, "a switch button is rendered");
    await harness.settle();
    assert.equal(
      harness.requests.filter((request) => request.url === "/switch").length,
      1,
      "the accepted switch is sent once",
    );

    await harness.clock.advance(10 * 60_000);
    assert.equal(
      bootstraps,
      1,
      "an accepted switch re-opens the idle window instead of expiring it",
    );
    const bootstrapRequests = harness.requests.filter(
      (request) => request.url === "/bootstrap",
    );
    assert.equal(bootstrapRequests.length, 1, "no reauthentication is needed");
  });

  test("changing a preference while a switch runs reports the busy notice and saves nothing", async () => {
    const switchReply = deferred<Reply>();
    const harness = await runLive({
      reply: (url) => {
        if (url === "/bootstrap") {
          return { status: 200, body: { token: SESSION } };
        }
        if (url === "/switch") return switchReply.promise;
        if (url === "/preferences") {
          return {
            status: 200,
            body: { language: "en", automaticTraversal: true },
          };
        }
        return { status: 200, body: POPULATED_VIEW };
      },
    });
    assert.equal(harness.clickFirstAction(), true, "a switch button is rendered");
    await harness.settle();
    assert.equal(harness.text("notice"), "Switching…", "the switch owns the controls");

    assert.equal(
      harness.fireChange("prefs-auto"),
      true,
      "the traversal toggle carries a change listener",
    );
    await harness.settle();
    assert.equal(
      harness.text("notice"),
      "Another save or switch is still running. Wait for it to finish, then change the preference again.",
      "a rapid toggle during a switch reports the busy notice",
    );
    assert.equal(
      harness.requests.filter((request) => request.url === "/preferences").length,
      0,
      "no preference write is attempted while a switch is running",
    );
  });
});

describe("live shell transparent reauthentication", () => {
  test("401 and 403 from view re-authenticate once with the retained capability and replace the session", async () => {
    for (const status of [401, 403]) {
      let bootstraps = 0;
      let sessionOneViews = 0;
      const harness = await runLive({
        reply: (url, _call, request) => {
          if (url === "/bootstrap") {
            bootstraps += 1;
            return {
              status: 200,
              body: { token: bootstraps === 1 ? SESSION : SESSION2 },
            };
          }
          if (url === "/view") {
            if (request.headers.Authorization === `Bearer ${SESSION}`) {
              sessionOneViews += 1;
              if (sessionOneViews === 1) {
                return { status: 200, body: POPULATED_VIEW };
              }
              return { status, body: { error: "session-invalid" } };
            }
            if (request.headers.Authorization === `Bearer ${SESSION2}`) {
              return { status: 200, body: POPULATED_VIEW };
            }
            return { status: 500, body: { error: "unexpected-token" } };
          }
          return { status: 500, body: { error: "unexpected-route" } };
        },
      });
      assert.ok(
        harness.text("status-text").startsWith("Connected"),
        `${status}: the first authenticated view connects`,
      );

      await harness.clock.advance(POLL_MS);
      await harness.settle();
      if (
        !liveViews(harness).some(
          (request) => request.headers.Authorization === `Bearer ${SESSION2}`,
        )
      ) {
        await harness.clock.advance(POLL_MS);
        await harness.settle();
      }

      const bootstrapRequests = harness.requests.filter(
        (request) => request.url === "/bootstrap",
      );
      assert.equal(
        bootstrapRequests.length,
        2,
        `${status}: exactly one automatic bootstrap follows the unauthorized view`,
      );
      assert.equal(
        bootstrapRequests[1].headers.Authorization,
        `Bearer ${LAUNCH}`,
        `${status}: reauthentication reuses the capability kept in memory`,
      );
      assert.equal(
        bootstrapRequests[1].body,
        "{}",
        `${status}: reauthentication sends the bootstrap body`,
      );
      assert.equal(
        liveViews(harness).at(-1)?.headers.Authorization,
        `Bearer ${SESSION2}`,
        `${status}: polling resumes with the replacement session token`,
      );
      assert.ok(
        harness.text("status-text").startsWith("Connected"),
        `${status}: the session stays connected`,
      );
      assert.equal(
        harness.text("notice").includes("15 idle minutes"),
        false,
        `${status}: no idle-expiry notice is shown`,
      );
      assert.notEqual(
        harness.text("notice"),
        RECONNECT_NOTICE,
        `${status}: no neutral reconnect notice is shown`,
      );
      assert.equal(
        harness.byId("launcher-section")?.hidden,
        true,
        `${status}: the terminal launcher panel stays hidden`,
      );
      assert.ok(
        harness.childCount("profiles-body") > 0,
        `${status}: profile data stays rendered`,
      );
    }
  });

  test("transparent reauthentication leaves no duplicate timers", async () => {
    let bootstraps = 0;
    let sessionOneViews = 0;
    const harness = await runLive({
      reply: (url, _call, request) => {
        if (url === "/bootstrap") {
          bootstraps += 1;
          return {
            status: 200,
            body: { token: bootstraps === 1 ? SESSION : SESSION2 },
          };
        }
        if (url === "/view") {
          if (request.headers.Authorization === `Bearer ${SESSION}`) {
            sessionOneViews += 1;
            if (sessionOneViews === 1) {
              return { status: 200, body: POPULATED_VIEW };
            }
            return { status: 401, body: { error: "session-invalid" } };
          }
          if (request.headers.Authorization === `Bearer ${SESSION2}`) {
            return { status: 200, body: POPULATED_VIEW };
          }
        }
        return { status: 500, body: { error: "unexpected" } };
      },
    });

    await harness.clock.advance(POLL_MS);
    await harness.settle();
    if (
      !liveViews(harness).some(
        (request) => request.headers.Authorization === `Bearer ${SESSION2}`,
      )
    ) {
      await harness.clock.advance(POLL_MS);
      await harness.settle();
    }
    assert.equal(bootstraps, 2, "one transparent reauthentication occurred");
    assert.ok(
      harness.clock.pending() <= 2,
      "at most one poll timer and one idle deadline remain armed",
    );

    const before = harness.viewCalls();
    await harness.clock.advance(3 * POLL_MS);
    assert.equal(
      harness.viewCalls() - before,
      3,
      "each poll interval yields exactly one view, so no poll timer was duplicated",
    );
    assert.equal(bootstraps, 2, "continued polling does not bootstrap again");
    assert.ok(
      harness.clock.pending() <= 2,
      "no timer accumulates across continued polls",
    );
  });

  test("reauthentication keeps the capability out of URLs and browser storage", async () => {
    let bootstraps = 0;
    let sessionOneViews = 0;
    const harness = await runLive({
      reply: (url, _call, request) => {
        if (url === "/bootstrap") {
          bootstraps += 1;
          return {
            status: 200,
            body: { token: bootstraps === 1 ? SESSION : SESSION2 },
          };
        }
        if (url === "/view") {
          if (request.headers.Authorization === `Bearer ${SESSION}`) {
            sessionOneViews += 1;
            if (sessionOneViews === 1) {
              return { status: 200, body: POPULATED_VIEW };
            }
            return { status: 401, body: { error: "session-invalid" } };
          }
          if (request.headers.Authorization === `Bearer ${SESSION2}`) {
            return { status: 200, body: POPULATED_VIEW };
          }
        }
        return { status: 500, body: { error: "unexpected" } };
      },
    });

    await harness.clock.advance(POLL_MS);
    await harness.settle();
    if (
      !liveViews(harness).some(
        (request) => request.headers.Authorization === `Bearer ${SESSION2}`,
      )
    ) {
      await harness.clock.advance(POLL_MS);
      await harness.settle();
    }
    assert.equal(
      harness.requests.filter((request) => request.url === "/bootstrap").length,
      2,
      "the capability was reused for reauthentication",
    );
    for (const request of harness.requests) {
      assert.equal(
        request.url.includes(LAUNCH),
        false,
        "the capability never appears in a request URL",
      );
      assert.equal(
        request.body.includes(LAUNCH),
        false,
        "the capability never appears in a request body",
      );
    }
    assert.equal(
      harness.location.hash.includes(LAUNCH),
      false,
      "the capability is not left in the address bar",
    );
    assert.equal(
      harness.location.search.includes(LAUNCH),
      false,
      "the capability is not left in the query string",
    );
    for (const url of harness.urlHistory) {
      assert.equal(
        url.includes(LAUNCH),
        false,
        "history never receives a URL carrying the capability",
      );
    }
    assert.equal(
      harness.storageWrites.some(
        (write) => `${write.key}:${write.value}`.includes(LAUNCH),
      ),
      false,
      "the capability is never written to web storage",
    );
    assert.equal(
      harness.storageWrites.length,
      0,
      "reauthentication persists nothing to web storage",
    );
    assert.equal(
      harness.cookieWrites.some((cookie) => cookie.includes(LAUNCH)),
      false,
      "the capability is never written to a cookie",
    );
    assert.equal(
      harness.cookieWrites.length,
      0,
      "reauthentication writes no cookie",
    );
  });

  test("401 or 403 from reauthentication shows the neutral reconnect notice and halts", async () => {
    for (const status of [401, 403]) {
      let bootstraps = 0;
      let sessionOneViews = 0;
      const harness = await runLive({
        reply: (url, _call, request) => {
          if (url === "/bootstrap") {
            bootstraps += 1;
            return bootstraps === 1
              ? { status: 200, body: { token: SESSION } }
              : { status, body: { error: "server-restarted" } };
          }
          if (url === "/view") {
            if (request.headers.Authorization === `Bearer ${SESSION}`) {
              sessionOneViews += 1;
              if (sessionOneViews === 1) {
                return { status: 200, body: POPULATED_VIEW };
              }
              return { status: 401, body: { error: "session-invalid" } };
            }
          }
          return { status: 500, body: { error: "unexpected" } };
        },
      });

      await harness.clock.advance(POLL_MS);
      await harness.settle();

      const bootstrapRequests = harness.requests.filter(
        (request) => request.url === "/bootstrap",
      );
      assert.equal(
        bootstrapRequests.length,
        2,
        `${status}: the unauthorized view triggers one automatic bootstrap`,
      );
      assert.equal(
        bootstrapRequests[1].headers.Authorization,
        `Bearer ${LAUNCH}`,
        `${status}: reauthentication uses the retained capability`,
      );
      assert.equal(
        harness.text("notice"),
        RECONNECT_NOTICE,
        `${status}: a rejected capability after a server restart shows the neutral reconnect notice`,
      );
      assert.notEqual(
        harness.text("status-text"),
        "Session closed",
        `${status}: a rejected reauthentication is not shown as a closed session`,
      );
      assert.equal(
        harness.clock.pending(),
        0,
        `${status}: a rejected reauthentication leaves no timer armed`,
      );
      const after = harness.requests.length;
      await harness.clock.advance(5 * POLL_MS);
      assert.equal(
        harness.requests.length,
        after,
        `${status}: a rejected reauthentication does not loop`,
      );
    }
  });

  test("a failed reauthentication does not loop", async () => {
    let bootstraps = 0;
    let sessionOneViews = 0;
    const harness = await runLive({
      reply: (url, _call, request) => {
        if (url === "/bootstrap") {
          bootstraps += 1;
          return bootstraps === 1
            ? { status: 200, body: { token: SESSION } }
            : { status: 503, body: { error: "unavailable" } };
        }
        if (url === "/view") {
          if (request.headers.Authorization === `Bearer ${SESSION}`) {
            sessionOneViews += 1;
            if (sessionOneViews === 1) {
              return { status: 200, body: POPULATED_VIEW };
            }
            return { status: 401, body: { error: "session-invalid" } };
          }
        }
        return { status: 500, body: { error: "unexpected" } };
      },
    });

    await harness.clock.advance(POLL_MS);
    await harness.settle();
    assert.equal(
      bootstraps,
      2,
      "the unauthorized view triggers exactly one reauthentication attempt",
    );
    const after = harness.requests.length;
    await harness.clock.advance(10 * POLL_MS);
    assert.equal(
      harness.requests.length,
      after,
      "a failed reauthentication sends no further request",
    );
    assert.equal(
      harness.clock.pending(),
      0,
      "a failed reauthentication leaves nothing armed",
    );
  });

  test("more than fifteen hidden minutes trigger one reauthentication and one view on return", async () => {
    let bootstraps = 0;
    let sessionOneViews = 0;
    const harness = await runLive({
      reply: (url, _call, request) => {
        if (url === "/bootstrap") {
          bootstraps += 1;
          return {
            status: 200,
            body: { token: bootstraps === 1 ? SESSION : SESSION2 },
          };
        }
        if (url === "/view") {
          if (request.headers.Authorization === `Bearer ${SESSION}`) {
            sessionOneViews += 1;
            if (sessionOneViews === 1) {
              return { status: 200, body: POPULATED_VIEW };
            }
            return { status: 401, body: { error: "session-expired" } };
          }
          if (request.headers.Authorization === `Bearer ${SESSION2}`) {
            return { status: 200, body: POPULATED_VIEW };
          }
        }
        return { status: 500, body: { error: "unexpected" } };
      },
    });
    assert.equal(sessionOneViews, 1, "the initial view succeeds before hiding");
    const before = harness.requests.length;

    harness.setHidden(true);
    await harness.clock.advance(SESSION_IDLE_MS + 60_000);
    assert.equal(
      harness.requests.length,
      before,
      "a hidden tab sends no requests past the idle window",
    );
    assert.equal(
      harness.clock.pending(),
      0,
      "a hidden tab has no poll or idle timer armed",
    );

    harness.setHidden(false);
    await harness.settle();

    const returned = harness.requests.slice(before);
    assert.deepEqual(
      returned.map((request) => request.url),
      ["/bootstrap", "/view"],
      "returning after hidden expiry performs exactly one reauthentication and one view",
    );
    assert.equal(
      returned[0].headers.Authorization,
      `Bearer ${LAUNCH}`,
      "the hidden-expiry reauthentication reuses the retained capability",
    );
    assert.equal(
      returned[0].body,
      "{}",
      "the hidden-expiry reauthentication sends the bootstrap body",
    );
    assert.equal(
      returned[0].credentials,
      "omit",
      "the hidden-expiry reauthentication sends no cookie or stored credential",
    );
    assert.equal(
      returned[1].headers.Authorization,
      `Bearer ${SESSION2}`,
      "the view after hidden-expiry reauthentication uses the replacement session",
    );
    assert.equal(
      bootstraps,
      2,
      "hidden expiry triggers only one reauthentication",
    );
    assert.ok(
      harness.text("status-text").startsWith("Connected"),
      "the dashboard reconnects after hidden expiry",
    );
    assert.ok(
      harness.clock.pending() <= 2,
      "at most one poll timer and one idle deadline remain armed",
    );
    const viewsBefore = harness.viewCalls();
    await harness.clock.advance(POLL_MS);
    assert.equal(
      harness.viewCalls() - viewsBefore,
      1,
      "polling resumes with one view per interval",
    );
  });

  test("transient reauthentication failures pause without looping and retry only on visibility, online or an action", async () => {
    for (const mode of ["503", "network"] as const) {
      for (const trigger of ["visibility", "online", "action"] as const) {
        let bootstraps = 0;
        let sessionOneViews = 0;
        const harness = await runLive({
          reply: (url, _call, request) => {
            if (url === "/bootstrap") {
              bootstraps += 1;
              if (bootstraps === 1) {
                return { status: 200, body: { token: SESSION } };
              }
              if (bootstraps === 2) {
                if (mode === "network") {
                  throw new Error("offline");
                }
                return { status: 503, body: { error: "unavailable" } };
              }
              return { status: 200, body: { token: SESSION2 } };
            }
            if (url === "/view") {
              if (request.headers.Authorization === `Bearer ${SESSION}`) {
                sessionOneViews += 1;
                if (sessionOneViews === 1) {
                  return { status: 200, body: POPULATED_VIEW };
                }
                return { status: 401, body: { error: "session-invalid" } };
              }
              if (request.headers.Authorization === `Bearer ${SESSION2}`) {
                return { status: 200, body: POPULATED_VIEW };
              }
            }
            return { status: 500, body: { error: "unexpected" } };
          },
        });

        await harness.clock.advance(POLL_MS);
        await harness.settle();
        assert.equal(
          bootstraps,
          2,
          `${mode}/${trigger}: the unauthorized view triggers one reauthentication`,
        );
        assert.equal(
          harness.text("status-text"),
          mode === "network" ? "No connection" : SERVER_UNAVAILABLE,
          `${mode}/${trigger}: a transient reauthentication failure is reported`,
        );
        assert.equal(
          harness.text("notice"),
          mode === "network" ? NO_PRELAUNCH_NOTICE : NO_SESSION_NOTICE,
          `${mode}/${trigger}: the retryable notice keeps the capability in memory`,
        );
        assert.equal(
          harness.clock.pending(),
          0,
          `${mode}/${trigger}: a transient reauthentication failure arms no timer`,
        );
        const afterFailure = harness.requests.length;
        await harness.clock.advance(10 * POLL_MS);
        assert.equal(
          harness.requests.length,
          afterFailure,
          `${mode}/${trigger}: no tight retry loop runs while pending`,
        );
        assert.equal(
          bootstraps,
          2,
          `${mode}/${trigger}: no automatic reauthentication retry is sent`,
        );
        assert.equal(
          harness.clock.pending(),
          0,
          `${mode}/${trigger}: pending state still leaves no timer armed`,
        );

        if (trigger === "visibility") {
          harness.setHidden(true);
          await harness.settle();
          assert.equal(
            harness.requests.length,
            afterFailure,
            `${mode}/${trigger}: hiding a pending tab sends nothing`,
          );
          harness.setHidden(false);
        } else if (trigger === "online") {
          harness.fireOnline();
        } else {
          assert.equal(
            harness.clickFirstAction(),
            true,
            `${mode}/${trigger}: an action is available to retry`,
          );
        }
        await harness.settle();

        const bootstrapRequests = harness.requests.filter(
          (request) => request.url === "/bootstrap",
        );
        assert.equal(
          bootstraps,
          3,
          `${mode}/${trigger}: the trigger retries reauthentication once`,
        );
        assert.equal(
          bootstrapRequests.length,
          3,
          `${mode}/${trigger}: exactly one additional bootstrap is sent`,
        );
        assert.equal(
          bootstrapRequests[1].headers.Authorization,
          `Bearer ${LAUNCH}`,
          `${mode}/${trigger}: the failed attempt used the retained capability`,
        );
        assert.equal(
          bootstrapRequests[2].headers.Authorization,
          `Bearer ${LAUNCH}`,
          `${mode}/${trigger}: the retry reuses the same retained capability`,
        );
        assert.equal(
          bootstrapRequests[2].body,
          "{}",
          `${mode}/${trigger}: the retry sends the bootstrap body`,
        );
        assert.equal(
          bootstrapRequests[2].credentials,
          "omit",
          `${mode}/${trigger}: the retry sends no cookie or stored credential`,
        );
        assert.equal(
          liveViews(harness).at(-1)?.headers.Authorization,
          `Bearer ${SESSION2}`,
          `${mode}/${trigger}: the retry succeeds with the replacement session`,
        );
        assert.ok(
          harness.text("status-text").startsWith("Connected"),
          `${mode}/${trigger}: the dashboard reconnects after the trigger`,
        );
        assert.notEqual(
          harness.text("notice"),
          RECONNECT_NOTICE,
          `${mode}/${trigger}: the neutral reconnect notice is not shown after retry`,
        );
        assert.ok(
          harness.clock.pending() <= 2,
          `${mode}/${trigger}: no duplicate timers remain after the retry`,
        );
      }
    }
  });

  test("repeated transparent reauthentication cycles leave no duplicate timers", async () => {
    const tokens = [SESSION, SESSION2, SESSION3, SESSION4];
    const finalToken = tokens[tokens.length - 1];
    const viewsByToken: Record<string, number> = {};
    let bootstraps = 0;
    const harness = await runLive({
      reply: (url, _call, request) => {
        if (url === "/bootstrap") {
          bootstraps += 1;
          return {
            status: 200,
            body: { token: tokens[bootstraps - 1] ?? finalToken },
          };
        }
        if (url === "/view") {
          const authorization = request.headers.Authorization ?? "";
          const token = authorization.startsWith("Bearer ")
            ? authorization.slice("Bearer ".length)
            : "";
          const count = (viewsByToken[token] ?? 0) + 1;
          viewsByToken[token] = count;
          if (token === finalToken || count === 1) {
            return { status: 200, body: POPULATED_VIEW };
          }
          return { status: 401, body: { error: "session-invalid" } };
        }
        return { status: 500, body: { error: "unexpected" } };
      },
    });

    for (let cycle = 1; cycle <= 3; cycle += 1) {
      await harness.clock.advance(POLL_MS);
      await harness.settle();
      assert.equal(
        bootstraps,
        1 + cycle,
        `cycle ${cycle}: one reauthentication occurs`,
      );
      assert.equal(
        liveViews(harness).at(-1)?.headers.Authorization,
        `Bearer ${tokens[cycle]}`,
        `cycle ${cycle}: the replacement token is used for the next view`,
      );
      assert.ok(
        harness.text("status-text").startsWith("Connected"),
        `cycle ${cycle}: the session stays connected`,
      );
      assert.ok(
        harness.clock.pending() <= 2,
        `cycle ${cycle}: no duplicate timers remain after reauthentication`,
      );
    }

    for (const request of harness.requests.filter(
      (entry) => entry.url === "/bootstrap",
    )) {
      assert.equal(
        request.headers.Authorization,
        `Bearer ${LAUNCH}`,
        "every repeated reauthentication reuses the retained capability",
      );
      assert.equal(request.body, "{}", "every reauthentication sends the bootstrap body");
      assert.equal(
        request.credentials,
        "omit",
        "every reauthentication sends no cookie or stored credential",
      );
    }
    const viewsBefore = harness.viewCalls();
    const bootstrapsBefore = bootstraps;
    await harness.clock.advance(3 * POLL_MS);
    assert.equal(
      harness.viewCalls() - viewsBefore,
      3,
      "each poll interval yields exactly one view after repeated reauthentication",
    );
    assert.equal(
      bootstraps,
      bootstrapsBefore,
      "continued polling does not reauthenticate again",
    );
    assert.ok(
      harness.clock.pending() <= 2,
      "no timer accumulates across repeated reauthentication cycles",
    );
  });

  test("terminal 401 and 403 from reauthentication clear the capability and stop all retries", async () => {
    for (const status of [401, 403]) {
      let bootstraps = 0;
      let sessionOneViews = 0;
      const harness = await runLive({
        reply: (url, _call, request) => {
          if (url === "/bootstrap") {
            bootstraps += 1;
            return bootstraps === 1
              ? { status: 200, body: { token: SESSION } }
              : { status, body: { error: "server-restarted" } };
          }
          if (url === "/view") {
            if (request.headers.Authorization === `Bearer ${SESSION}`) {
              sessionOneViews += 1;
              if (sessionOneViews === 1) {
                return { status: 200, body: POPULATED_VIEW };
              }
              return { status: 401, body: { error: "session-invalid" } };
            }
          }
          return { status: 500, body: { error: "unexpected" } };
        },
      });

      await harness.clock.advance(POLL_MS);
      await harness.settle();
      assert.equal(
        bootstraps,
        2,
        `${status}: the unauthorized view triggers one reauthentication`,
      );
      assert.equal(
        harness.text("status-text"),
        "Session ended",
        `${status}: a terminal rejection shows the neutral ended status`,
      );
      assert.equal(
        harness.text("notice"),
        RECONNECT_NOTICE,
        `${status}: a terminal rejection shows the neutral reconnect notice`,
      );
      assert.equal(
        harness.clock.pending(),
        0,
        `${status}: a terminal rejection leaves no timer armed`,
      );
      assert.equal(
        harness.childCount("profiles-body"),
        0,
        `${status}: a terminal rejection removes profile data`,
      );
      assert.equal(
        harness.byId("launcher-section")?.hidden,
        false,
        `${status}: launcher instructions replace the data`,
      );
      const afterHalt = harness.requests.length;

      harness.setHidden(true);
      harness.setHidden(false);
      harness.fireOnline();
      assert.equal(
        harness.clickFirstAction(),
        false,
        `${status}: a halted shell offers no action to retry`,
      );
      await harness.clock.advance(10 * POLL_MS);
      assert.equal(
        harness.requests.length,
        afterHalt,
        `${status}: visibility, online and timers cannot retry after a terminal rejection`,
      );
      assert.equal(
        bootstraps,
        2,
        `${status}: the terminal rejection cleared the capability`,
      );
    }
  });
});