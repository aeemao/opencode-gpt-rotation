/**
 * Live shell bootstrap handshake (`dashboard-live.ts`).
 *
 * The user-visible symptom this file pins down is the shell notice
 * `Сервер не выдал сессию`: it must appear only when the server answered the
 * launch exchange without a usable session, and that answer must never be
 * retried and must never be followed by a `POST /view`.
 *
 * Contract under test (inline client inside `renderLiveShell(nonce)`):
 * - the launch capability from `location.hash` is exchanged exactly once by
 *   `POST /bootstrap` with the body `{}` and `Authorization: Bearer <launch>`;
 * - a reply with `{ token }` (non-empty string, different from the launch)
 *   becomes the bearer of the first `POST /view`;
 * - an unparseable body, a missing, empty or non-string `token`, and any
 *   non-2xx status (400/401/403/503) end the attempt without a retry, without
 *   arming the 2 second poll timer and without requesting `/view`;
 * - an absent capability sends nothing at all.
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

/** Notice the user reported, quoted from the shell. */
const NO_SESSION_NOTICE = "Сервер не выдал сессию";
/** Notice for a rejected/reused capability, which is a different branch. */
const REJECTED_NOTICE = "Ключ запуска отклонён";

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
      "the one-use launch capability is not reused as a session",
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
    assert.ok(
      harness.text("notice").includes(NO_SESSION_NOTICE),
      "the user is told the server issued no session",
    );
  });

  test("a reply without a token is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 200, body: {} }),
    });
    assertNoSession(harness);
    assert.ok(
      harness.text("notice").includes(NO_SESSION_NOTICE),
      "a missing token is reported as no session",
    );
  });

  test("an empty token is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 200, body: { token: "" } }),
    });
    assertNoSession(harness);
    assert.ok(
      harness.text("notice").includes(NO_SESSION_NOTICE),
      "an empty token is reported as no session",
    );
  });

  test("a non-string token is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 200, body: { token: 42 } }),
    });
    assertNoSession(harness);
    assert.ok(
      harness.text("notice").includes(NO_SESSION_NOTICE),
      "a non-string token is reported as no session",
    );
  });

  test("400 from bootstrap is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 400, body: { error: "bad-request" } }),
    });
    assertNoSession(harness);
    assert.ok(
      harness.text("notice").includes(NO_SESSION_NOTICE),
      "a rejected body is reported as no session",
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
        "Ключ отклонён",
        `${status} is reported as a rejected launch key`,
      );
      assert.ok(
        harness.text("notice").includes(REJECTED_NOTICE),
        `${status} tells the user to open a fresh launcher file`,
      );
    }
  });

  test("503 from bootstrap is not retried and does not request view", async () => {
    const harness = await runShell({
      hash: `#${LAUNCH}`,
      reply: () => ({ status: 503, body: { error: "unavailable" } }),
    });
    assertNoSession(harness);
    assert.ok(
      harness.text("notice").includes(NO_SESSION_NOTICE),
      "a busy server is reported as no session",
    );
  });

  test("sends nothing at all when the launcher fragment carries no capability", async () => {
    const harness = await runShell({
      hash: "",
      reply: () => ({ status: 200, body: { token: SESSION } }),
    });
    assert.deepEqual(harness.requests, [], "no request without a launch key");
    assert.deepEqual(harness.timers, [], "no timer without a launch key");
    assert.equal(
      harness.text("status-text"),
      "Нет ключа запуска",
      "the shell says the key is missing",
    );
  });
});