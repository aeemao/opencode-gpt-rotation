/**
 * Self-contained bilingual dashboard for opencode-gpt-rotation usage.
 *
 * Pure presentation: every interpolated value is a validated number, a bounded
 * enum member mapped to a fixed label in the rendered language, or that label
 * itself. No scripts, remote resources, credentials or connection labels are
 * emitted, and pagination is plain fragment navigation so the page stays
 * scriptless.
 *
 * English renders `usage.html` and Russian renders `usage.ru.html`. The two are
 * siblings: each links the other only when the sibling copy exists, and the
 * switch is report-only — it reloads a static file and never writes the shared
 * preference, which belongs to the live control panel.
 *
 * The page reloads itself locally every 10 seconds via meta refresh.
 */
import type { Language } from './preferences.ts'
import type {
  ErrorEntry,
  ExhaustionEntry,
  HistoryEntry,
} from './dashboard-history.ts'
import type { DashboardData } from './usage.ts'

export type DashboardOptions = {
  history?: readonly HistoryEntry[]
  liveAvailable?: boolean
  /** Output language; English by default, so `usage.html` stays canonical. */
  language?: Language
  /** Whether the Russian sibling `usage.ru.html` was published. */
  alternateAvailable?: boolean
}

type TokenCounts = {
  input: number | null
  output: number | null
  reasoning: number | null
  cacheRead: number | null
  cacheWrite: number | null
}

type TimeValue =
  | { state: 'valid'; at: number }
  | { state: 'empty' }
  | { state: 'invalid' }

type ProfileView = {
  number: number
  requests: number | null
  errors: number | null
  withTokens: number | null
  tokens: TokenCounts
  lastUsed: TimeValue
}

type SwitchKind = 'manual' | 'auto' | 'unknown'

type SwitchView = {
  at: number
  from: number | null
  to: number | null
  kind: SwitchKind
  order: number
}

const MAX_TIMESTAMP = 253_402_300_799_999

const LOG_PAGE_SIZE = 10
const MAX_SOURCES_PER_ENTRY = 5

/** Closed failure causes, taken from the shared history entry contract. */
type ErrorCause = ErrorEntry['cause']
type ErrorSource = ErrorEntry['sources'][number]
type ErrorOutcome = ErrorEntry['disposition']
type ExhaustionReason = ExhaustionEntry['reason']

type BadgeTone = 'ok' | 'warn' | 'danger' | 'unknown'

type SwitchLogEntry = {
  entry: 'switch'
  at: number
  from: number | null
  to: number | null
  change: SwitchKind
}

type ErrorLogEntry = {
  entry: 'error'
  at: number
  profile: number | null
  cause: ErrorCause
  sources: readonly ErrorSource[]
  outcome: ErrorOutcome
}

type ExhaustionLogEntry = {
  entry: 'exhausted'
  at: number
  profiles: number
  reason: ExhaustionReason
}

type LogEntry = SwitchLogEntry | ErrorLogEntry | ExhaustionLogEntry

const CAUSE_TONES: Readonly<Record<ErrorCause, BadgeTone>> = {
  quota: 'warn',
  'workspace-quota': 'warn',
  'account-needs-auth': 'warn',
  'account-invalid-user': 'warn',
  'account-invalid-context': 'warn',
  'region-restricted': 'danger',
  forbidden: 'danger',
  transport: 'unknown',
  timeout: 'unknown',
  'rate-limit': 'unknown',
  'provider-error': 'unknown',
  'auth-unconfirmed': 'unknown',
  'invalid-error': 'unknown',
  unknown: 'unknown',
}

const SOURCE_LABELS: Readonly<Record<ErrorSource, string>> = {
  step: 'шаг',
  execution: 'выполнение',
  tool: 'инструмент',
  compaction: 'уплотнение',
  retry: 'повтор',
}

const OUTCOME_LABELS: Readonly<Record<ErrorOutcome, string>> = {
  observed: 'Наблюдение',
  stopped: 'Ротация остановлена',
  suppressed: 'Подавлено',
  switched: 'Переключено',
  'activation-failed': 'Активация не удалась',
}

const OUTCOME_TONES: Readonly<Record<ErrorOutcome, BadgeTone>> = {
  observed: 'unknown',
  stopped: 'danger',
  suppressed: 'unknown',
  switched: 'ok',
  'activation-failed': 'danger',
}

const TOKEN_KEYS: readonly (keyof TokenCounts)[] = [
  'input',
  'output',
  'reasoning',
  'cacheRead',
  'cacheWrite',
]

/** The static copy carries both file names, so the pair never drifts apart. */
const LANGUAGE_FILES: Readonly<Record<Language, string>> = {
  en: 'usage.html',
  ru: 'usage.ru.html',
}

const LANGUAGE_LABELS: Readonly<Record<Language, string>> = {
  en: 'English',
  ru: 'Русский',
}

/**
 * Label sets. Every map is typed `Record<Union, string>`, so a new enum member
 * fails to compile here instead of falling out of a page. The English maps are
 * also the canonical closed sets that validate untrusted history input, which
 * keeps validation independent of the language being rendered.
 */
type LabelSets = {
  switch: Readonly<Record<SwitchKind, string>>
  cause: Readonly<Record<ErrorCause, string>>
  source: Readonly<Record<ErrorSource, string>>
  outcome: Readonly<Record<ErrorOutcome, string>>
  exhaustion: Readonly<Record<ExhaustionReason, string>>
  token: Readonly<Record<keyof TokenCounts, string>>
}

type DateStyle = 'dotted' | 'iso'

