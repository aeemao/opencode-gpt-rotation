/**
 * Live control shell for opencode-gpt-rotation.
 *
 * Pure presentation: the rendered page carries no profile, credential or
 * account data until the caller has authenticated the session. The launch
 * capability is read from the URL fragment and removed with
 * `history.replaceState` before the first request, so it never survives in the
 * address bar or in the browser history entry of this page.
 *
 * The session token lives in a closure for the lifetime of the document: no
 * storage, cookie or log. Every dynamic value reaches the DOM through
 * `textContent`; there is no `innerHTML` and no inline event handler. The only
 * script is the nonce-bound module below, and the only outbound requests are
 * same-origin `POST`s to the loopback control surface.
 */
import type {
  LiveView,
  SwitchReply,
  SwitchRequest,
} from './dashboard-control.ts'

/** Field names the inline client is allowed to read from a `/view` payload. */
const VIEW_KEYS: readonly (keyof LiveView)[] = [
  'data',
  'profiles',
  'history',
  'revision',
  'recoverable',
]

/** Exact `/switch` body, in wire order. */
const SWITCH_BODY_KEYS: readonly (keyof SwitchRequest)[] = [
  'target',
  'revision',
  'resume',
]

/** Field names the inline client is allowed to read from a `/switch` reply. */
const SWITCH_REPLY_KEYS: readonly (keyof SwitchReply)[] = [
  'outcome',
  'recovery',
]

const NONCE_PATTERN = /^[A-Za-z0-9+/=_-]{8,256}$/

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

