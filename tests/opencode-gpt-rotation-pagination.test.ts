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
 * - Profiles render as one unpaginated grid: every profile is present whatever
 *   the count. The event log paginates ten rows per page, and only the log
 *   ships paging controls; every log page is present, ordered and reachable.
 * - Rows are ordered newest first; equal timestamps keep their input order, so
 *   ties are stable across renders.
 * - Journal paging controls are omitted when the log fits a single page.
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
  test("renders all eight profiles without pagination", () => {
    const html = renderDashboard(dashboardData(), {
      ...EMPTY_OPTIONS,
      language: "ru",
    });
    const headings = html.match(/Профиль #(\d+)/g) ?? [];
    assert.deepEqual(
      headings,
      PROFILE_NUMBERS.map((number) => `Профиль #${number}`),
      "one profile card and heading per numbered profile",
    );
    assert.equal(cardCount(html), PROFILE_NUMBERS.length, "all eight cards render");
    assert.equal(
      (html.match(/<div class="profiles">/g) ?? []).length,
      1,
      "the eight profiles share one grid",
    );
    assert.ok(
      !/id="profiles-page-|href="#profiles-page-/.test(html),
      "profiles are not paginated",
    );
    assert.ok(!/<nav\b/.test(html), "the profile view ships no pager");
  });

  test("keeps every profile beyond eight in one grid", () => {
    const many = Array.from({ length: 12 }, (_, index) => profile(index + 1));
    const html = renderDashboard(dashboardData(many), {
      ...EMPTY_OPTIONS,
      language: "ru",
    });
    assert.equal(cardCount(html), many.length, "every profile renders");
    assert.deepEqual(
      html.match(/Профиль #(\d+)/g) ?? [],
      many.map((item) => `Профиль #${item.number}`),
      "the cards keep their order without a second page",
    );
    assert.equal(
      (html.match(/<div class="profiles">/g) ?? []).length,
      1,
      "all profiles beyond the first eight stay in the same grid",
    );
    assert.ok(
      !/id="profiles-page-|href="#profiles-page-|Страницы профилей/.test(html),
      "the profile grid has no page fragments and no pager",
    );
    assert.ok(!/<nav\b/.test(html), "profiles alone contribute no nav landmark");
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
      language: "ru",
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
      language: "ru",
    });
    const firstA = forward.indexOf("Затронуто профилей: 21");
    const firstB = forward.indexOf("Затронуто профилей: 22");
    assert.ok(firstA !== -1 && firstB !== -1, "both tied rows render");
    assert.ok(firstA < firstB, "equal timestamps keep input order");

    const reversed = renderDashboard(dashboardData(), {
      history: [newer, tiedB, tiedA],
      liveAvailable: false,
      language: "ru",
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
      language: "ru",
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
      language: "ru",
    });
    const quota = renderDashboard(dashboardData(), {
      history: [exhaustionEntry(0, { reason: "quota" })],
      liveAvailable: false,
      language: "ru",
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

  test("ships paging controls for the journal only", async () => {
    const { renderLiveShell } = await liveModule();
    const html = renderLiveShell("n0nce-page");
    // The pager is built in the client, so the shell is checked for its
    // user-visible control labels rather than for JS identifier spelling.
    assert.match(html, /Назад/, "a previous-page control exists");
    assert.match(html, /Вперёд/, "a next-page control exists");
    assert.match(html, /Страница /, "the pager states its position");
    assert.match(html, /Страницы журнала/, "the journal owns the paging controls");
    assert.ok(!/Страницы профилей/.test(html), "the profile grid ships no pager");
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

/**
 * Section navigation contract, from the task acceptance criteria:
 *
 * - Both views expose one `<div class="dashboard-nav" role="navigation">` with a
 *   language-appropriate `aria-label` (`Разделы панели` on the Russian static
 *   copy, `Dashboard sections` on the English static copy and the live shell).
 *   It is a div so the fragment pager keeps
 *   being the only `<nav>` landmark and single-page views stay `<nav>`-free.
 * - Each view links `#summary`, `#profiles-section` and `#log-section`, and
 *   every target id occurs exactly once in the document, so the anchors land
 *   on one persistent section instead of a per-page or duplicated node.
 * - The header never contributes a pager: pager navs stay outside it and only
 *   the fragment pager owns the `.pager` class.
 * - The offline page names `dashboard-launch.html` exactly once, and only when
 *   the live view is available; the live shell never links it.
 * - Both views render a `brand-mark` that is presentation-only
 *   (`aria-hidden="true"`) and carry the README banner tokens `#F7F3E9`,
 *   `#151411` and `#EC4020`.
 * - Every navigation link is a local fragment: no scheme, no query, no token,
 *   no filesystem path.
 */

const NAV_TARGETS = ["summary", "profiles-section", "log-section"] as const;
const NAV_LABEL = "Разделы панели";
const LIVE_NAV_LABEL = "Dashboard sections";
const BRAND_TOKENS = ["#F7F3E9", "#151411", "#EC4020"] as const;

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/**
 * Returns the balanced `<div ...>...</div>` whose class list contains
 * `className`, or `""`. Scanning div depth keeps a navigation block that nests
 * wrappers inside the block instead of cutting it at the first `</div>`.
 */
function divWithClass(html: string, className: string): string {
  const opener = new RegExp(
    `<div\\b[^>]*\\bclass="[^"]*\\b${className}\\b[^"]*"[^>]*>`,
  ).exec(html);
  if (opener === null) return "";

  const tag = /<div\b[^>]*>|<\/div>/g;
  let depth = 1;
  tag.lastIndex = opener.index + opener[0].length;
  for (let match = tag.exec(html); match !== null; match = tag.exec(html)) {
    depth += match[0] === "</div>" ? -1 : 1;
    if (depth === 0) return html.slice(opener.index, match.index + match[0].length);
  }
  return html.slice(opener.index);
}

function headerBlock(html: string): string {
  const start = html.indexOf("<header");
  if (start === -1) return "";
  const end = html.indexOf("</header>", start);
  return end === -1 ? html.slice(start) : html.slice(start, end + "</header>".length);
}

function navFragmentLinks(html: string): string[] {
  const nav = divWithClass(html, "dashboard-nav");
  return (nav.match(/href="(#[^"]*)"/g) ?? []).map((href) =>
    href.slice('href="'.length, -1),
  );
}

function assertSectionNavigation(
  html: string,
  view: string,
  label: string,
): void {
  const nav = divWithClass(html, "dashboard-nav");
  assert.notEqual(nav, "", `${view} renders the dashboard section navigation`);
  assert.match(nav, /^<div\b/, `${view} uses a div for navigation, not a <nav>`);
  assert.match(nav, /role="navigation"/, `${view} exposes the navigation role`);
  assert.match(
    nav,
    new RegExp(`aria-label="${label}"`),
    `${view} labels the navigation`,
  );

  const links = navFragmentLinks(html);
  assert.equal(links.length, NAV_TARGETS.length, `${view} links each section once`);
  for (const target of NAV_TARGETS) {
    const href = `#${target}`;
    assert.equal(
      links.filter((link) => link === href).length,
      1,
      `${view} links ${href} exactly once`,
    );
    assert.equal(
      occurrences(html, `id="${target}"`),
      1,
      `${view} renders exactly one #${target} target`,
    );
  }
}

function assertFragmentOnlyLinks(html: string, nav: string, view: string): void {
  const links = navFragmentLinks(html);
  for (const link of links) {
    assert.match(link, /^#[A-Za-z][\w-]*$/, `${view} keeps ${link} a local fragment`);
    assert.ok(!/[?&=]/.test(link), `${view} adds no query, parameter or token to ${link}`);
    assert.ok(!/^#.*:/i.test(link), `${view} adds no scheme to ${link}`);
  }
  assert.match(nav, /href="#summary"/, `${view} still links the summary section`);
}

function assertBrand(html: string, view: string): void {
  const mark = /<[a-z]+\b[^>]*\bclass="[^"]*\bbrand-mark\b[^"]*"[^>]*>/.exec(html);
  assert.ok(mark !== null, `${view} renders the brand mark`);
  assert.match(mark[0], /aria-hidden="true"/, `${view} hides the brand mark from readers`);
  for (const token of BRAND_TOKENS) {
    assert.ok(html.includes(token), `${view} carries the banner token ${token}`);
  }
}

describe("renderDashboard section navigation", () => {
  test("links three unique persistent sections from one navigation landmark", () => {
    const html = renderDashboard(dashboardData(), {
      history: history(12),
      liveAvailable: false,
      language: "ru",
    });
    assertSectionNavigation(html, "the offline dashboard", NAV_LABEL);

    // `fragmentById` slices until the next fragment opener, so a last fragment
    // would also swallow the sibling section that starts after its closing
    // </div>. This assertion needs the exact div span instead.
    const fragmentDiv = (id: string): string => {
      const opener = new RegExp(`<div\\b[^>]*\\bid="${id}"[^>]*>`).exec(html);
      if (opener === null) return "";
      const tag = /<div\b[^>]*>|<\/div>/g;
      let depth = 1;
      tag.lastIndex = opener.index + opener[0].length;
      for (let match = tag.exec(html); match !== null; match = tag.exec(html)) {
        depth += match[0] === "</div>" ? -1 : 1;
        if (depth === 0) {
          return html.slice(opener.index, match.index + match[0].length);
        }
      }
      return html.slice(opener.index);
    };

    for (const target of NAV_TARGETS) {
      assert.equal(
        occurrences(fragmentDiv("log-page-1"), `id="${target}"`),
        0,
        `#${target} stays outside the first log page`,
      );
      assert.equal(
        occurrences(fragmentDiv("log-page-2"), `id="${target}"`),
        0,
        `#${target} stays outside the second log page`,
      );
      assert.equal(
        occurrences(divWithClass(html, "profiles"), `id="${target}"`),
        0,
        `#${target} stays outside the unpaginated profile grid`,
      );
    }
  });

  test("keeps the header free of pager navigation", () => {
    const html = renderDashboard(dashboardData(), {
      history: history(12),
      liveAvailable: false,
      language: "ru",
    });
    const header = headerBlock(html);
    assert.notEqual(header, "", "the offline dashboard has a header");
    assert.ok(!/<nav\b/.test(header), "the header introduces no navigation landmark");
    assert.ok(!/class="[^"]*\bpager\b/.test(header), "the header owns no pager");

    const navTags = html.match(/<nav\b[^>]*>/g) ?? [];
    assert.ok(navTags.length > 0, "a two-page log still ships its pager");
    for (const tag of navTags) {
      assert.match(tag, /class="pager"/, "every <nav> is the fragment pager");
      assert.match(
        tag,
        /aria-label="Страницы журнала"/,
        "the surviving pager is the journal pager",
      );
    }
    assert.equal(navTags.length, 1, "only the overflowing journal contributes a pager");
  });

  test("names dashboard-launch.html once and only with the live view", () => {
    const live = renderDashboard(dashboardData(), {
      history: [],
      liveAvailable: true,
    });
    assert.equal(
      occurrences(live, "dashboard-launch.html"),
      1,
      "the offline page names the launch file exactly once while live is available",
    );
    assert.equal(
      (live.match(/href="dashboard-launch\.html"/g) ?? []).length,
      1,
      "the single mention is the relative launch link",
    );

    const offline = renderDashboard(dashboardData(), EMPTY_OPTIONS);
    assert.equal(
      occurrences(offline, "dashboard-launch.html"),
      0,
      "without the live view the offline page does not mention the launch file",
    );
  });

  test("keeps its navigation local and secret-free", () => {
    const html = renderDashboard(dashboardData(), {
      history: history(12),
      liveAvailable: true,
    });
    assertFragmentOnlyLinks(html, divWithClass(html, "dashboard-nav"), "the offline dashboard");
    assert.ok(!/https?:\/\//i.test(html), "no remote resource in the navigation page");
    assert.ok(!/token=|capability=|secret=/i.test(html), "no secret in a link");
    assert.ok(!/\/Users\/|file:\/\//i.test(html), "no filesystem path in a link");
  });

  test("renders the brand mark and banner tokens", () => {
    const offline = renderDashboard(dashboardData(), EMPTY_OPTIONS);
    assertBrand(offline, "the offline dashboard");
    assertBrand(
      renderDashboard(dashboardData(), { history: [], liveAvailable: true }),
      "the offline dashboard with the live view",
    );
  });
});

/**
 * Language contract for the static pair: `usage.html` is English by default and
 * `usage.ru.html` its Russian sibling. The switch is report-only — two fixed
 * relative links, with the Russian one omitted when the sibling was not
 * published — and neither copy gains a script or a live control.
 */
describe("renderDashboard language default", () => {
  test("renders English by default and Russian on request", () => {
    const english = renderDashboard(dashboardData(), EMPTY_OPTIONS);
    assert.match(english, /<html lang="en">/, "the default document is English");
    assert.match(english, /Profile #1/, "the default profile heading is English");

    const russian = renderDashboard(dashboardData(), {
      ...EMPTY_OPTIONS,
      language: "ru",
    });
    assert.match(russian, /<html lang="ru">/, "an explicit ru renders the Russian copy");
    assert.match(
      russian,
      /Профиль #1/,
      "the Russian copy keeps the Russian profile heading",
    );
  });

  test("links the fixed sibling files and hides an unpublished translation", () => {
    const published = renderDashboard(dashboardData(), {
      ...EMPTY_OPTIONS,
      alternateAvailable: true,
    });
    assert.match(
      published,
      /href="usage\.html"/,
      "English links the fixed English file",
    );
    assert.match(
      published,
      /href="usage\.ru\.html"/,
      "the published Russian sibling is linked",
    );
    assert.ok(!/https?:\/\//i.test(published), "the sibling links stay relative");

    const single = renderDashboard(dashboardData(), {
      ...EMPTY_OPTIONS,
      alternateAvailable: false,
    });
    assert.ok(
      !single.includes('href="usage.ru.html"'),
      "an unpublished Russian sibling is not linked",
    );
    assert.match(
      single,
      /href="usage\.html"/,
      "English still links its own file",
    );
  });

  test("keeps both copies scriptless without live controls", () => {
    const copies = [
      renderDashboard(dashboardData(), EMPTY_OPTIONS),
      renderDashboard(dashboardData(), {
        ...EMPTY_OPTIONS,
        language: "ru",
        alternateAvailable: true,
      }),
    ];
    for (const html of copies) {
      assert.ok(!/<script\b/i.test(html), "the static pair stays scriptless");
      assert.ok(
        !/<select\b|<button\b|<form\b/i.test(html),
        "the static pair ships no live control",
      );
      assert.ok(
        !html.includes("dashboard-launch.html"),
        "a static copy without the live view links no live control",
      );
    }
  });
});

describe("renderLiveShell section navigation", () => {
  test("links three unique persistent sections from one navigation landmark", async () => {
    const { renderLiveShell } = await liveModule();
    const html = renderLiveShell("n0nce-nav01");
    assertSectionNavigation(html, "the live shell", LIVE_NAV_LABEL);
    assert.match(html, /id="summary"/, "the live summary section keeps its id");
    assert.match(html, /id="profiles-section"/, "the live profile section keeps its id");
    assert.match(html, /id="log-section"/, "the live log section keeps its id");
  });

  test("keeps the header free of pager navigation", async () => {
    const { renderLiveShell } = await liveModule();
    const header = headerBlock(renderLiveShell("n0nce-nav02"));
    assert.notEqual(header, "", "the live shell has a header");
    assert.ok(!/<nav\b/.test(header), "the live header introduces no <nav>");
    assert.ok(!/class="[^"]*\bpager\b/.test(header), "the live header owns no pager");
  });

  test("uses local fragments and never links the launch file", async () => {
    const { renderLiveShell } = await liveModule();
    const html = renderLiveShell("n0nce-nav03");
    const nav = divWithClass(html, "dashboard-nav");
    assertFragmentOnlyLinks(html, nav, "the live shell");
    assert.equal(
      (html.match(/href="dashboard-launch\.html/g) ?? []).length,
      0,
      "the live shell does not link the private launch file",
    );
    assert.ok(!/token=|capability=|secret=/i.test(html), "the live shell leaks no secret");
    assert.ok(!/\/Users\/|file:\/\//i.test(html), "the live shell leaks no filesystem path");
  });

  test("renders the brand mark and banner tokens", async () => {
    const { renderLiveShell } = await liveModule();
    assertBrand(renderLiveShell("n0nce-nav04"), "the live shell");
  });
});

/**
 * Dark-theme contract, from the user request:
 *
 * - Both views advertise `color-scheme` as `light dark` and ship a
 *   `@media (prefers-color-scheme: dark)` block with the same semantic palette
 *   once whitespace is normalised.
 * - Dark mode maps `--bg` to the brand ink, `--text` to the brand paper and
 *   `--surface` to `#201e19`, and redefines exactly 21 semantic colors.
 * - The brand constants `#F7F3E9`, `#151411` and `#EC4020` survive, and the
 *   mark's ink steps follow `--text` while its accent square keeps
 *   `--brand-accent`, so the mark stays visible on either background.
 * - Theme work must not regress the existing guarantees: the offline page stays
 *   scriptless with its ten-second meta refresh, and the live shell stays
 *   pinned to the caller nonce and free of `innerHTML`.
 */

function styleBlock(html: string): string {
  return /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
}

function darkPalette(html: string): string {
  const styles = styleBlock(html);
  const start = styles.indexOf("@media (prefers-color-scheme: dark)");
  if (start === -1) return "";
  const open = styles.indexOf("{", start);
  if (open === -1) return "";
  let depth = 0;
  for (let index = open; index < styles.length; index += 1) {
    if (styles[index] === "{") depth += 1;
    else if (styles[index] === "}") {
      depth -= 1;
      if (depth === 0) return styles.slice(start, index + 1);
    }
  }
  return "";
}

function normalized(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function declaration(name: string, block: string): string {
  return new RegExp(`--${name}\\s*:\\s*([^;]+);`).exec(block)?.[1]?.trim() ?? "";
}

describe("dark theme parity", () => {
  test("declares a light dark color scheme on both views", async () => {
    const { renderLiveShell } = await liveModule();
    const offline = renderDashboard(dashboardData(), EMPTY_OPTIONS);
    const live = renderLiveShell("n0nce-theme");
    for (const [view, html] of [
      ["the offline dashboard", offline],
      ["the live shell", live],
    ] as const) {
      assert.match(
        html,
        /<meta name="color-scheme" content="light dark">/,
        `${view} lets the browser pick the light or dark scheme`,
      );
    }
  });

  test("keeps one normalised dark palette on both views", async () => {
    const { renderLiveShell } = await liveModule();
    const offline = normalized(darkPalette(renderDashboard(dashboardData(), EMPTY_OPTIONS)));
    const live = normalized(darkPalette(renderLiveShell("n0nce-theme")));
    assert.notEqual(offline, "", "the offline dashboard ships the dark media block");
    assert.notEqual(live, "", "the live shell ships the dark media block");
    assert.equal(live, offline, "both views reuse exactly the same dark palette");
  });

  test("maps dark background, text and surfaces to the brand colors", async () => {
    const { renderLiveShell } = await liveModule();
    const views = [
      ["the offline dashboard", darkPalette(renderDashboard(dashboardData(), EMPTY_OPTIONS))],
      ["the live shell", darkPalette(renderLiveShell("n0nce-theme"))],
    ] as const;
    for (const [view, palette] of views) {
      assert.equal(
        declaration("bg", palette),
        "var(--brand-ink)",
        `${view} paints the dark background with the brand ink`,
      );
      assert.equal(
        declaration("text", palette),
        "var(--brand-paper)",
        `${view} paints dark text with the brand paper`,
      );
      assert.equal(
        declaration("surface", palette),
        "#201e19",
        `${view} uses the documented dark surface`,
      );
    }
  });

  test("redefines exactly 21 dark semantic colors on both views", async () => {
    const { renderLiveShell } = await liveModule();
    const views = [
      ["the offline dashboard", darkPalette(renderDashboard(dashboardData(), EMPTY_OPTIONS))],
      ["the live shell", darkPalette(renderLiveShell("n0nce-theme"))],
    ] as const;
    for (const [view, palette] of views) {
      const names = (palette.match(/--[a-z0-9-]+\s*:/gi) ?? []).map((match) =>
        match.slice(0, match.indexOf(":")).trim(),
      );
      assert.equal(names.length, 21, `${view} redefines 21 semantic colors`);
      assert.equal(
        new Set(names).size,
        names.length,
        `${view} redefines each semantic color once`,
      );
    }
  });

  test("preserves the brand constants and a theme-aware mark on both views", async () => {
    const { renderLiveShell } = await liveModule();
    const views = [
      ["the offline dashboard", styleBlock(renderDashboard(dashboardData(), EMPTY_OPTIONS))],
      ["the live shell", styleBlock(renderLiveShell("n0nce-theme"))],
    ] as const;
    for (const [view, styles] of views) {
      assert.match(styles, /--brand-paper:\s*#F7F3E9/i, `${view} keeps the paper constant`);
      assert.match(styles, /--brand-ink:\s*#151411/i, `${view} keeps the ink constant`);
      assert.match(styles, /--brand-accent:\s*#EC4020/i, `${view} keeps the accent constant`);

      const inkStep = /\.brand-mark::before\s*\{([\s\S]*?)\}/.exec(styles)?.[1] ?? "";
      assert.match(
        inkStep,
        /background:\s*var\(--text\)/,
        `${view} inks the mark with the theme text color`,
      );
      const accent =
        /\.brand-mark::after\s*\{[^}]*background:\s*var\(--brand-accent\)/.exec(styles)?.[0] ?? "";
      assert.match(
        accent,
        /background:\s*var\(--brand-accent\)/,
        `${view} keeps the mark accent on the brand vermilion`,
      );
    }
  });

  test("keeps the offline page scriptless with its ten-second refresh", () => {
    const html = renderDashboard(dashboardData(), {
      history: history(2),
      liveAvailable: true,
    });
    assert.ok(!/<script\b/i.test(html), "the static page stays scriptless");
    assert.match(
      html,
      /<meta http-equiv="refresh" content="10">/,
      "the offline page still refreshes every ten seconds",
    );
    assert.match(
      html,
      /Content-Security-Policy[^>]*default-src 'none'/,
      "the offline page still denies every source",
    );
  });

  test("keeps the live shell pinned to its nonce", async () => {
    const { renderLiveShell } = await liveModule();
    const html = renderLiveShell("n0nce-theme-dark");
    const scripts = html.match(/<script\b[^>]*>/gi) ?? [];
    assert.equal(scripts.length, 1, "the theme adds no extra script");
    assert.match(
      scripts[0],
      /\bnonce="n0nce-theme-dark"/,
      "the only inline script still carries the caller nonce",
    );
    assert.ok(!/\.innerHTML\b/.test(html), "the live shell still avoids innerHTML");
  });
});