type LanguageStrings = LabelSets & {
  /** Value of the document `lang` attribute. */
  htmlLang: Language
  dateStyle: DateStyle
  title: string
  eyebrow: string
  heading: string
  lede: string
  live: string
  navLabel: string
  navSummary: string
  navProfiles: string
  navLog: string
  launch: string
  languageLabel: string
  languageReportOnly: string
  languageReportOnlyUnavailable: string
  summaryLabel: string
  statActive: string
  statProfiles: string
  statSwitches: string
  statUnattributed: string
  hintNoActive: string
  hintCurrent: string
  hintMissing: string
  hintSnapshot: string
  hintHistory: string
  hintUnattributed: string
  activeUnknown: string
  timelineSince: string
  timelineUpdated: string
  noData: string
  profilesTitle: string
  profilesNote: string
  logTitle: string
  logNote: string
  emptyProfilesTitle: string
  emptyProfilesText: string
  emptyLogTitle: string
  emptyLogText: string
  coverageLabel: string
  coverageUnavailable: string
  coverageZero: string
  coverageZeroNote: string
  coverageComplete: string
  coverageOf: (covered: number, total: number) => string
  coverageMissing: (missing: number) => string
  coverageAria: (covered: number, total: number) => string
  tokensTitle: string
  tokensNone: string
  tokensAbsent: string
  tokensPartial: string
  profileHeading: (number: number) => string
  profileActive: string
  profileLastUsed: string
  profileNever: string
  profileRequests: string
  profileErrors: string
  profileAriaUnknown: string
  profileAria: (number: number) => string
  sources: (sources: string) => string
  outcomeLabel: string
  exhaustedAll: string
  exhaustedReason: (reason: string) => string
  exhaustedAffected: (profiles: number) => string
  rotationStopped: string
  alertBody: (date: string, reason: string, profiles: number) => string
  pageCaption: (page: number, total: number) => string
  pageAria: (page: number, total: number) => string
  pageLabel: string
  pageOf: (total: number) => string
  logPagerLabel: string
  footerDisclaimer: string
  footerNote: string
  footerLive: string
}

/**
 * All page copy. Counters, dates and enum labels are interpolated from
 * validated values only, so no user data reaches the markup and the two
 * documents stay byte-stable for a given input.
 */