const STYLES = `
:root {
  color-scheme: light;
  --brand-paper: #F7F3E9;
  --brand-ink: #151411;
  --brand-accent: #EC4020;
  --brand-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  --bg: var(--brand-paper);
  --surface: #fffdf6;
  --surface-2: #f3eddd;
  --surface-3: #e7dfcb;
  --text: var(--brand-ink);
  --muted: #57503f;
  --faint: #6b6353;
  --line: #d9cfb7;
  --line-strong: #bdae8f;
  --accent: var(--brand-accent);
  --accent-strong: #a32e12;
  --accent-soft: #fbe6de;
  --accent-line: #e0a591;
  --ok: #1f6b3b;
  --ok-soft: #e4efe1;
  --warn: #7d5300;
  --warn-soft: #f6ead1;
  --warn-line: #dcc294;
  --danger: #a3241a;
  --danger-soft: #f7e4dd;
  --neutral-soft: #eee7d6;
  --shadow: none;
  --radius-lg: 3px;
  --radius-md: 3px;
  --radius-sm: 3px;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: var(--brand-ink);
    --surface: #201e19;
    --surface-2: #2b2821;
    --surface-3: #39342a;
    --text: var(--brand-paper);
    --muted: #d3c9b5;
    --faint: #b6aa94;
    --line: #494235;
    --line-strong: #81745e;
    --accent: #ff8264;
    --accent-strong: #ffa58d;
    --accent-soft: #42251e;
    --accent-line: #a75943;
    --ok: #91d6a5;
    --ok-soft: #1c3526;
    --warn: #f0c876;
    --warn-soft: #392e19;
    --warn-line: #92733b;
    --danger: #ff998d;
    --danger-soft: #40231f;
    --neutral-soft: #332f26;
  }
}
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; background: var(--bg); }
body {
  margin: 0;
  min-height: 100vh;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 16px;
  line-height: 1.5;
  color: var(--text);
  background: var(--bg);
  -webkit-font-smoothing: antialiased;
}
h1, h2, h3, h4, p, dl, dd, ol { margin: 0; }
ol { padding: 0; list-style: none; }
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.page {
  width: 100%;
  max-width: 1100px;
  margin: 0 auto;
  padding: clamp(18px, 3vw, 36px) clamp(14px, 2.6vw, 28px) 36px;
}
.hero {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px 28px;
  margin-bottom: 20px;
}
.hero__copy { flex: 1 1 420px; min-width: min(100%, 280px); }
.brand {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  margin-bottom: 8px;
  color: var(--text);
}
.brand__wordmark {
  font-family: var(--brand-mono);
  font-size: 1.02rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.15;
}
/*
 * Stepped return mark, redrawn from assets/rotation.svg with CSS clip paths:
 * the two ink steps share a 30 x 33 box and the vermilion square sits at the
 * mark's top left, exactly as in the banner. Decorative only.
 */
.brand-mark {
  position: relative;
  flex: none;
  display: inline-block;
  width: 1.05em;
  aspect-ratio: 30 / 33;
}
.brand-mark::before,
.brand-mark__step,
.brand-mark::after {
  content: "";
  position: absolute;
  inset: 0;
}
.brand-mark::before {
  background: var(--text);
  clip-path: polygon(36.667% 0, 100% 0, 100% 57.576%, 70% 57.576%, 70% 78.788%, 23.333% 78.788%, 23.333% 63.636%, 53.333% 63.636%, 53.333% 42.424%, 83.333% 42.424%, 83.333% 15.152%, 36.667% 15.152%);
}
.brand-mark__step {
  display: block;
  background: var(--text);
  clip-path: polygon(0 42.424%, 30% 42.424%, 30% 21.212%, 76.667% 21.212%, 76.667% 36.364%, 46.667% 36.364%, 46.667% 57.576%, 16.667% 57.576%, 16.667% 84.848%, 86.667% 84.848%, 86.667% 100%, 0 100%);
}
.brand-mark::after {
  background: var(--brand-accent);
  clip-path: polygon(13.333% 0, 30% 0, 30% 15.152%, 13.333% 15.152%);
}
/*
 * Section jump bar. Its three targets are the sections an authenticated view
 * always renders, so the links stay useful with an empty inventory and an
 * empty log. The bar itself stays hidden until the server confirms the
 * session, which the shell marks by un-hiding the summary section; the notice
 * and alert live outside this gate, so connection and server messages remain
 * visible before and after it.
 */
.dashboard-nav {
  display: none;
  flex-basis: 100%;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  padding: 7px 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
}
body:has(#summary:not([hidden])) .dashboard-nav {
  display: flex;
}
.dashboard-nav__link {
  display: inline-flex;
  align-items: center;
  padding: 4px 9px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  color: var(--text);
  font-size: 0.8rem;
  font-weight: 700;
  line-height: 1.3;
  text-decoration: none;
}
.dashboard-nav__link:hover {
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.dashboard-nav__link:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
h1 {
  font-size: clamp(1.6rem, 2.6vw, 2.25rem);
  font-weight: 800;
  line-height: 1.15;
  letter-spacing: -0.025em;
  text-wrap: balance;
}
.lede {
  max-width: 62ch;
  margin-top: 8px;
  color: var(--muted);
  font-size: 0.95rem;
  text-wrap: pretty;
}
.live {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  align-self: flex-start;
  margin-top: 4px;
  padding: 7px 12px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
  color: var(--muted);
  font-size: 0.8rem;
  font-weight: 600;
  line-height: 1.2;
  box-shadow: var(--shadow);
}
.live__dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--faint);
}
.live--ok .live__dot { background: var(--ok); box-shadow: 0 0 0 4px var(--ok-soft); }
.live--wait .live__dot { background: var(--warn); box-shadow: 0 0 0 4px var(--warn-soft); }
.live--error .live__dot { background: var(--danger); box-shadow: 0 0 0 4px var(--danger-soft); }
.notice {
  margin-bottom: 14px;
  padding: 10px 14px;
  border: 1px solid var(--warn-line);
  border-radius: var(--radius-sm);
  background: var(--warn-soft);
  color: var(--text);
  font-size: 0.86rem;
}
.notice[hidden] { display: none; }
.summary {
  display: grid;
  grid-template-columns: minmax(0, 1.5fr) repeat(3, minmax(0, 1fr));
  gap: 12px;
  scroll-margin-top: 14px;
}
.stat {
  min-width: 0;
  padding: 15px 16px 14px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-md);
  background: var(--surface);
  box-shadow: var(--shadow);
}
.stat--active {
  border-color: var(--accent-line);
  background: linear-gradient(135deg, var(--accent-soft), var(--surface) 78%);
  box-shadow: inset 3px 0 0 var(--accent);
}
.stat__label {
  display: block;
  color: var(--muted);
  font-size: 0.76rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  line-height: 1.35;
  text-transform: uppercase;
}
.stat--active .stat__label { color: var(--accent-strong); }
.stat__value {
  display: block;
  margin-top: 4px;
  color: var(--text);
  font-size: clamp(1.45rem, 2.2vw, 1.8rem);
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.stat--active .stat__value { color: var(--accent-strong); }
.stat__hint {
  display: block;
  margin-top: 3px;
  color: var(--faint);
  font-size: 0.78rem;
  line-height: 1.4;
}
.section { margin-top: 26px; scroll-margin-top: 14px; }
.section__head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 16px;
  margin-bottom: 12px;
}
.section__title {
  font-size: 1.12rem;
  font-weight: 700;
  line-height: 1.3;
  letter-spacing: -0.015em;
}
.section__note { color: var(--muted); font-size: 0.82rem; }
.profiles {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
  gap: 14px;
  align-items: start;
}
.profile {
  position: relative;
  min-width: 0;
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow);
}
.profile--active {
  border-color: var(--accent-line);
  background: linear-gradient(180deg, var(--accent-soft), var(--surface) 60%);
  box-shadow: inset 0 0 0 1px var(--accent-line);
}
.profile--active::before {
  content: "";
  position: absolute;
  inset: 0 0 auto 0;
  height: 3px;
  border-radius: var(--radius-lg) var(--radius-lg) 0 0;
  background: var(--accent);
}
.profile__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
}
.profile__title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.profile__title h3 {
  font-size: 1.05rem;
  font-weight: 700;
  line-height: 1.25;
  letter-spacing: -0.01em;
}
.profile--active .profile__title h3 { color: var(--accent-strong); }
.profile__label {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 2px 8px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--neutral-soft);
  color: var(--muted);
  font-size: 0.74rem;
  font-weight: 600;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.profile__last {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 5px;
  color: var(--faint);
  font-size: 0.78rem;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
}
.profile__last-label { font-weight: 500; }
.profile__last-value { color: var(--text); font-weight: 600; }
.profile__hint {
  margin-top: 8px;
  color: var(--faint);
  font-size: 0.78rem;
  line-height: 1.4;
}
.badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border: 1px solid transparent;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 700;
  line-height: 1.35;
  white-space: nowrap;
}
.badge--active,
.badge--manual {
  color: var(--accent-strong);
  background: var(--accent-soft);
  border-color: var(--accent-line);
}
.badge--active::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.badge--auto {
  color: var(--warn);
  background: var(--warn-soft);
  border-color: var(--warn-line);
}
.badge--unknown {
  color: var(--muted);
  background: var(--neutral-soft);
  border-color: var(--line);
}
.badge--ok {
  color: var(--ok);
  background: var(--ok-soft);
  border-color: transparent;
}
.badge--warn {
  color: var(--warn);
  background: var(--warn-soft);
  border-color: var(--warn-line);
}
.badge--danger {
  color: var(--danger);
  background: var(--danger-soft);
  border-color: transparent;
}
.counts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-top: 13px;
}
.count {
  min-width: 0;
  padding: 9px 11px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}
.count--danger {
  border-color: transparent;
  background: var(--danger-soft);
}
.count dt {
  color: var(--muted);
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.045em;
  line-height: 1.35;
  text-transform: uppercase;
}
.count dd {
  margin-top: 2px;
  font-size: 1.22rem;
  font-weight: 700;
  line-height: 1.2;
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.count--danger dd { color: var(--danger); }
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 13px;
}
.button {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 8px 14px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--text);
  font: inherit;
  font-size: 0.84rem;
  font-weight: 700;
  line-height: 1.3;
  cursor: pointer;
}
.button:hover:not(:disabled) {
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.button--primary {
  border-color: var(--accent-strong);
  background: var(--accent-strong);
  color: var(--surface);
}
.button--primary:hover:not(:disabled) {
  border-color: var(--text);
  background: var(--text);
  color: var(--surface);
}
.button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.button:focus-visible,
.pager__step:focus-visible,
.pager:focus-visible,
a:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.switch-panel {
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow);
  overflow: hidden;
}
.switch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--line);
}
.switch:last-child { border-bottom: 0; }
.switch--log { align-items: baseline; }
.switch--alert {
  background: var(--danger-soft);
  box-shadow: inset 3px 0 0 var(--danger);
}
.switch__time {
  flex: none;
  color: var(--muted);
  font-size: 0.84rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.switch__kind { flex: none; display: inline-flex; }
.switch__route {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}
.switch__arrow { color: var(--faint); font-weight: 700; }
.switch__detail {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 10px;
  min-width: 0;
  color: var(--muted);
  font-size: 0.8rem;
  line-height: 1.4;
}
.switch__sources { font-weight: 500; overflow-wrap: anywhere; }
.switch__outcome {
  display: inline-flex;
  align-items: center;
  margin-left: auto;
}
.pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 38px;
  padding: 3px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--text);
  font-size: 0.82rem;
  font-weight: 700;
  line-height: 1.35;
}
.pill--empty { color: var(--faint); font-weight: 600; }
.pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  margin-top: 12px;
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--muted);
  font-size: 0.8rem;
  font-weight: 600;
}
.pager__count { margin-left: auto; font-variant-numeric: tabular-nums; }
.pager__step {
  appearance: none;
  padding: 4px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 0.8rem;
  font-weight: 700;
  cursor: pointer;
}
.pager__step:disabled { cursor: not-allowed; opacity: 0.5; }
.alert {
  margin-top: 12px;
  padding: 13px 16px;
  border: 1px solid var(--danger);
  border-left-width: 4px;
  border-radius: var(--radius-md);
  background: var(--danger-soft);
}
.alert__title {
  color: var(--danger);
  font-size: 0.95rem;
  font-weight: 800;
  letter-spacing: -0.01em;
}
.alert__text {
  margin-top: 3px;
  color: var(--text);
  font-size: 0.85rem;
  line-height: 1.45;
}
.empty {
  padding: 20px;
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow);
}
.empty__title { font-size: 0.98rem; font-weight: 700; }
.empty__text {
  max-width: 66ch;
  margin-top: 4px;
  color: var(--muted);
  font-size: 0.86rem;
}
.empty__list {
  max-width: 66ch;
  margin: 8px 0 0;
  padding-left: 18px;
  list-style: decimal;
  color: var(--muted);
  font-size: 0.86rem;
  line-height: 1.5;
}
.empty__list li + li { margin-top: 4px; }
.footer {
  margin-top: 30px;
  padding-top: 16px;
  border-top: 1px solid var(--line);
}
.disclaimer { font-size: 0.86rem; font-weight: 600; color: var(--text); }
.footer__note {
  max-width: 80ch;
  margin-top: 4px;
  color: var(--muted);
  font-size: 0.8rem;
}
[hidden] { display: none !important; }
@media (max-width: 760px) {
  .summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat--active, .stat:last-child { grid-column: 1 / -1; }
}
@media (max-width: 520px) {
  .hero { margin-bottom: 16px; }
  .section { margin-top: 22px; }
  .stat { padding: 13px 13px 12px; }
  .profile { padding: 14px; }
  .switch { padding: 11px 13px; }
  .switch__route { flex-basis: 100%; margin-left: 0; }
  .switch__detail { flex-basis: 100%; }
  .switch__outcome { flex-basis: 100%; margin-left: 0; }
  .pager__count { margin-left: 0; }
}
`

