/**
 * Pagination and live-shell tests for the opencode-gpt-rotation dashboard.
 *
 * Contract under test, from `plugins/opencode-gpt-rotation/AGENTS.md` and the
 * task acceptance criteria:
 *
 * - `renderDashboard(data, { history, liveAvailable })` keeps the existing
 *   `DashboardData` argument and adds an optional view of the bounded,
 *   sanitized `HistoryEntry[]` plus a flag for the opt-in live view.
 * - Offline pagination is CSS fragment navigation: every page is present in
 *   the HTML, page one is the default, and each later page is reachable by a
 *   `#<prefix>-page-N` link. No script is involved.
 * - Profiles paginate eight per page and the event log paginates ten rows per
 *   page. Both pages of a two-page view are present, ordered and reachable.
 * - Rows are ordered newest first; equal timestamps keep their input order, so
 *   ties are stable across renders.
 * - Paging controls are omitted when a view fits a single page.
 * - The static dashboard stays offline, scriptless and private: no `<script>`,
 *   no remote or absolute resources, CSP `default-src 'none'`, no filesystem
 *   path, no bearer token.
 * - `dashboard-launch.html` is a safe relative link and appears only when the
 *   live view is available; it never carries a query, fragment or token.
 * - The newest exhaustion event raises the exhaustion alert; error rows are
 *   not required to name themselves in an alert.
 * - `renderLiveShell(nonce)` in `dashboard-live.ts` returns a shell that
 *   contains no server data, pins its inline script to the supplied nonce,
 *   uses `textContent` for runtime labels and never `innerHTML`, and ships
 *   paging controls.
 *
 * The tests are pure: no clock beyond the renderer, no file system, no
 * network, no live control. The live shell is imported dynamically because
 * `dashboard-live.ts` is not in this directory yet; a missing module must fail
 * only the live-shell cases, not the pagination cases.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";

import { renderDashboard } from "../plugins/opencode-gpt-rotation/dashboard.ts";
import type {
  DashboardData,
  ProfileUsage,
} from "../plugins/opencode-gpt-rotation/usage.ts";
import type {
  ErrorEntry,
  ExhaustionEntry,
  HistoryEntry,
} from "../plugins/opencode-gpt-rotation/dashboard-history.ts";

const PROFILE_PAGE_SIZE = 8;
const LOG_PAGE_SIZE = 10;
const BASE_AT = Date.UTC(2026, 0, 15, 12, 0, 0);
const HOUR = 3_600_000;

const PROFILE_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8] as const;

function profile(number: number): ProfileUsage {
  return {
    number,
    requests: 10 + number,
    errors: number === 2 ? 3 : 0,
    withTokens: 10 + number,
    tokens: {
      input: 100 * number,
      output: 50 * number,
      reasoning: 10 * number,
      cacheRead: 5 * number,
      cacheWrite: 2 * number,
    },
    lastUsedAt: BASE_AT - number * HOUR,
  };
}

function dashboardData(
  profiles: readonly ProfileUsage[] = PROFILE_NUMBERS.map(profile),
): DashboardData {
  return {
    startedAt: BASE_AT - 30 * 24 * HOUR,
    updatedAt: BASE_AT + 60_000,
    active: 1,
    profiles: [...profiles],
    switches: [],
    unattributed: 4,
  };
}

/** Entry index 0 is the newest; each step is one hour into the past. */
function entryAt(index: number): number {
  return BASE_AT - (index + 1) * HOUR;
}

function errorEntry(
  index: number,
  overrides: Partial<ErrorEntry> = {},
): ErrorEntry {
  return {
    kind: "error",
    at: entryAt(index),
    profile: (index % PROFILE_NUMBERS.length) + 1,
    cause: "transport",
    sources: ["step"],
    disposition: "stopped",
    ...overrides,
  };
}

function exhaustionEntry(
  index: number,
  overrides: Partial<ExhaustionEntry> = {},
): ExhaustionEntry {
  return {
    kind: "exhausted",
    at: entryAt(index),
    profiles: 12,
    reason: "mixed",
    ...overrides,
  };
}

function history(count: number): HistoryEntry[] {
  return Array.from({ length: count }, (_, index) =>
    index % 2 === 0 ? errorEntry(index) : exhaustionEntry(index),
  );
}