const STRINGS: Readonly<Record<Language, LanguageStrings>> = {
  en: {
    htmlLang: 'en',
    dateStyle: 'iso',
    title: 'opencode-gpt-rotation — usage and switches',
    eyebrow: 'Profile rotation',
    heading: 'Usage and switches',
    lede: 'A compact per-profile summary: requests, errors, tokens and the history of active-profile changes.',
    live: 'Auto-refresh every 10 s',
    navLabel: 'Dashboard sections',
    navSummary: 'Statistics',
    navProfiles: 'Profiles',
    navLog: 'Journal',
    launch: 'Open the control panel',
    languageLabel: 'Language',
    languageReportOnly:
      'The language links switch only this static report. The shared language is set in the control panel and applies to every view.',
    languageReportOnlyUnavailable:
      'The language links switch only this static report. The shared language is set in the control panel, which is unavailable right now.',
    summaryLabel: 'Key metrics',
    statActive: 'Active profile',
    statProfiles: 'Profiles',
    statSwitches: 'Switches',
    statUnattributed: 'Outside profiles',
    hintNoActive: 'No active-profile data',
    hintCurrent: 'Current profile',
    hintMissing: 'Not in the profile list',
    hintSnapshot: 'In the current snapshot',
    hintHistory: 'In the history',
    hintUnattributed: 'Not attributed to a profile',
    activeUnknown: 'Not set',
    timelineSince: 'Tracked since',
    timelineUpdated: 'Updated',
    noData: 'No data',
    profilesTitle: 'Profiles',
    profilesNote: 'Requests, errors and token coverage',
    logTitle: 'Event journal',
    logNote: 'Switches, errors and alerts — newest first',
    emptyProfilesTitle: 'No profiles yet',
    emptyProfilesText:
      'The summary appears once OpenCode events are attributed to OpenAI OAuth profiles.',
    emptyLogTitle: 'No events yet',
    emptyLogText: 'Switches, errors and exhaustion alerts appear here.',
    coverageLabel: 'Token coverage',
    coverageUnavailable: 'Not enough data to estimate coverage.',
    coverageZero: '0 of 0',
    coverageZeroNote: 'No requests yet — token coverage is undefined.',
    coverageComplete: 'Every request carries token data.',
    coverageOf: (covered, total) => `${covered} of ${total}`,
    coverageMissing: (missing) => `Requests without token data: ${missing}.`,
    coverageAria: (covered, total) =>
      `Token data recorded for ${covered} of ${total} requests`,
    tokensTitle: 'Tokens',
    tokensNone: 'No token data yet: no request carries an estimate.',
    tokensAbsent: 'No token data.',
    tokensPartial: 'Some token data is unavailable.',
    profileHeading: (number) => `Profile #${number}`,
    profileActive: 'Active',
    profileLastUsed: 'Last used:',
    profileNever: 'Never used',
    profileRequests: 'Requests',
    profileErrors: 'Errors',
    profileAriaUnknown: 'profile not identified',
    profileAria: (number) => `profile #${number}`,
    sources: (sources) => `Sources: ${sources}`,
    outcomeLabel: 'Outcome: ',
    exhaustedAll: 'All profiles exhausted',
    exhaustedReason: (reason) => `Reason: ${reason}`,
    exhaustedAffected: (profiles) => `Profiles affected: ${profiles}`,
    rotationStopped: 'Rotation stopped',
    alertBody: (date, reason, profiles) =>
      `Last event: ${date}. Reason: ${reason}. Profiles affected: ${profiles}. Switching stays unavailable until at least one profile recovers.`,
    pageCaption: (page, total) => `Page ${page} of ${total}`,
    pageAria: (page, total) => `Page ${page} of ${total}`,
    pageLabel: 'Page',
    pageOf: (total) => `of ${total}`,
    logPagerLabel: 'Journal pages',
    footerDisclaimer: 'Estimated from OpenCode events, not billing data.',
    footerNote:
      'This page is local: no JavaScript and no external resources. It refreshes every 10 seconds and dates use local time.',
    footerLive: ' The link above opens the control panel on this computer.',
    switch: {
      manual: 'Manual',
      auto: 'Automatic — failure',
      unknown: 'Source not identified',
    },
    cause: {
      quota: 'ChatGPT limit',
      'workspace-quota': 'Workspace limit',
      'account-needs-auth': 'Account sign-in required',
      'account-invalid-user': 'Invalid user',
      'account-invalid-context': 'Invalid sign-in context',
      'region-restricted': 'Country or region restriction',
      forbidden: 'Access denied (403)',
      transport: 'Network failure',
      timeout: 'Timeout',
      'rate-limit': 'Generic rate limit (429)',
      'provider-error': 'Provider error',
      'auth-unconfirmed': 'Unconfirmed sign-in',
      'invalid-error': 'Malformed error in response',
      unknown: 'Unknown cause',
    },
    source: {
      step: 'step',
      execution: 'execution',
      tool: 'tool',
      compaction: 'compaction',
      retry: 'retry',
    },
    outcome: {
      observed: 'Observed',
      stopped: 'Rotation stopped',
      suppressed: 'Suppressed',
      switched: 'Switched',
      'activation-failed': 'Activation failed',
    },
    exhaustion: {
      quota: 'profile limits',
      account: 'account unavailability',
      mixed: 'limits and accounts',
    },
    token: {
      input: 'Input',
      output: 'Output',
      reasoning: 'Reasoning',
      cacheRead: 'Cache read',
      cacheWrite: 'Cache write',
    },
  },
  ru: {
    htmlLang: 'ru',
    dateStyle: 'dotted',
    title: 'opencode-gpt-rotation — расход и переключения',
    eyebrow: 'Ротация профилей',
    heading: 'Расход и переключения',
    lede: 'Компактная сводка по профилям: запросы, ошибки, токены и история смены активного профиля.',
    live: 'Автообновление каждые 10 с',
    navLabel: 'Разделы панели',
    navSummary: 'Статистика',
    navProfiles: 'Профили',
    navLog: 'Журнал',
    launch: 'Открыть панель управления',
    languageLabel: 'Язык',
    languageReportOnly:
      'Ссылки языка переключают только этот статический отчёт. Общий язык задаётся в панели управления и действует во всех представлениях.',
    languageReportOnlyUnavailable:
      'Ссылки языка переключают только этот статический отчёт. Общий язык задаётся в панели управления, которая сейчас недоступна.',
    summaryLabel: 'Ключевые показатели',
    statActive: 'Активный профиль',
    statProfiles: 'Профилей',
    statSwitches: 'Переключений',
    statUnattributed: 'Вне профилей',
    hintNoActive: 'Нет данных об активном профиле',
    hintCurrent: 'Текущий профиль',
    hintMissing: 'В списке профилей не найден',
    hintSnapshot: 'В текущей сводке',
    hintHistory: 'В истории',
    hintUnattributed: 'Не отнесено к профилю',
    activeUnknown: 'Не определён',
    timelineSince: 'Учёт с',
    timelineUpdated: 'Обновлено',
    noData: 'Нет данных',
    profilesTitle: 'Профили',
    profilesNote: 'Запросы, ошибки и покрытие токенов',
    logTitle: 'Журнал событий',
    logNote: 'Переключения, ошибки и оповещения — сначала новые',
    emptyProfilesTitle: 'Профилей пока нет',
    emptyProfilesText:
      'Сводка появится, когда события OpenCode будут привязаны к профилям OpenAI OAuth.',
    emptyLogTitle: 'Событий пока нет',
    emptyLogText:
      'Здесь появятся переключения, ошибки и оповещения об исчерпании профилей.',
    coverageLabel: 'Покрытие токенов',
    coverageUnavailable: 'Недостаточно данных для оценки покрытия.',
    coverageZero: '0 из 0',
    coverageZeroNote: 'Запросов пока нет — покрытие токенов не определено.',
    coverageComplete: 'Данные о токенах есть для всех запросов.',
    coverageOf: (covered, total) => `${covered} из ${total}`,
    coverageMissing: (missing) => `Без данных о токенах: ${missing}.`,
    coverageAria: (covered, total) =>
      `Токены учтены по ${covered} из ${total} запросов`,
    tokensTitle: 'Токены',
    tokensNone:
      'Данных о токенах пока нет: ни один запрос не содержит оценок.',
    tokensAbsent: 'Данных о токенах нет.',
    tokensPartial: 'Часть данных о токенах недоступна.',
    profileHeading: (number) => `Профиль #${number}`,
    profileActive: 'Активный',
    profileLastUsed: 'Последнее использование:',
    profileNever: 'Ещё не использовался',
    profileRequests: 'Запросы',
    profileErrors: 'Ошибки',
    profileAriaUnknown: 'профиль не определён',
    profileAria: (number) => `профиль #${number}`,
    sources: (sources) => `Источники: ${sources}`,
    outcomeLabel: 'Исход: ',
    exhaustedAll: 'Все профили исчерпаны',
    exhaustedReason: (reason) => `Причина: ${reason}`,
    exhaustedAffected: (profiles) => `Затронуто профилей: ${profiles}`,
    rotationStopped: 'Ротация остановлена',
    alertBody: (date, reason, profiles) =>
      `Последнее событие: ${date}. Причина: ${reason}. Затронуто профилей: ${profiles}. Пока хотя бы один профиль не восстановится, переключение невозможно.`,
    pageCaption: (page, total) => `Страница ${page} из ${total}`,
    pageAria: (page, total) => `Страница ${page} из ${total}`,
    pageLabel: 'Страница',
    pageOf: (total) => `из ${total}`,
    logPagerLabel: 'Страницы журнала',
    footerDisclaimer: 'Оценка по событиям OpenCode, не данные биллинга.',
    footerNote:
      'Страница локальная: без JavaScript и внешних ресурсов. Обновляется каждые 10 секунд, даты — по местному времени.',
    footerLive: ' Ссылка выше открывает панель управления на этом компьютере.',
    switch: {
      manual: 'Вручную',
      auto: 'Автоматически — сбой',
      unknown: 'Источник не определён',
    },
    cause: {
      quota: 'Лимит ChatGPT',
      'workspace-quota': 'Лимит рабочего пространства',
      'account-needs-auth': 'Требуется вход в аккаунт',
      'account-invalid-user': 'Недопустимый пользователь',
      'account-invalid-context': 'Недопустимый контекст входа',
      'region-restricted': 'Ограничение по стране или региону',
      forbidden: 'Доступ запрещён (403)',
      transport: 'Сетевой сбой',
      timeout: 'Тайм-аут',
      'rate-limit': 'Общий лимит запросов (429)',
      'provider-error': 'Ошибка провайдера',
      'auth-unconfirmed': 'Вход без подтверждения',
      'invalid-error': 'Некорректная ошибка в ответе',
      unknown: 'Неизвестная причина',
    },
    source: {
      step: 'шаг',
      execution: 'выполнение',
      tool: 'инструмент',
      compaction: 'уплотнение',
      retry: 'повтор',
    },
    outcome: {
      observed: 'Наблюдение',
      stopped: 'Ротация остановлена',
      suppressed: 'Подавлено',
      switched: 'Переключено',
      'activation-failed': 'Активация не удалась',
    },
    exhaustion: {
      quota: 'лимиты профилей',
      account: 'недоступность аккаунтов',
      mixed: 'лимиты и аккаунты',
    },
    token: {
      input: 'Вход',
      output: 'Выход',
      reasoning: 'Рассуждения',
      cacheRead: 'Кэш: чтение',
      cacheWrite: 'Кэш: запись',
    },
  },
}