/**
 * Section jump bar. The three targets are the sections an authenticated view
 * always renders, so the links stay useful with an empty inventory and an
 * empty log; CSS keeps the bar hidden until the summary section is un-hidden.
 */
function renderLiveNavigation(): string {
  return (
    '<div class="dashboard-nav" role="navigation" aria-label="Разделы панели">' +
    '<a class="dashboard-nav__link" href="#summary">Статистика</a>' +
    '<a class="dashboard-nav__link" href="#profiles-section">Управление</a>' +
    '<a class="dashboard-nav__link" href="#log-section">Журнал</a>' +
    '</div>'
  )
}

export function renderLiveShell(nonce: string): string {
  const safeNonce = NONCE_PATTERN.test(nonce)
    ? escapeAttribute(nonce)
    : ''
  const viewKeys = JSON.stringify(VIEW_KEYS)
  const switchKeys = JSON.stringify(SWITCH_BODY_KEYS)
  const replyKeys = JSON.stringify(SWITCH_REPLY_KEYS)

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${safeNonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'">
  <meta name="color-scheme" content="light dark">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="same-origin">
  <title>opencode-gpt-rotation — управление профилями</title>
  <style>${STYLES}</style>
</head>
<body>
  <div class="page">
    <header class="hero">
      <div class="hero__copy">
        <p class="brand"><span class="brand-mark" aria-hidden="true"><span class="brand-mark__step"></span></span><span class="brand__wordmark">opencode-gpt-rotation</span></p>
        <h1>Панель управления ротацией</h1>
        <p class="lede">Переключение профиля и продолжение прерванного хода. Данные профилей существуют только в этой вкладке.</p>
      </div>
      <p class="live live--wait" id="status"><span class="live__dot" aria-hidden="true"></span><span id="status-text">Подключение…</span></p>
      ${renderLiveNavigation()}
    </header>
    <main>
      <p class="notice" id="notice" role="status">Подключение к локальному серверу… Если сообщение не исчезло, откройте панель заново через приватный файл запуска dashboard-launch.html из папки OpenCodeRotation.</p>
      <noscript>
        <p class="notice">Для панели управления нужен JavaScript. Откройте панель через страницу запуска и повторите.</p>
      </noscript>
      <div id="alert"></div>
      <section class="summary" id="summary" aria-label="Ключевые показатели" hidden>
        <div class="stat" id="stat-active">
          <span class="stat__label">Активный профиль</span>
          <span class="stat__value" id="stat-active-value">—</span>
          <span class="stat__hint" id="stat-active-hint">Нет данных</span>
        </div>
        <div class="stat">
          <span class="stat__label">Профилей</span>
          <span class="stat__value" id="stat-profiles">—</span>
          <span class="stat__hint">В текущей сводке</span>
        </div>
        <div class="stat">
          <span class="stat__label">Переключений</span>
          <span class="stat__value" id="stat-switches">—</span>
          <span class="stat__hint">В истории</span>
        </div>
        <div class="stat">
          <span class="stat__label">Вне профилей</span>
          <span class="stat__value" id="stat-unattributed">—</span>
          <span class="stat__hint">Не отнесено к профилю</span>
        </div>
      </section>
      <section class="section" id="profiles-section" aria-labelledby="profiles-title" hidden>
        <div class="section__head">
          <h2 class="section__title" id="profiles-title">Профили</h2>
          <p class="section__note">Переключить можно профиль из текущего подключения</p>
        </div>
        <div id="profiles-body"></div>
      </section>
      <section class="section" id="log-section" aria-labelledby="log-title" hidden>
        <div class="section__head">
          <h2 class="section__title" id="log-title">Журнал событий</h2>
          <p class="section__note">Переключения, ошибки и оповещения — сначала новые</p>
        </div>
        <div id="log-body"></div>
      </section>
      <section class="section" id="launcher-section" aria-labelledby="launcher-title" hidden>
        <div class="empty">
          <p class="empty__title" id="launcher-title">Сессия завершена</p>
          <p class="empty__text">Ключ панели больше не действует: истёк срок, панель перезапущена или её заменила другая открытая панель. Данные в этой вкладке больше не запрашиваются. Чтобы открыть панель снова, нужен новый одноразовый ключ:</p>
          <ol class="empty__list">
            <li>Найдите приватный файл <strong>dashboard-launch.html</strong> в папке <strong>OpenCodeRotation</strong>.</li>
            <li>Откройте этот файл в браузере — он выдаст новый ключ и перейдёт в панель.</li>
            <li>Если файл не найден или панель перестала отвечать после 15 минут бездействия, включите панель управления заново — перезагрузите плагин — и перезапустите сервер.</li>
          </ol>
          <p class="empty__text">Ссылки на файл здесь нет намеренно: этот адрес обслуживает локальный сервер плагина и страницу запуска не отдаёт, поэтому переход по относительной ссылке закрыл бы панель ошибкой.</p>
        </div>
      </section>
    </main>
    <footer class="footer">
      <p class="disclaimer">Данные локальные: сессия живёт только в памяти вкладки, ключи не сохраняются.</p>
      <p class="footer__note">Панель общается только с локальным сервером плагина: запросы вида и переключения отправляются на этот же адрес, без сторонних ресурсов. Ключ сессии идёт только в заголовке запроса и никогда не попадает в адрес страницы или в ссылки. Обновление каждые 2 секунды, пока вкладка видима; в скрытой вкладке запросы не отправляются, а при возврате данные обновляются сразу. После 15 минут бездействия сервер прекращает приём запросов: тогда панель нужно включить заново перезагрузкой плагина и открыть свежий файл запуска. Панель также закрывает сессию через 15 минут без переключений и удаляет данные профилей со страницы. Даты — по местному времени.</p>
    </footer>
  </div>
  <script nonce="${safeNonce}">
(function () {
  'use strict';

  var POLL_MS = 2000;
  var NOTICE_HOLD_MS = 8000;
  var SESSION_IDLE_MS = 900000;
  var LOG_PAGE_SIZE = 10;
  var ROUTES = { bootstrap: '/bootstrap', view: '/view', switching: '/switch' };
  var VIEW_KEYS = ${viewKeys};
  var SWITCH_KEYS = ${switchKeys};
  var REPLY_KEYS = ${replyKeys};

  var CAUSES = {
    quota: ['Лимит ChatGPT', 'warn'],
    'workspace-quota': ['Лимит рабочего пространства', 'warn'],
    'account-needs-auth': ['Требуется вход в аккаунт', 'warn'],
    'account-invalid-user': ['Недопустимый пользователь', 'warn'],
    'account-invalid-context': ['Недопустимый контекст входа', 'warn'],
    'region-restricted': ['Ограничение по стране или региону', 'danger'],
    forbidden: ['Доступ запрещён (403)', 'danger'],
    transport: ['Сетевой сбой', 'unknown'],
    timeout: ['Тайм-аут', 'unknown'],
    'rate-limit': ['Общий лимит запросов (429)', 'unknown'],
    'provider-error': ['Ошибка провайдера', 'unknown'],
    'auth-unconfirmed': ['Вход без подтверждения', 'unknown'],
    'invalid-error': ['Некорректная ошибка в ответе', 'unknown'],
    unknown: ['Неизвестная причина', 'unknown']
  };

  var OUTCOMES = {
    observed: ['Наблюдение', 'unknown'],
    stopped: ['Ротация остановлена', 'danger'],
    suppressed: ['Подавлено', 'unknown'],
    switched: ['Переключено', 'ok'],
    'activation-failed': ['Активация не удалась', 'danger']
  };

  var SOURCES = {
    step: 'шаг',
    execution: 'выполнение',
    tool: 'инструмент',
    compaction: 'уплотнение',
    retry: 'повтор'
  };

  var REASONS = {
    quota: 'Лимиты профилей',
    account: 'Недоступность аккаунтов',
    mixed: 'Лимиты и аккаунты'
  };

  var SWITCH_KINDS = {
    manual: 'Вручную',
    auto: 'Автоматически — сбой',
    unknown: 'Источник не определён'
  };

  var session = '';
  var inFlight = 0;
  var viewSeq = 0;
  var appliedSeq = 0;
  var noticeHoldUntil = 0;
  var idleDeadline = 0;
  var idleTimer = null;
  var timer = null;
  var busy = false;
  var halted = false;
  var view = null;
  var entries = [];
  var logPage = 0;
  var buttons = [];
  var renderedStamp = '';

  function byId(id) { return document.getElementById(id); }

  function node(tag, className, text) {
    var element = document.createElement(tag);
    if (typeof className === 'string' && className !== '') {
      element.className = className;
    }
    if (text !== undefined && text !== null) {
      element.textContent = String(text);
    }
    return element;
  }

  function clear(target) {
    if (!target) return;
    while (target.firstChild) target.removeChild(target.firstChild);
  }

  function setText(id, text) {
    var element = byId(id);
    if (element) element.textContent = text;
  }

  function show(id) {
    var element = byId(id);
    if (element) element.hidden = false;
  }

  function hide(id) {
    var element = byId(id);
    if (element) element.hidden = true;
  }

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function own(map, key) {
    return (
      isObject(map) &&
      typeof key === 'string' &&
      Object.prototype.hasOwnProperty.call(map, key)
    );
  }

  function pick(value, keys) {
    var result = {};
    if (!isObject(value)) return result;
    for (var index = 0; index < keys.length; index += 1) {
      var key = keys[index];
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        result[key] = value[key];
      }
    }
    return result;
  }

  function count(value) {
    return typeof value === 'number' && isFinite(value) && value >= 0
      ? String(value)
      : '—';
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function formatDate(at) {
    var date = new Date(at);
    if (isNaN(date.getTime())) return 'Нет данных';
    return (
      pad2(date.getDate()) +
      '.' +
      pad2(date.getMonth() + 1) +
      '.' +
      String(date.getFullYear()) +
      ', ' +
      pad2(date.getHours()) +
      ':' +
      pad2(date.getMinutes()) +
      ':' +
      pad2(date.getSeconds())
    );
  }

  function timeNode(at) {
    var element = node('time', 'switch__time', formatDate(at));
    var date = new Date(at);
    if (!isNaN(date.getTime())) {
      element.setAttribute('datetime', date.toISOString());
    }
    return element;
  }

  function setStatus(text, tone) {
    setText('status-text', text);
    var pill = byId('status');
    if (!pill) return;
    pill.className =
      'live ' +
      (tone === 'ok' ? 'live--ok' : tone === 'error' ? 'live--error' : 'live--wait');
  }

  function setNotice(text) {
    var element = byId('notice');
    if (!element) return;
    if (typeof text === 'string' && text !== '') {
      element.textContent = text;
      element.hidden = false;
    } else {
      element.textContent = '';
      element.hidden = true;
    }
  }

  function holdNotice(text) {
    setNotice(text);
    noticeHoldUntil = Date.now() + NOTICE_HOLD_MS;
  }

  function releaseNotice() {
    if (Date.now() < noticeHoldUntil) return;
    setNotice('');
  }

  function post(path, body, bearer) {
    return fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + bearer
      },
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'same-origin'
    }).then(function (response) {
      return response.json().then(
        function (data) {
          return { status: response.status, ok: response.ok, data: data };
        },
        function () {
          return { status: response.status, ok: response.ok, data: null };
        }
      );
    });
  }

  function takeLaunch() {
    var hash = window.location.hash || '';
    if (hash === '') return '';
    var raw = hash.replace(/^#/, '');
    var value = raw;
    var separator = raw.indexOf('=');
    if (separator >= 0) value = raw.slice(separator + 1);
    try {
      value = decodeURIComponent(value);
    } catch (error) {
      value = '';
    }
    var capability = /^[A-Za-z0-9._~+/=-]{16,512}$/.test(value) ? value : '';
    if (window.history && typeof window.history.replaceState === 'function') {
      window.history.replaceState(
        null,
        '',
        window.location.pathname + window.location.search
      );
    }
    return capability;
  }

  function hidden() {
    return document.hidden === true;
  }

  function schedule() {
    if (halted || timer !== null) return;
    timer = window.setTimeout(function () {
      timer = null;
      refresh();
    }, POLL_MS);
  }

  function stopTimer() {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  function stopIdle() {
    if (idleTimer !== null) {
      window.clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function idleExpired() {
    return idleDeadline > 0 && Date.now() >= idleDeadline;
  }

  function armIdle() {
    stopIdle();
    if (halted || idleDeadline === 0) return;
    idleTimer = window.setTimeout(function () {
      idleTimer = null;
      if (halted) return;
      if (Date.now() < idleDeadline) {
        armIdle();
        return;
      }
      expireSession();
    }, Math.max(0, idleDeadline - Date.now()));
  }

  function renewIdle() {
    idleDeadline = Date.now() + SESSION_IDLE_MS;
    armIdle();
  }

  function expireSession() {
    if (halted) return;
    idleDeadline = 0;
    stopIdle();
    halt();
    setStatus('Сессия закрыта', 'error');
    setNotice(
      'Сессия закрыта после 15 минут без переключений: данные профилей удалены со страницы. ' +
        'Откройте приватный файл запуска dashboard-launch.html из папки OpenCodeRotation, чтобы продолжить.'
    );
  }

  function refresh(force) {
    if (halted) return;
    if (idleExpired()) {
      expireSession();
      return;
    }
    if (session === '') return;
    if (hidden()) return;
    if (inFlight > 0 && force !== true) return;
    var seq = viewSeq + 1;
    viewSeq = seq;
    inFlight += 1;
    post(ROUTES.view, {}, session)
      .then(function (reply) {
        inFlight -= 1;
        if (halted) return;
        if (idleExpired()) {
          expireSession();
          return;
        }
        if (seq < appliedSeq) {
          schedule();
          return;
        }
        appliedSeq = seq;
        if (reply.status === 401 || reply.status === 403) {
          haltInactiveSession();
          return;
        }
        if (!reply.ok || !isObject(reply.data)) {
          setStatus('Нет данных', 'error');
          setNotice('Сервер не вернул данные. Повтор через 2 секунды.');
          schedule();
          return;
        }
        releaseNotice();
        var failed = false;
        try {
          apply(reply.data);
        } catch (error) {
          failed = true;
        }
        if (failed) {
          setStatus('Ошибка отображения', 'error');
          setNotice(
            'Данные получены, но отобразить их не удалось. Повтор через 2 секунды.'
          );
        }
        schedule();
      })
      .catch(function () {
        inFlight -= 1;
        if (halted) return;
        if (idleExpired()) {
          expireSession();
          return;
        }
        setStatus('Нет связи', 'error');
        setNotice(
          'Нет связи с локальным сервером. Повтор через 2 секунды. ' +
            'Если панель не отвечает после 15 минут бездействия, сервер остановил приём запросов: ' +
            'включите панель заново — перезагрузите плагин, повторите включение и откройте новый файл запуска.'
        );
        schedule();
      });
  }

  function onVisibility() {
    if (idleExpired()) {
      expireSession();
      return;
    }
    if (hidden()) {
      stopTimer();
      return;
    }
    if (halted || session === '' || inFlight > 0) return;
    stopTimer();
    refresh();
  }

  function halt() {
    halted = true;
    inFlight = 0;
    stopTimer();
    stopIdle();
    session = '';
    idleDeadline = 0;
    renderedStamp = '';
    noticeHoldUntil = 0;
    view = null;
    entries = [];
    logPage = 0;
    buttons = [];
    setStatus('Сессия завершена', 'error');
    setNotice(
      'Ключ панели больше не действует. Откройте приватный файл запуска dashboard-launch.html из папки OpenCodeRotation и повторите.'
    );
    clear(byId('profiles-body'));
    clear(byId('log-body'));
    clear(byId('alert'));
    hide('summary');
    hide('profiles-section');
    hide('log-section');
    show('launcher-section');
  }

  /**
   * Terminal teardown when the server no longer recognises this session:
   * POST /view and POST /switch answer 401/403 once the session expired or a
   * fifth login replaced the least recently used one. Cleanup is the same
   * halt(); only the notice names the actual cause.
   */
  function haltInactiveSession() {
    halt();
    setNotice(
      'Сессия истекла или была заменена при открытии другой панели. ' +
        'Откройте dashboard-launch.html заново.'
    );
  }

  function apply(rawView) {
    var picked = pick(rawView, VIEW_KEYS);
    if (!isObject(picked.data)) return;
    var data = picked.data;
    view = {
      data: data,
      profiles: Array.isArray(picked.profiles) ? picked.profiles : [],
      revision: typeof picked.revision === 'string' ? picked.revision : '',
      recoverable: picked.recoverable === true
    };
    entries = mergeEntries(data, Array.isArray(picked.history) ? picked.history : []);
    setStatus('Подключено · ' + formatDate(Date.now()), 'ok');
    var stamp = stampOf(picked);
    if (stamp !== '' && stamp === renderedStamp && !busy) return;
    show('summary');
    show('profiles-section');
    show('log-section');
    hide('launcher-section');
    renderSummary();
    renderAlert();
    renderProfiles();
    renderLog();
    renderedStamp = busy ? '' : stamp;
  }

  function stampOf(picked) {
    try {
      return JSON.stringify(picked);
    } catch (error) {
      return '';
    }
  }

  function mergeEntries(data, history) {
    var result = [];
    var switches = Array.isArray(data.switches) ? data.switches : [];
    var index;
    var item;
    for (index = 0; index < switches.length; index += 1) {
      item = switches[index];
      if (!isObject(item) || typeof item.at !== 'number' || !isFinite(item.at)) {
        continue;
      }
      result.push({
        entry: 'switch',
        at: item.at,
        from: typeof item.from === 'number' ? item.from : null,
        to: typeof item.to === 'number' ? item.to : null,
        change:
          item.kind === 'manual' || item.kind === 'auto' ? item.kind : 'unknown'
      });
    }
    for (index = 0; index < history.length; index += 1) {
      item = history[index];
      if (!isObject(item) || typeof item.at !== 'number' || !isFinite(item.at)) {
        continue;
      }
      if (item.kind === 'exhausted') {
        if (typeof item.profiles !== 'number' || !isFinite(item.profiles)) {
          continue;
        }
        result.push({
          entry: 'exhausted',
          at: item.at,
          profiles: item.profiles,
          reason: own(REASONS, item.reason) ? item.reason : 'mixed'
        });
        continue;
      }
      if (item.kind !== 'error') continue;
      var sources = [];
      var rawSources = Array.isArray(item.sources) ? item.sources : [];
      for (var source = 0; source < rawSources.length && sources.length < 5; source += 1) {
        if (own(SOURCES, rawSources[source])) sources.push(rawSources[source]);
      }
      result.push({
        entry: 'error',
        at: item.at,
        profile: typeof item.profile === 'number' ? item.profile : null,
        cause: own(CAUSES, item.cause) ? item.cause : 'unknown',
        sources: sources,
        outcome: own(OUTCOMES, item.disposition) ? item.disposition : 'observed'
      });
    }
    result.sort(function (left, right) { return right.at - left.at; });
    return result;
  }

  function cardList() {
    var usage =
      view && isObject(view.data) && Array.isArray(view.data.profiles)
        ? view.data.profiles
        : [];
    var live = view && Array.isArray(view.profiles) ? view.profiles : [];
    var map = {};
    var numbers = [];
    var index;
    for (index = 0; index < usage.length; index += 1) {
      var usageItem = usage[index];
      if (!isObject(usageItem) || typeof usageItem.number !== 'number') continue;
      var usageKey = String(usageItem.number);
      if (own(map, usageKey)) continue;
      map[usageKey] = { usage: usageItem, live: null };
      numbers.push(usageItem.number);
    }
    for (index = 0; index < live.length; index += 1) {
      var liveItem = live[index];
      if (!isObject(liveItem) || typeof liveItem.number !== 'number') continue;
      var liveKey = String(liveItem.number);
      if (own(map, liveKey)) {
        map[liveKey].live = liveItem;
        continue;
      }
      map[liveKey] = { usage: null, live: liveItem };
      numbers.push(liveItem.number);
    }
    numbers.sort(function (left, right) { return left - right; });
    var result = [];
    for (index = 0; index < numbers.length; index += 1) {
      result.push(map[String(numbers[index])]);
    }
    return result;
  }

  function cardNumber(card) {
    if (card.usage && typeof card.usage.number === 'number') {
      return card.usage.number;
    }
    return card.live && typeof card.live.number === 'number'
      ? card.live.number
      : null;
  }

  function renderSummary() {
    if (!view) return;
    var cards = cardList();
    var data = view.data;
    var active = typeof data.active === 'number' ? data.active : null;
    var known = false;
    for (var index = 0; index < cards.length; index += 1) {
      if (cardNumber(cards[index]) === active) known = true;
    }
    var statActive = byId('stat-active');
    if (statActive) {
      statActive.className = active === null ? 'stat' : 'stat stat--active';
    }
    setText('stat-active-value', active === null ? 'Не определён' : '#' + active);
    setText(
      'stat-active-hint',
      active === null
        ? 'Нет данных об активном профиле'
        : known
          ? 'Текущий профиль'
          : 'В списке профилей не найден'
    );
    setText('stat-profiles', String(cards.length));
    setText(
      'stat-switches',
      String(Array.isArray(data.switches) ? data.switches.length : 0)
    );
    setText('stat-unattributed', count(data.unattributed));
  }

  function renderAlert() {
    var slot = byId('alert');
    if (!slot) return;
    clear(slot);
    var newest = entries.length > 0 ? entries[0] : null;
    if (!newest || newest.entry !== 'exhausted') return;
    var alert = node('div', 'alert');
    alert.setAttribute('role', 'note');
    alert.appendChild(node('p', 'alert__title', 'Все профили исчерпаны'));
    alert.appendChild(
      node(
        'p',
        'alert__text',
        'Последнее событие: ' +
          formatDate(newest.at) +
          '. Причина: ' +
          reasonLabel(newest.reason) +
          '. Затронуто профилей: ' +
          newest.profiles +
          '. Пока хотя бы один профиль не восстановится, переключение невозможно.'
      )
    );
    slot.appendChild(alert);
  }

  function reasonLabel(reason) {
    return (own(REASONS, reason) ? REASONS[reason] : REASONS.mixed).toLowerCase();
  }

  function liveLabel(live) {
    if (!live || typeof live.label !== 'string') return '';
    return live.label.trim();
  }

  function blockReason(isActive, live) {
    if (isActive) return 'Текущий профиль — переключение не требуется.';
    if (!live) return 'Нет в текущем подключении: профиль остался только в истории.';
    if (live.selectable !== true) return 'Профиль недоступен для переключения.';
    return '';
  }

  function countField(label, value, danger) {
    var wrap = node('div', danger ? 'count count--danger' : 'count');
    wrap.appendChild(node('dt', null, label));
    wrap.appendChild(node('dd', null, value));
    return wrap;
  }

  function actionButton(text, primary, target, resume, blockedReason) {
    var button = node(
      'button',
      primary ? 'button button--primary' : 'button',
      text
    );
    button.type = 'button';
    var blocked = blockedReason !== '' || halted;
    if (blocked) button.setAttribute('data-blocked', '1');
    button.disabled = blocked || busy;
    if (!blocked) {
      button.addEventListener('click', function () {
        submit(target, resume);
      });
    }
    buttons.push(button);
    return button;
  }

  function setBusy(value) {
    busy = value;
    for (var index = 0; index < buttons.length; index += 1) {
      var button = buttons[index];
      button.disabled =
        value || halted || button.getAttribute('data-blocked') === '1';
    }
  }

  function profileCard(card) {
    var number = cardNumber(card);
    var usage = card.usage;
    var live = card.live;
    var active =
      view && isObject(view.data) && typeof view.data.active === 'number'
        ? view.data.active
        : null;
    var isActive = active !== null && active === number;

    var element = node(
      'article',
      isActive ? 'profile profile--active' : 'profile'
    );
    var heading = node('h3', null, 'Профиль #' + number);
    heading.id = 'live-profile-' + number;
    element.setAttribute('aria-labelledby', heading.id);

    var head = node('header', 'profile__head');
    var title = node('div', 'profile__title');
    title.appendChild(heading);
    var label = liveLabel(live);
    if (label !== '') title.appendChild(node('span', 'profile__label', label));
    if (isActive) {
      title.appendChild(node('span', 'badge badge--active', 'Активный'));
    }
    head.appendChild(title);

    var last = node('p', 'profile__last');
    last.appendChild(
      node('span', 'profile__last-label', 'Последнее использование:')
    );
    last.appendChild(
      node(
        'span',
        'profile__last-value',
        usage && typeof usage.lastUsedAt === 'number'
          ? formatDate(usage.lastUsedAt)
          : 'Ещё не использовался'
      )
    );
    head.appendChild(last);
    element.appendChild(head);

    var counts = node('dl', 'counts');
    counts.appendChild(countField('Запросы', usage ? count(usage.requests) : '—', false));
    var errors = usage && typeof usage.errors === 'number' ? usage.errors : null;
    counts.appendChild(
      countField('Ошибки', usage ? count(usage.errors) : '—', errors !== null && errors > 0)
    );
    element.appendChild(counts);

    var reason = blockReason(isActive, live);
    var actions = node('div', 'actions');
    actions.appendChild(actionButton('Переключить', false, number, false, reason));
    if (view && view.recoverable === true) {
      actions.appendChild(
        actionButton('Переключить и продолжить', true, number, true, reason)
      );
    }
    element.appendChild(actions);
    if (reason !== '') element.appendChild(node('p', 'profile__hint', reason));
    return element;
  }

  function clampPage(index, pageCount) {
    if (typeof index !== 'number' || !isFinite(index)) return 0;
    var max = pageCount > 0 ? pageCount - 1 : 0;
    if (index < 0) return 0;
    if (index > max) return max;
    return index;
  }

  function pager(page, pageCount, label, onSelect) {
    var nav = node('nav', 'pager');
    nav.setAttribute('aria-label', label);
    nav.tabIndex = -1;
    var previous = node('button', 'pager__step', 'Назад');
    previous.type = 'button';
    previous.disabled = page <= 0;
    previous.addEventListener('click', function () {
      onSelect(page - 1);
    });
    nav.appendChild(previous);
    nav.appendChild(
      node('span', 'pager__count', 'Страница ' + (page + 1) + ' из ' + pageCount)
    );
    var next = node('button', 'pager__step', 'Вперёд');
    next.type = 'button';
    next.disabled = page >= pageCount - 1;
    next.addEventListener('click', function () {
      onSelect(page + 1);
    });
    nav.appendChild(next);
    return nav;
  }

  function focusPager(hostId) {
    var host = byId(hostId);
    if (!host) return;
    var nav = host.querySelector('.pager');
    if (nav && typeof nav.focus === 'function') nav.focus();
  }

  function renderProfiles() {
    var host = byId('profiles-body');
    if (!host) return;
    clear(host);
    buttons = [];
    var cards = cardList();

    if (cards.length === 0) {
      var empty = node('div', 'empty');
      empty.appendChild(node('p', 'empty__title', 'Профилей пока нет'));
      empty.appendChild(
        node(
          'p',
          'empty__text',
          'Список появится, когда OpenCode сообщит о подключённых профилях.'
        )
      );
      host.appendChild(empty);
      return;
    }

    // Every card is rendered: no profile pagination, so no page state, slice
    // or pager here. The journal below keeps its own ten-row paging.
    var grid = node('div', 'profiles');
    for (var index = 0; index < cards.length; index += 1) {
      grid.appendChild(profileCard(cards[index]));
    }
    host.appendChild(grid);
  }

  function goLogPage(index) {
    logPage = index;
    renderLog();
    focusPager('log-body');
  }

  function pillClass(number) {
    return number === null ? 'pill pill--empty' : 'pill';
  }

  function pillText(number) {
    return number === null ? '—' : '#' + number;
  }

  function profileWord(number) {
    return number === null ? 'не определён' : '#' + number;
  }

  function switchLabel(kind) {
    return own(SWITCH_KINDS, kind) ? SWITCH_KINDS[kind] : SWITCH_KINDS.unknown;
  }

  function switchRow(entry) {
    var item = node('li', 'switch');
    item.appendChild(timeNode(entry.at));
    var kind = node('span', 'switch__kind');
    kind.appendChild(
      node('span', 'badge badge--' + entry.change, switchLabel(entry.change))
    );
    item.appendChild(kind);
    item.appendChild(
      node(
        'span',
        'sr-only',
        'профиль ' + profileWord(entry.from) + ' → профиль ' + profileWord(entry.to)
      )
    );
    var route = node('span', 'switch__route');
    route.setAttribute('aria-hidden', 'true');
    route.appendChild(node('span', pillClass(entry.from), pillText(entry.from)));
    route.appendChild(node('span', 'switch__arrow', '→'));
    route.appendChild(node('span', pillClass(entry.to), pillText(entry.to)));
    item.appendChild(route);
    return item;
  }

  function errorRow(entry) {
    var cause = own(CAUSES, entry.cause)
      ? CAUSES[entry.cause]
      : CAUSES.unknown;
    var outcome = own(OUTCOMES, entry.outcome)
      ? OUTCOMES[entry.outcome]
      : OUTCOMES.observed;

    var item = node('li', 'switch switch--log');
    item.appendChild(timeNode(entry.at));
    var kind = node('span', 'switch__kind');
    kind.appendChild(node('span', 'badge badge--' + cause[1], cause[0]));
    item.appendChild(kind);

    var detail = node('span', 'switch__detail');
    if (entry.profile === null) {
      detail.appendChild(node('span', 'sr-only', 'профиль не определён'));
      var placeholder = node('span', 'pill pill--empty', '—');
      placeholder.setAttribute('aria-hidden', 'true');
      detail.appendChild(placeholder);
    } else {
      detail.appendChild(node('span', 'pill', '#' + entry.profile));
    }
    var labels = [];
    for (var index = 0; index < entry.sources.length; index += 1) {
      if (own(SOURCES, entry.sources[index])) {
        labels.push(SOURCES[entry.sources[index]]);
      }
    }
    if (labels.length > 0) {
      detail.appendChild(
        node('span', 'switch__sources', 'Источники: ' + labels.join(', '))
      );
    }
    item.appendChild(detail);

    var outcomeWrap = node('span', 'switch__outcome');
    outcomeWrap.appendChild(node('span', 'sr-only', 'Исход: '));
    outcomeWrap.appendChild(
      node('span', 'badge badge--' + outcome[1], outcome[0])
    );
    item.appendChild(outcomeWrap);
    return item;
  }

  function exhaustedRow(entry) {
    var item = node('li', 'switch switch--log switch--alert');
    item.appendChild(timeNode(entry.at));
    var kind = node('span', 'switch__kind');
    kind.appendChild(
      node('span', 'badge badge--danger', 'Все профили исчерпаны')
    );
    item.appendChild(kind);
    var detail = node('span', 'switch__detail');
    detail.appendChild(
      node('span', 'switch__sources', 'Причина: ' + reasonLabel(entry.reason))
    );
    detail.appendChild(
      node('span', 'switch__sources', 'Затронуто профилей: ' + entry.profiles)
    );
    item.appendChild(detail);
    var outcomeWrap = node('span', 'switch__outcome');
    outcomeWrap.appendChild(
      node('span', 'badge badge--danger', 'Ротация остановлена')
    );
    item.appendChild(outcomeWrap);
    return item;
  }

  function renderLog() {
    var host = byId('log-body');
    if (!host) return;
    clear(host);
    var pageCount = Math.max(1, Math.ceil(entries.length / LOG_PAGE_SIZE));
    logPage = clampPage(logPage, pageCount);

    if (entries.length === 0) {
      var empty = node('div', 'empty');
      empty.appendChild(node('p', 'empty__title', 'Событий пока нет'));
      empty.appendChild(
        node(
          'p',
          'empty__text',
          'Здесь появятся переключения, ошибки и оповещения об исчерпании профилей.'
        )
      );
      host.appendChild(empty);
      return;
    }

    var start = logPage * LOG_PAGE_SIZE;
    var visible = entries.slice(start, start + LOG_PAGE_SIZE);
    var panel = node('div', 'switch-panel');
    var list = node('ol', 'switch-list');
    for (var index = 0; index < visible.length; index += 1) {
      var entry = visible[index];
      if (entry.entry === 'switch') list.appendChild(switchRow(entry));
      else if (entry.entry === 'exhausted') list.appendChild(exhaustedRow(entry));
      else list.appendChild(errorRow(entry));
    }
    panel.appendChild(list);
    host.appendChild(panel);
    if (pageCount > 1) {
      host.appendChild(pager(logPage, pageCount, 'Страницы журнала', goLogPage));
    }
  }

  function switchMessage(payload, resume) {
    var outcome = isObject(payload) && typeof payload.outcome === 'string'
      ? payload.outcome
      : '';
    var recovery = isObject(payload) && typeof payload.recovery === 'string'
      ? payload.recovery
      : '';
    if (outcome === 'activated') {
      if (recovery === 'scheduled') {
        return 'Профиль переключён. Продолжение запланировано.';
      }
      if (recovery === 'ineligible') {
        return resume
          ? 'Профиль переключён, но продолжение не запланировано: подходящий прерванный ход не найден.'
          : 'Профиль переключён.';
      }
      return 'Профиль переключён.';
    }
    if (outcome === 'already-active') {
      return 'Профиль уже активен: переключение не потребовалось.';
    }
    if (outcome === 'stale') {
      return 'Состояние изменилось до обработки запроса: профиль не переключён. Данные обновлены — выберите профиль ещё раз.';
    }
    if (outcome === 'busy') {
      return 'Другое переключение ещё выполняется: запрос не применён. Повторите через пару секунд.';
    }
    if (outcome === 'unavailable') {
      return 'Переключение недоступно: список профилей прочитать не удалось. Проверьте панель и повторите.';
    }
    if (outcome === 'failed') {
      return 'Переключение не удалось: профиль не активирован. Причина — в журнале событий.';
    }
    return 'Запрос отправлен. Итог смотрите в журнале событий.';
  }

  function submit(target, resume) {
    if (busy || halted || session === '' || view === null) return;
    if (typeof target !== 'number' || !isFinite(target)) return;

    var body = { target: target, revision: view.revision, resume: resume === true };
    var keys = Object.keys(body);
    var exact = keys.length === SWITCH_KEYS.length;
    for (var index = 0; exact && index < SWITCH_KEYS.length; index += 1) {
      exact = keys[index] === SWITCH_KEYS[index];
    }
    if (!exact) {
      setNotice('Запрос переключения не сформирован: неожиданный набор полей.');
      return;
    }

    setBusy(true);
    setNotice(
      resume ? 'Переключение с продолжением…' : 'Переключение…'
    );

    post(ROUTES.switching, body, session)
      .then(function (reply) {
        setBusy(false);
        if (halted) return;
        if (reply.status === 401 || reply.status === 403) {
          haltInactiveSession();
          return;
        }
        renewIdle();
        var payload = pick(reply.data, REPLY_KEYS);
        if (isObject(payload) && typeof payload.outcome === 'string') {
          holdNotice(switchMessage(payload, resume));
          refresh(true);
          return;
        }
        if (reply.status === 409) {
          setNotice(
            'Состояние изменилось во время запроса. Данные обновлены — выберите профиль ещё раз.'
          );
          refresh(true);
          return;
        }
        if (!reply.ok) {
          setNotice(
            'Переключение не выполнено: сервер ответил ошибкой ' +
              reply.status +
              '. Повтор произойдёт при следующем выборе.'
          );
          refresh(true);
          return;
        }
        setNotice('Запрос отправлен. Итог смотрите в журнале событий.');
        refresh(true);
      })
      .catch(function () {
        setBusy(false);
        if (halted) return;
        if (idleExpired()) {
          expireSession();
          return;
        }
        setNotice(
          'Ответ не получен: переключение не подтверждено. Проверьте журнал через 2 секунды.'
        );
      });
  }

  function start(capability) {
    if (capability === '') {
      setStatus('Нет ключа запуска', 'error');
      setNotice(
        'Панель открыта без ключа запуска. Откройте приватный файл запуска dashboard-launch.html из папки OpenCodeRotation — без ключа данные не запрашиваются.'
      );
      return;
    }
    setStatus('Подключение…', 'wait');
    post(ROUTES.bootstrap, {}, capability)
      .then(function (reply) {
        if (reply.status === 401 || reply.status === 403) {
          setStatus('Ключ отклонён', 'error');
          setNotice(
            'Ключ запуска отклонён или уже использован. Откройте приватный файл запуска dashboard-launch.html из папки OpenCodeRotation заново и повторите.'
          );
          return;
        }
        if (
          !reply.ok ||
          !isObject(reply.data) ||
          typeof reply.data.token !== 'string' ||
          reply.data.token === ''
        ) {
          setStatus('Сервер недоступен', 'error');
          setNotice(
            'Сервер не выдал сессию. Откройте приватный файл запуска dashboard-launch.html заново и повторите.'
          );
          return;
        }
        session = reply.data.token;
        renewIdle();
        setStatus('Подключено', 'ok');
        refresh();
      })
      .catch(function () {
        setStatus('Нет связи', 'error');
        setNotice(
          'Локальный сервер не ответил. Проверьте, что панель управления включена, откройте приватный файл запуска dashboard-launch.html заново и повторите. После 15 минут бездействия сервер прекращает приём запросов — в этом случае включите панель заново перезагрузкой плагина и возьмите новый файл запуска.'
        );
      });
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  start(takeLaunch());
})();
  </script>
</body>
</html>`
}