const EMPTY_OPTIONS = {
  history: [] as readonly HistoryEntry[],
  liveAvailable: false,
};

function iso(entry: HistoryEntry): string {
  return new Date(entry.at).toISOString();
}

/**
 * Each fragment starts with `<div class="frag" id="prefix-page-N">`; CSS shows
 * the targeted one. Slicing on the fragment opener keeps the last page's tail
 * (pager, footer) out of any earlier page count only when it is last, so row
 * counts are taken per fragment and never from the whole document.
 */
function fragmentById(html: string, id: string): string {
  const parts = html.split(/<div class="frag\b/);
  const part = parts.find((candidate) => candidate.includes(`id="${id}"`));
  return part ?? "";
}

function rowCount(html: string): number {
  return (html.match(/<li class="switch switch--log\b/g) ?? []).length;
}

function cardCount(html: string): number {
  return (html.match(/<article class="profile\b/g) ?? []).length;
}

function alertBlock(html: string): string {
  return /<div class="alert" role="note">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
}

describe("renderDashboard profile summary", () => {
  test("renders all eight profiles on one page", () => {
    const html = renderDashboard(dashboardData(), EMPTY_OPTIONS);
    const headings = html.match(/Профиль #(\d+)/g) ?? [];
    assert.deepEqual(
      headings,
      PROFILE_NUMBERS.map((number) => `Профиль #${number}`),
      "one profile card and heading per numbered profile",
    );
    assert.equal(cardCount(fragmentById(html, "profiles-page-1")), PROFILE_PAGE_SIZE);
    assert.equal(
      fragmentById(html, "profiles-page-2"),
      "",
      "eight profiles fit exactly one page",
    );
    assert.ok(!/<nav\b/.test(html), "a single profile page has no pager");
  });

  test("paginates profiles eight per page", () => {
    const nine = [...PROFILE_NUMBERS, 9].map(profile);
    const html = renderDashboard(dashboardData(nine), EMPTY_OPTIONS);
    assert.equal(
      cardCount(fragmentById(html, "profiles-page-1")),
      PROFILE_PAGE_SIZE,
      "the first profile page is full",
    );
    assert.equal(
      cardCount(fragmentById(html, "profiles-page-2")),
      1,
      "the ninth profile moves to the second page",
    );
    assert.match(
      html,
      /<a\b[^>]*\bhref="#profiles-page-2"/,
      "the second profile page is reachable by fragment",
    );
  });
});

describe("renderDashboard timeline pagination", () => {
  test("keeps all pages in the HTML, ten rows then two", () => {
    const entries = history(12);
    const html = renderDashboard(dashboardData(), {
      history: entries,
      liveAvailable: false,
    });
    const first = fragmentById(html, "log-page-1");
    const second = fragmentById(html, "log-page-2");
    assert.equal(rowCount(first), LOG_PAGE_SIZE, "page one holds ten rows");
    assert.equal(rowCount(second), 2, "page two holds the remaining two rows");
    assert.equal(
      rowCount(html),
      entries.length,
      "no row is dropped from the offline document",
    );

    const oldestTwo = entries.slice(LOG_PAGE_SIZE);
    for (const entry of oldestTwo) {
      assert.ok(second.includes(iso(entry)), `${iso(entry)} belongs on page two`);
      assert.ok(!first.includes(iso(entry)), `${iso(entry)} must not repeat on page one`);
    }
    for (const entry of entries.slice(0, LOG_PAGE_SIZE)) {
      assert.ok(first.includes(iso(entry)), `${iso(entry)} belongs on page one`);
    }
  });

  test("reaches the second page through a fragment, not a script", () => {
    const html = renderDashboard(dashboardData(), {
      history: history(12),
      liveAvailable: false,
    });
    assert.match(html, /id="log-page-2"/, "the fragment target exists");
    assert.match(
      html,
      /<a\b[^>]*\bhref="#log-page-2"/,
      "the pager link targets the fragment id",
    );
    assert.match(
      html,
      /aria-label="Страница 2 из 2"/,
      "the link states its page semantically",
    );
    assert.match(html, /Страница 1 из 2/, "page one is captioned");
    assert.match(html, /Страница 2 из 2/, "page two is captioned");
    assert.ok(
      /<div class="frag frag--default" id="log-page-1">/.test(html),
      "page one is the default without a fragment",
    );
    assert.ok(
      !/<div class="frag frag--default" id="log-page-2">/.test(html),
      "only page one is the default",
    );
  });

  test("orders every page newest first", () => {
    const entries = history(12);
    const html = renderDashboard(dashboardData(), {
      history: entries,
      liveAvailable: false,
    });
    const expected = [...entries].sort((a, b) => b.at - a.at);
    const positions = expected.map((entry) => html.indexOf(iso(entry)));
    assert.ok(
      positions.every((position) => position !== -1),
      "all rendered rows are present for the order check",
    );
    assert.deepEqual(
      positions,
      [...positions].sort((a, b) => a - b),
      "document order is newest first across the page boundary",
    );
    assert.equal(
      renderDashboard(dashboardData(), { history: entries, liveAvailable: false }),
      html,
      "the same history renders deterministically",
    );
  });

  test("keeps ties in input order", () => {
    // The newest row is an error, so the exhaustion alert cannot shadow the
    // tie markers; the two tied exhaustion rows stay in the log.
    const newer = errorEntry(0);
    const at = entryAt(5);
    const tiedA = exhaustionEntry(5, { at, profiles: 21 });
    const tiedB = exhaustionEntry(5, { at, profiles: 22 });

    const forward = renderDashboard(dashboardData(), {
      history: [newer, tiedA, tiedB],
      liveAvailable: false,
    });
    const firstA = forward.indexOf("Затронуто профилей: 21");
    const firstB = forward.indexOf("Затронуто профилей: 22");
    assert.ok(firstA !== -1 && firstB !== -1, "both tied rows render");
    assert.ok(firstA < firstB, "equal timestamps keep input order");

    const reversed = renderDashboard(dashboardData(), {
      history: [newer, tiedB, tiedA],
      liveAvailable: false,
    });
    const secondB = reversed.indexOf("Затронуто профилей: 22");
    const secondA = reversed.indexOf("Затронуто профилей: 21");
    assert.ok(secondB !== -1 && secondA !== -1, "both tied rows still render");
    assert.ok(secondB < secondA, "reversing the input reverses the tie order");
  });

  test("omits paging controls when the log fits one page", () => {
    for (const entries of [history(0), history(LOG_PAGE_SIZE)]) {
      const html = renderDashboard(dashboardData(), {
        history: entries,
        liveAvailable: false,
      });
      assert.equal(
        fragmentById(html, "log-page-2"),
        "",
        `no second log page for ${entries.length} rows`,
      );
      assert.ok(!/<nav\b/.test(html), `no pager for ${entries.length} rows`);
    }
  });
});

describe("renderDashboard exhaustion alert", () => {
  test("surfaces the newest exhaustion as an alert", () => {
    const html = renderDashboard(dashboardData(), {
      history: [
        exhaustionEntry(0, { profiles: 12, reason: "mixed" }),
        errorEntry(1),
      ],
      liveAvailable: false,
    });
    const alert = alertBlock(html);
    assert.notEqual(alert, "", "an exhaustion event raises the alert");
    assert.match(alert, /Все профили исчерпаны/, "the alert is about exhaustion");
    assert.match(alert, /Затронуто профилей: 12/, "the alert counts the profiles");
    assert.match(alert, /лимиты и аккаунты/i, "the alert names the mixed reason");
  });

  test("distinguishes exhaustion reasons", () => {
    const mixed = renderDashboard(dashboardData(), {
      history: [exhaustionEntry(0, { reason: "mixed" })],
      liveAvailable: false,
    });
    const quota = renderDashboard(dashboardData(), {
      history: [exhaustionEntry(0, { reason: "quota" })],
      liveAvailable: false,
    });
    assert.match(alertBlock(mixed), /лимиты и аккаунты/i);
    assert.match(alertBlock(quota), /лимиты профилей/i);
    assert.notEqual(mixed, quota, "different reasons render differently");
    for (const html of [mixed, quota]) {
      assert.ok(!/undefined|\[object Object\]/.test(html), "no placeholder text");
    }
  });

  test("renders no alert without history", () => {
    const html = renderDashboard(dashboardData(), EMPTY_OPTIONS);
    assert.equal(alertBlock(html), "", "a clean history has no alert");
  });
});

describe("renderDashboard offline and private output", () => {
  test("keeps the static page scriptless and self-contained", () => {
    const html = renderDashboard(dashboardData(), {
      history: history(2),
      liveAvailable: true,
    });
    assert.ok(!/<script\b/i.test(html), "no inline script on the static page");
    assert.ok(!/<link\b/i.test(html), "no external stylesheet");
    assert.ok(!/<img\b/i.test(html), "no images");
    assert.ok(!/https?:\/\//i.test(html), "no remote URL");
    assert.ok(!/srcset=|\b@import\b|\bfetch\s*\(/i.test(html), "no fetch path");
    assert.match(
      html,
      /Content-Security-Policy[^>]*default-src 'none'/,
      "CSP denies every source",
    );
  });

  test("leaks no filesystem path, bearer or credential material", () => {
    const html = renderDashboard(dashboardData(), {
      history: history(2),
      liveAvailable: true,
    });
    assert.ok(!/bearer/i.test(html), "no bearer token");
    assert.ok(!/\btoken=/i.test(html), "no token in a query string");
    assert.ok(!/authorization\s*:/i.test(html), "no authorization header");
    assert.ok(!/\/Users\/|file:\/\//i.test(html), "no absolute filesystem path");
    assert.ok(
      !/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(html),
      "no email",
    );
  });

  test("links to dashboard-launch.html only when the live view is available", () => {
    const live = renderDashboard(dashboardData(), {
      history: [],
      liveAvailable: true,
    });
    assert.match(
      live,
      /<a\b[^>]*\bhref="dashboard-launch\.html"/,
      "the live link is relative and safe",
    );
    assert.ok(
      !/href="dashboard-launch\.html[?#]/.test(live),
      "the link carries no query, fragment or token",
    );

    const offline = renderDashboard(dashboardData(), EMPTY_OPTIONS);
    assert.ok(
      !offline.includes("dashboard-launch.html"),
      "no live link without the live view",
    );
  });
});

type LiveModule = {
  renderLiveShell: (nonce: string) => string;
};

async function liveModule(): Promise<LiveModule> {
  return (await import(
    "../plugins/opencode-gpt-rotation/dashboard-live.ts"
  )) as LiveModule;
}

describe("renderLiveShell", () => {
  test("pins its inline script to the supplied nonce", async () => {
    const { renderLiveShell } = await liveModule();
    const html = renderLiveShell("n0nce-abc123");
    const scripts = html.match(/<script\b[^>]*>/gi) ?? [];
    assert.equal(scripts.length, 1, "the shell has exactly one inline script");
    assert.match(
      scripts[0],
      /\bnonce="n0nce-abc123"/,
      "the inline script carries the caller nonce so the CSP header admits it",
    );
  });

  test("renders no data beyond the nonce", async () => {
    const { renderLiveShell } = await liveModule();
    const first = renderLiveShell("aaaa1111");
    const again = renderLiveShell("aaaa1111");
    assert.equal(first, again, "the shell must be deterministic");
    assert.equal(
      first.replaceAll("aaaa1111", "bbbb2222"),
      renderLiveShell("bbbb2222"),
      "the nonce must be the only varying input",
    );
    assert.ok(!/token=/.test(first), "no token in any query string");
  });

  test("assigns runtime labels through textContent", async () => {
    const { renderLiveShell } = await liveModule();
    const html = renderLiveShell("n0nce-text");
    assert.match(html, /\.textContent\s*=/, "labels are assigned as text");
    assert.ok(!/\.innerHTML\b/.test(html), "no innerHTML assignment");
    assert.ok(!/document\.write\b/.test(html), "no document.write");
  });

  test("ships paging controls", async () => {
    const { renderLiveShell } = await liveModule();
    const html = renderLiveShell("n0nce-page");
    // The pager is built in the client, so the shell is checked for its
    // user-visible control labels rather than for JS identifier spelling.
    assert.match(html, /Назад/, "a previous-page control exists");
    assert.match(html, /Вперёд/, "a next-page control exists");
    assert.match(html, /Страница /, "the pager states its position");
  });

  test("escaping or rejecting a hostile nonce", async () => {
    const { renderLiveShell } = await liveModule();
    let html: string | undefined;
    try {
      html = renderLiveShell('abc" data-injected="1');
    } catch {
      html = undefined;
    }
    assert.ok(
      html === undefined || !html.includes('data-injected="1'),
      "a quote in the nonce must not break out of the attribute",
    );
  });
});