/** Unknown or absent input falls back to English, the canonical document. */
function resolveLanguage(value: unknown): Language {
  return value === 'ru' ? 'ru' : 'en'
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
  gap: 12px 24px;
  margin-bottom: 18px;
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
  position: absolute;
  inset: 0;
  background: var(--text);
  clip-path: polygon(0 42.424%, 30% 42.424%, 30% 21.212%, 76.667% 21.212%, 76.667% 36.364%, 46.667% 36.364%, 46.667% 57.576%, 16.667% 57.576%, 16.667% 84.848%, 86.667% 84.848%, 86.667% 100%, 0 100%);
}
.brand-mark::after {
  background: var(--brand-accent);
  clip-path: polygon(13.333% 0, 30% 0, 30% 15.152%, 13.333% 15.152%);
}
.eyebrow {
  margin-bottom: 6px;
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.09em;
  text-transform: uppercase;
  color: var(--accent-strong);
}
.dashboard-nav {
  display: flex;
  flex-basis: 100%;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  padding: 7px 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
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
/*
 * The language switch is a segmented control inside the same navigation block.
 * The current document is marked by an aria-current attribute, which is also the
 * visual state, so the control needs no extra class or script.
 */
.dashboard-nav__lang {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}
.dashboard-nav__lang-link {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 2px;
  color: var(--muted);
  font-size: 0.74rem;
  font-weight: 700;
  line-height: 1.3;
  text-decoration: none;
}
.dashboard-nav__lang-link:hover {
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.dashboard-nav__lang-link:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 1px;
}
.dashboard-nav__lang-link[aria-current="page"] {
  background: var(--accent-soft);
  color: var(--accent-strong);
  box-shadow: inset 0 0 0 1px var(--accent-line);
}
.dashboard-nav .launch { margin-left: auto; }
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
  padding: 6px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--muted);
  font-size: 0.8rem;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  box-shadow: var(--shadow);
}
.live__dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 0 4px var(--ok-soft);
}
.summary {
  display: grid;
  grid-template-columns: minmax(0, 1.5fr) repeat(3, minmax(0, 1fr));
  gap: 10px;
  scroll-margin-top: 14px;
}
.stat {
  min-width: 0;
  padding: 12px 13px 11px;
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
.stat__value--text {
  font-size: clamp(1.15rem, 1.8vw, 1.4rem);
  letter-spacing: -0.01em;
}
.stat__hint {
  display: block;
  margin-top: 3px;
  color: var(--faint);
  font-size: 0.78rem;
  line-height: 1.4;
}
.timeline {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 24px;
  margin-top: 12px;
  padding: 10px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--muted);
  font-size: 0.82rem;
}
.timeline__item {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 7px;
  min-width: 0;
}
.timeline__label { font-weight: 600; color: var(--muted); }
.timeline__value {
  color: var(--text);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.section { margin-top: 24px; scroll-margin-top: 14px; }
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
  padding: 13px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow);
}
.profile--active {
  border-color: var(--accent);
  background: linear-gradient(180deg, var(--accent-soft), var(--surface) 60%);
  box-shadow: inset 0 0 0 1px var(--accent);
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
.badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  font-size: 0.72rem;
  font-weight: 700;
  line-height: 1.35;
  white-space: nowrap;
}
.badge--active {
  color: var(--accent-strong);
  background: var(--accent-soft);
  border-color: var(--accent-line);
}
.badge--active::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 1px;
  background: currentColor;
}
.badge--manual {
  color: var(--accent-strong);
  background: var(--accent-soft);
  border-color: var(--accent-line);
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
.counts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-top: 13px;
}
.count {
  min-width: 0;
  padding: 8px 10px 9px;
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
.coverage {
  margin-top: 10px;
  padding: 10px 11px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}
.coverage__row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 2px 10px;
}
.coverage__label {
  color: var(--muted);
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.045em;
  line-height: 1.35;
  text-transform: uppercase;
}
.coverage__value {
  color: var(--text);
  font-size: 0.82rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.coverage progress {
  display: block;
  width: 100%;
  height: 7px;
  margin-top: 7px;
  border: 0;
  border-radius: 2px;
  background: var(--surface-3);
  color: var(--accent);
  accent-color: var(--accent);
  overflow: hidden;
  appearance: none;
  -webkit-appearance: none;
}
.coverage progress::-webkit-progress-bar {
  border-radius: 2px;
  background: var(--surface-3);
}
.coverage progress::-webkit-progress-value {
  border-radius: 2px;
  background: var(--accent);
}
.coverage progress::-moz-progress-bar {
  border-radius: 2px;
  background: var(--accent);
}
.coverage__note {
  margin-top: 6px;
  color: var(--muted);
  font-size: 0.78rem;
  line-height: 1.4;
}
.coverage__note--warn { color: var(--warn); }
.coverage__note--ok { color: var(--ok); }
.tokens { margin-top: 12px; }
.tokens__title {
  color: var(--muted);
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.045em;
  line-height: 1.35;
  text-transform: uppercase;
}
.tokens__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(88px, 1fr));
  gap: 6px;
  margin-top: 6px;
}
.token {
  min-width: 0;
  padding: 7px 9px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
}
.token dt {
  color: var(--muted);
  font-size: 0.7rem;
  font-weight: 600;
  line-height: 1.3;
}
.token dd {
  margin-top: 1px;
  font-size: 0.98rem;
  font-weight: 700;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.tokens__note {
  margin-top: 6px;
  color: var(--muted);
  font-size: 0.78rem;
  line-height: 1.4;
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
.frags { position: relative; }
.frag { display: none; }
.frag--default { display: block; }
.frag:target { display: block; }
.frags:has(.frag:target) .frag--default:not(:target) { display: none; }
.frag__caption {
  margin-bottom: 8px;
  color: var(--faint);
  font-size: 0.76rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}
.pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 9px;
  margin-top: 12px;
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--muted);
  font-size: 0.8rem;
  font-weight: 600;
}
.pager__link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 30px;
  padding: 3px 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  text-decoration: none;
}
.pager__link:hover {
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent-strong);
}
a:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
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
.switch--log { align-items: baseline; }
.switch--alert {
  background: var(--danger-soft);
  box-shadow: inset 3px 0 0 var(--danger);
}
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
.hero__meta {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
}
.launch {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 12px;
  border: 1px solid var(--brand-ink);
  border-radius: var(--radius-sm);
  background: var(--accent);
  color: var(--brand-ink);
  font-size: 0.8rem;
  font-weight: 800;
  line-height: 1.2;
  text-decoration: none;
  box-shadow: var(--shadow);
}
.launch:hover {
  border-color: var(--accent-strong);
  background: var(--accent-strong);
  color: var(--bg);
}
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
@media (max-width: 760px) {
  .summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat--active, .stat:last-child { grid-column: 1 / -1; }
}
@media (max-width: 520px) {
  .hero { margin-bottom: 16px; }
  .dashboard-nav { gap: 6px; padding: 7px 8px; }
  .dashboard-nav__link { flex: 1 1 auto; justify-content: center; }
  .dashboard-nav__lang { flex: 1 1 auto; justify-content: center; }
  .dashboard-nav__lang-link { flex: 1 1 auto; justify-content: center; }
  .dashboard-nav .launch { flex-basis: 100%; justify-content: center; margin-left: 0; }
  .section { margin-top: 22px; }
  .stat { padding: 13px 13px 12px; }
  .profile { padding: 14px; }
  .tokens__grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .token:last-child { grid-column: 1 / -1; }
  .switch { padding: 11px 13px; }
  .switch__route { flex-basis: 100%; margin-left: 0; }
  .switch__detail { flex-basis: 100%; }
  .switch__outcome { flex-basis: 100%; margin-left: 0; }
  .pager { font-size: 0.78rem; }
}
`

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : null
}

function asPositiveInteger(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0
    ? value
    : null
}

function asTimestamp(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_TIMESTAMP
  ) {
    return null
  }
  return Number.isNaN(new Date(value).getTime()) ? null : value
}

function readTime(value: unknown): TimeValue {
  if (value === null || value === undefined) return { state: 'empty' }
  const at = asTimestamp(value)
  return at === null ? { state: 'invalid' } : { state: 'valid', at }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * Dates are built explicitly instead of through `toLocaleString`, so a render
 * is identical on every machine: `dd.mm.yyyy` in Russian, ISO `yyyy-mm-dd` in
 * English, both followed by a 24-hour clock in local time.
 */
function formatDate(at: number, style: DateStyle): string {
  const date = new Date(at)
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(
    date.getSeconds(),
  )}`
  const year = String(date.getFullYear()).padStart(4, '0')
  if (style === 'iso') {
    return `${year}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}, ${clock}`
  }
  return `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)}.${year}, ${clock}`
}

function timeMarkup(
  time: TimeValue,
  emptyLabel: string,
  copy: LanguageStrings,
): string {
  if (time.state === 'valid') {
    return `<time datetime="${new Date(time.at).toISOString()}">${formatDate(
      time.at,
      copy.dateStyle,
    )}</time>`
  }
  return time.state === 'empty' ? emptyLabel : copy.noData
}

function formatCount(value: number | null): string {
  return value === null ? '—' : String(value)
}

function normalizeProfile(raw: unknown): ProfileView | null {
  if (!isRecord(raw)) return null
  const number = asPositiveInteger(raw.number)
  if (number === null) return null
  const tokens = isRecord(raw.tokens) ? raw.tokens : {}

  return {
    number,
    requests: asNonNegativeInteger(raw.requests),
    errors: asNonNegativeInteger(raw.errors),
    withTokens: asNonNegativeInteger(raw.withTokens),
    tokens: {
      input: asNonNegativeInteger(tokens.input),
      output: asNonNegativeInteger(tokens.output),
      reasoning: asNonNegativeInteger(tokens.reasoning),
      cacheRead: asNonNegativeInteger(tokens.cacheRead),
      cacheWrite: asNonNegativeInteger(tokens.cacheWrite),
    },
    lastUsed: readTime(raw.lastUsedAt),
  }
}

function normalizeSwitch(raw: unknown, order: number): SwitchView | null {
  if (!isRecord(raw)) return null
  const at = asTimestamp(raw.at)
  if (at === null) return null

  const kind: SwitchKind =
    raw.kind === 'manual' || raw.kind === 'auto' || raw.kind === 'unknown'
      ? raw.kind
      : 'unknown'

  return {
    at,
    from: asPositiveInteger(raw.from),
    to: asPositiveInteger(raw.to),
    kind,
    order,
  }
}

function renderCoverage(profile: ProfileView, copy: LanguageStrings): string {
  const { requests, withTokens } = profile

  if (requests === null || withTokens === null) {
    return `<div class="coverage">
      <div class="coverage__row">
        <span class="coverage__label">${copy.coverageLabel}</span>
        <span class="coverage__value">—</span>
      </div>
      <p class="coverage__note">${copy.coverageUnavailable}</p>
    </div>`
  }

  const covered = Math.min(withTokens, requests)

  if (requests === 0) {
    return `<div class="coverage">
      <div class="coverage__row">
        <span class="coverage__label">${copy.coverageLabel}</span>
        <span class="coverage__value">${copy.coverageZero}</span>
      </div>
      <p class="coverage__note">${copy.coverageZeroNote}</p>
    </div>`
  }

  const missing = requests - covered
  const percent = Math.round((covered / requests) * 100)
  const noteClass = missing > 0 ? 'coverage__note--warn' : 'coverage__note--ok'
  const note = missing > 0 ? copy.coverageMissing(missing) : copy.coverageComplete

  return `<div class="coverage">
    <div class="coverage__row">
      <span class="coverage__label">${copy.coverageLabel}</span>
      <span class="coverage__value">${copy.coverageOf(
        covered,
        requests,
      )} · ${percent}%</span>
    </div>
    <progress value="${covered}" max="${requests}" aria-label="${copy.coverageAria(
      covered,
      requests,
    )}">${percent}%</progress>
    <p class="coverage__note ${noteClass}">${note}</p>
  </div>`
}

function tokenNote(profile: ProfileView, copy: LanguageStrings): string {
  const values = TOKEN_KEYS.map((key) => profile.tokens[key])
  const nullCount = values.filter((value) => value === null).length

  if (profile.requests !== null && profile.withTokens !== null) {
    const covered = Math.min(profile.withTokens, profile.requests)
    if (profile.requests > 0 && covered === 0) {
      return copy.tokensNone
    }
  }
  if (nullCount === values.length) return copy.tokensAbsent
  if (nullCount > 0) return copy.tokensPartial
  return ''
}

function renderTokens(profile: ProfileView, copy: LanguageStrings): string {
  const items = TOKEN_KEYS.map(
    (key) =>
      `<div class="token"><dt>${copy.token[key]}</dt><dd>${formatCount(
        profile.tokens[key],
      )}</dd></div>`,
  ).join('\n        ')
  const note = tokenNote(profile, copy)

  return `<div class="tokens">
    <h4 class="tokens__title">${copy.tokensTitle}</h4>
    <dl class="tokens__grid">
      ${items}
    </dl>${
      note === '' ? '' : `\n    <p class="tokens__note">${note}</p>`
    }
  </div>`
}

function renderProfileCard(
  profile: ProfileView,
  index: number,
  active: number | null,
  copy: LanguageStrings,
): string {
  const isActive = active !== null && profile.number === active
  const cardClass = isActive ? 'profile profile--active' : 'profile'
  const current = isActive ? ' aria-current="true"' : ''
  const activeBadge = isActive
    ? `\n        <span class="badge badge--active">${copy.profileActive}</span>`
    : ''
  const errorsClass =
    profile.errors !== null && profile.errors > 0 ? ' count--danger' : ''
  const headingId = `profile-${index + 1}`
  const lastUsed = timeMarkup(profile.lastUsed, copy.profileNever, copy)

  return `<article class="${cardClass}" aria-labelledby="${headingId}"${current}>
  <header class="profile__head">
    <div class="profile__title">
      <h3 id="${headingId}">${copy.profileHeading(profile.number)}</h3>${activeBadge}
    </div>
    <p class="profile__last">
      <span class="profile__last-label">${copy.profileLastUsed}</span>
      <span class="profile__last-value">${lastUsed}</span>
    </p>
  </header>
  <dl class="counts">
    <div class="count">
      <dt>${copy.profileRequests}</dt>
      <dd>${formatCount(profile.requests)}</dd>
    </div>
    <div class="count${errorsClass}">
      <dt>${copy.profileErrors}</dt>
      <dd>${formatCount(profile.errors)}</dd>
    </div>
  </dl>
  ${renderCoverage(profile, copy)}
  ${renderTokens(profile, copy)}
</article>`
}

function profileAria(number: number | null, copy: LanguageStrings): string {
  return number === null
    ? copy.profileAriaUnknown
    : copy.profileAria(number)
}

function renderSwitch(item: SwitchView, copy: LanguageStrings): string {
  const fromVisual = item.from === null ? '—' : `#${item.from}`
  const toVisual = item.to === null ? '—' : `#${item.to}`
  const fromClass = item.from === null ? 'pill pill--empty' : 'pill'
  const toClass = item.to === null ? 'pill pill--empty' : 'pill'

  return `<li class="switch">
    <time class="switch__time" datetime="${new Date(
      item.at,
    ).toISOString()}">${formatDate(item.at, copy.dateStyle)}</time>
    <span class="switch__kind"><span class="badge badge--${
      item.kind
    }">${copy.switch[item.kind]}</span></span>
    <span class="switch__route">
      <span class="sr-only">${profileAria(item.from, copy)} → ${profileAria(
        item.to,
        copy,
      )}</span>
      <span class="${fromClass}" aria-hidden="true">${fromVisual}</span>
      <span class="switch__arrow" aria-hidden="true">→</span>
      <span class="${toClass}" aria-hidden="true">${toVisual}</span>
    </span>
  </li>`
}

/**
 * Membership test against a closed label map. The map keys are the canonical
 * union members, so an unknown string from `error-history.json` is rejected
 * before any label lookup, in either language.
 */
function isKnownKey<T extends string>(
  labels: Readonly<Record<T, string>>,
  value: unknown,
): value is T {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(labels, value)
  )
}

function normalizeHistoryEntry(raw: unknown): LogEntry | null {
  if (!isRecord(raw)) return null
  const at = asTimestamp(raw.at)
  if (at === null) return null

  if (raw.kind === 'exhausted') {
    const profiles = asPositiveInteger(raw.profiles)
    const reason = raw.reason
    if (profiles === null || !isKnownKey(STRINGS.en.exhaustion, reason)) {
      return null
    }
    return {
      entry: 'exhausted',
      at,
      profiles,
      reason,
    }
  }

  if (raw.kind !== 'error') return null
  const cause = raw.cause
  const outcome = raw.disposition
  if (
    !isKnownKey(STRINGS.en.cause, cause) ||
    !isKnownKey(STRINGS.en.outcome, outcome)
  ) {
    return null
  }

  const rawSources: readonly unknown[] = Array.isArray(raw.sources)
    ? raw.sources
    : []
  const sources: ErrorSource[] = []
  for (const candidate of rawSources) {
    if (sources.length >= MAX_SOURCES_PER_ENTRY) break
    if (!isKnownKey(STRINGS.en.source, candidate)) continue
    if (sources.includes(candidate)) continue
    sources.push(candidate)
  }
  if (sources.length === 0) return null

  const profile = asPositiveInteger(raw.profile)
  if (profile === null && raw.profile !== null) return null

  return {
    entry: 'error',
    at,
    profile,
    cause,
    sources,
    outcome,
  }
}

function paginate<T>(
  items: readonly T[],
  size: number,
): readonly (readonly T[])[] {
  const pages: T[][] = []
  for (let start = 0; start < items.length; start += size) {
    pages.push(items.slice(start, start + size))
  }
  return pages
}

/**
 * Static pagination without scripts: every page is a fragment and CSS shows the
 * targeted one, falling back to the first page. A single page renders without
 * a pager so the default layout is unchanged.
 */
function renderPaged(
  idPrefix: string,
  navLabel: string,
  pages: readonly string[],
  copy: LanguageStrings,
): string {
  const total = pages.length
  if (total === 0) return ''

  const fragments = pages
    .map((inner, index) => {
      const isDefault = index === 0
      const caption =
        total > 1
          ? `\n        <p class="frag__caption">${copy.pageCaption(
              index + 1,
              total,
            )}</p>`
          : ''
      return `<div class="frag${isDefault ? ' frag--default' : ''}" id="${idPrefix}-page-${index + 1}">${caption}
${inner}
      </div>`
    })
    .join('\n')

  if (total === 1) {
    return `<div class="frags">
${fragments}
      </div>`
  }

  const links = pages
    .map(
      (_, index) =>
        `        <a class="pager__link" href="#${idPrefix}-page-${index + 1}" aria-label="${copy.pageAria(
          index + 1,
          total,
        )}">${index + 1}</a>`,
    )
    .join('\n')

  return `<div class="frags">
${fragments}
      </div>
      <nav class="pager" aria-label="${navLabel}">
        <span class="pager__label">${copy.pageLabel}</span>
${links}
        <span class="pager__count">${copy.pageOf(total)}</span>
      </nav>`
}

function renderErrorRow(item: ErrorLogEntry, copy: LanguageStrings): string {
  const profilePill =
    item.profile === null
      ? `<span class="sr-only">${copy.profileAriaUnknown}</span><span class="pill pill--empty" aria-hidden="true">—</span>`
      : `<span class="pill" aria-hidden="true">#${item.profile}</span>`
  const sources = item.sources.map((source) => copy.source[source]).join(', ')

  return `<li class="switch switch--log">
    <time class="switch__time" datetime="${new Date(
      item.at,
    ).toISOString()}">${formatDate(item.at, copy.dateStyle)}</time>
    <span class="switch__kind"><span class="badge badge--${
      CAUSE_TONES[item.cause]
    }">${copy.cause[item.cause]}</span></span>
    <span class="switch__detail">${profilePill}<span class="switch__sources">${copy.sources(
      sources,
    )}</span></span>
    <span class="switch__outcome"><span class="sr-only">${
      copy.outcomeLabel
    }</span><span class="badge badge--${
      OUTCOME_TONES[item.outcome]
    }">${copy.outcome[item.outcome]}</span></span>
  </li>`
}

function renderExhaustedRow(
  item: ExhaustionLogEntry,
  copy: LanguageStrings,
): string {
  return `<li class="switch switch--log switch--alert">
    <time class="switch__time" datetime="${new Date(
      item.at,
    ).toISOString()}">${formatDate(item.at, copy.dateStyle)}</time>
    <span class="switch__kind"><span class="badge badge--danger">${
      copy.exhaustedAll
    }</span></span>
    <span class="switch__detail">
      <span class="switch__sources">${copy.exhaustedReason(
        copy.exhaustion[item.reason],
      )}</span>
      <span class="switch__sources">${copy.exhaustedAffected(
        item.profiles,
      )}</span>
    </span>
    <span class="switch__outcome"><span class="badge badge--danger">${
      copy.rotationStopped
    }</span></span>
  </li>`
}

function renderLogRow(item: LogEntry, copy: LanguageStrings): string {
  if (item.entry === 'switch') {
    return renderSwitch(
      {
        at: item.at,
        from: item.from,
        to: item.to,
        kind: item.change,
        order: 0,
      },
      copy,
    )
  }
  if (item.entry === 'exhausted') return renderExhaustedRow(item, copy)
  return renderErrorRow(item, copy)
}

function renderExhaustionAlert(
  item: ExhaustionLogEntry,
  copy: LanguageStrings,
): string {
  return `<div class="alert" role="note">
        <p class="alert__title">${copy.exhaustedAll}</p>
        <p class="alert__text">${copy.alertBody(
          formatDate(item.at, copy.dateStyle),
          copy.exhaustion[item.reason],
          item.profiles,
        )}</p>
      </div>`
}

/**
 * One language entry for the static pair. The current document is marked with
 * `aria-current="page"`, so the control state is exposed to assistive tech and
 * styled without a script or an extra class.
 */
function renderLanguageLink(target: Language, current: Language): string {
  const isCurrent = target === current
  const currentAttr = isCurrent ? ' aria-current="page"' : ''
  return `<a class="dashboard-nav__lang-link" href="${LANGUAGE_FILES[target]}" lang="${target}" hreflang="${target}"${currentAttr}>${LANGUAGE_LABELS[target]}</a>`
}

/**
 * In-page section links, the report-only language switch and the launch link.
 * The launch link lives here, so the hero meta never repeats the anchor and each
 * fragment id appears once. English always resolves to `usage.html`; Russian
 * resolves to `usage.ru.html` and is offered only when that sibling exists — or
 * when this document is the Russian copy itself.
 */
export function renderDashboardNavigation(
  liveAvailable: boolean,
  language: Language,
  alternateAvailable: boolean,
): string {
  const copy = STRINGS[language]
  const launch = liveAvailable
    ? `\n        <a class="launch" href="dashboard-launch.html">${copy.launch}</a>`
    : ''
  const languageLinks = [
    renderLanguageLink('en', language),
    ...(alternateAvailable || language === 'ru'
      ? [renderLanguageLink('ru', language)]
      : []),
  ].join('\n          ')

  return `<div class="dashboard-nav" role="navigation" aria-label="${copy.navLabel}">
        <a class="dashboard-nav__link" href="#summary">${copy.navSummary}</a>
        <a class="dashboard-nav__link" href="#profiles-section">${copy.navProfiles}</a>
        <a class="dashboard-nav__link" href="#log-section">${copy.navLog}</a>
        <span class="dashboard-nav__lang" role="group" aria-label="${copy.languageLabel}">
          ${languageLinks}
        </span>${launch}
      </div>`
}

export function renderDashboard(
  data: DashboardData,
  options?: DashboardOptions,
): string {
  const language = resolveLanguage(options?.language)
  const copy = STRINGS[language]
  // The English document is always written; the Russian sibling is optional, so
  // it is linked only when the caller confirms it was published. Absent input
  // keeps the historic single-file behaviour: no Russian link is offered.
  const alternateAvailable = options?.alternateAvailable !== false

  const raw: unknown = data
  const source: Record<string, unknown> = isRecord(raw) ? raw : {}
  const rawProfiles: readonly unknown[] = Array.isArray(source.profiles)
    ? source.profiles
    : []
  const rawSwitches: readonly unknown[] = Array.isArray(source.switches)
    ? source.switches
    : []

  const profiles = rawProfiles
    .map((item) => normalizeProfile(item))
    .filter((item): item is ProfileView => item !== null)
  const switches = rawSwitches
    .map((item, index) => normalizeSwitch(item, index))
    .filter((item): item is SwitchView => item !== null)
    .sort((a, b) => b.at - a.at || a.order - b.order)

  const liveAvailable = options?.liveAvailable === true
  const optionHistory: readonly unknown[] =
    options !== undefined && Array.isArray(options.history)
      ? options.history
      : []
  const historyEntries = optionHistory
    .map((item) => normalizeHistoryEntry(item))
    .filter((item): item is LogEntry => item !== null)

  const logEntries: LogEntry[] = [
    ...switches.map(
      (item): LogEntry => ({
        entry: 'switch',
        at: item.at,
        from: item.from,
        to: item.to,
        change: item.kind,
      }),
    ),
    ...historyEntries,
  ]
  // Array.prototype.sort is stable, so equal timestamps keep their source order
  // and the newest-first journal is deterministic across renders.
  logEntries.sort((a, b) => b.at - a.at)

  const newest = logEntries[0]
  const alertMarkup =
    newest !== undefined && newest.entry === 'exhausted'
      ? renderExhaustionAlert(newest, copy)
      : ''

  const startedAt = readTime(source.startedAt)
  const updatedAt = readTime(source.updatedAt)
  const active = asPositiveInteger(source.active)
  const unattributed = asNonNegativeInteger(source.unattributed)
  const hasActive = active !== null

  let activeHint = copy.hintNoActive
  if (active !== null) {
    activeHint = profiles.some((profile) => profile.number === active)
      ? copy.hintCurrent
      : copy.hintMissing
  }

  // Profiles render as one grid: the whole inventory is visible at once, so
  // there is no profile pagination and no page size to cap the list.
  const profilesMarkup =
    profiles.length === 0
      ? `<div class="empty">
        <p class="empty__title">${copy.emptyProfilesTitle}</p>
        <p class="empty__text">${copy.emptyProfilesText}</p>
      </div>`
      : `<div class="profiles">
${profiles
  .map((profile, index) => renderProfileCard(profile, index, active, copy))
  .join('\n')}
      </div>`

  const logPages = paginate(logEntries, LOG_PAGE_SIZE)
  const logMarkup =
    logPages.length === 0
      ? `<div class="empty">
        <p class="empty__title">${copy.emptyLogTitle}</p>
        <p class="empty__text">${copy.emptyLogText}</p>
      </div>`
      : renderPaged(
          'log',
          copy.logPagerLabel,
          logPages.map(
            (page) => `<div class="switch-panel">
        <ol class="switch-list">
${page.map((item) => renderLogRow(item, copy)).join('\n')}
        </ol>
      </div>`,
          ),
          copy,
        )

  return `<!doctype html>
<html lang="${copy.htmlLang}">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <meta name="color-scheme" content="light dark">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="10">
  <title>${copy.title}</title>
  <style>${STYLES}</style>
</head>
<body>
  <div class="page">
    <header class="hero">
      <div class="hero__copy">
        <p class="brand"><span class="brand-mark" aria-hidden="true"><span class="brand-mark__step"></span></span><span class="brand__wordmark">opencode-gpt-rotation</span></p>
        <p class="eyebrow">${copy.eyebrow}</p>
        <h1>${copy.heading}</h1>
        <p class="lede">${copy.lede}</p>
      </div>
      <div class="hero__meta">
        <span class="live"><span class="live__dot" aria-hidden="true"></span>${copy.live}</span>
      </div>
      ${renderDashboardNavigation(liveAvailable, language, alternateAvailable)}
    </header>
    <main>
      <section class="summary" id="summary" aria-label="${copy.summaryLabel}">
        <div class="stat${hasActive ? ' stat--active' : ''}">
          <span class="stat__label">${copy.statActive}</span>
          <span class="stat__value${hasActive ? '' : ' stat__value--text'}">${
            hasActive ? `#${active}` : copy.activeUnknown
          }</span>
          <span class="stat__hint">${activeHint}</span>
        </div>
        <div class="stat">
          <span class="stat__label">${copy.statProfiles}</span>
          <span class="stat__value">${profiles.length}</span>
          <span class="stat__hint">${copy.hintSnapshot}</span>
        </div>
        <div class="stat">
          <span class="stat__label">${copy.statSwitches}</span>
          <span class="stat__value">${switches.length}</span>
          <span class="stat__hint">${copy.hintHistory}</span>
        </div>
        <div class="stat">
          <span class="stat__label">${copy.statUnattributed}</span>
          <span class="stat__value">${formatCount(unattributed)}</span>
          <span class="stat__hint">${copy.hintUnattributed}</span>
        </div>
      </section>
      <dl class="timeline">
        <div class="timeline__item">
          <dt class="timeline__label">${copy.timelineSince}</dt>
          <dd class="timeline__value">${timeMarkup(
            startedAt,
            copy.noData,
            copy,
          )}</dd>
        </div>
        <div class="timeline__item">
          <dt class="timeline__label">${copy.timelineUpdated}</dt>
          <dd class="timeline__value">${timeMarkup(
            updatedAt,
            copy.noData,
            copy,
          )}</dd>
        </div>
      </dl>${alertMarkup === '' ? '' : `\n      ${alertMarkup}`}
      <section class="section" id="profiles-section" aria-labelledby="profiles-title">
        <div class="section__head">
          <h2 class="section__title" id="profiles-title">${copy.profilesTitle}</h2>
          <p class="section__note">${copy.profilesNote}</p>
        </div>
        ${profilesMarkup}
      </section>
      <section class="section" id="log-section" aria-labelledby="switches-title">
        <div class="section__head">
          <h2 class="section__title" id="switches-title">${copy.logTitle}</h2>
          <p class="section__note">${copy.logNote}</p>
        </div>
        ${logMarkup}
      </section>
    </main>
    <footer class="footer">
      <p class="disclaimer">${copy.footerDisclaimer}</p>
      <p class="footer__note">${copy.footerNote}${
        liveAvailable ? copy.footerLive : ''
      }</p>
      <p class="footer__note">${
        liveAvailable
          ? copy.languageReportOnly
          : copy.languageReportOnlyUnavailable
      }</p>
    </footer>
  </div>
</body>
</html>`
}
