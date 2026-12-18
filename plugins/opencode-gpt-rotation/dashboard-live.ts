/**
 * Live control shell for opencode-gpt-rotation.
 *
 * Pure presentation: the rendered page carries no profile, credential or
 * account data until the caller has authenticated the session. The launch
 * capability is read from the URL fragment and removed with
 * `history.replaceState` before the first request, so it never survives in the
 * address bar or in the browser history entry of this page.
 *
 * The session token and the launch capability live in a closure for the
 * lifetime of the document: no storage, cookie or log. The capability is read
 * from the URL fragment once and removed with `history.replaceState` before
 * the first request, so it never survives in the address bar or in the
 * browser history entry of this page. While the process keeps accepting that
 * capability, an expired or evicted session is re-established transparently;
 * no extra endpoints are introduced. Every dynamic value reaches the DOM through
 * `textContent`; there is no `innerHTML` and no inline event handler. The only
 * script is the nonce-bound module below, and the only outbound requests are
 * same-origin `POST`s to the loopback control surface.
 *
 * The page is bilingual with English as the default and Russian available from
 * the preference control. One dictionary below supplies both the server-rendered
 * English chrome and the client copy, so static labels, dynamic label maps,
 * aria labels, notices and log rows all switch together. The language and the
 * automatic-traversal preference are server state: the shell only reads them
 * from the `POST /view` response headers (`X-Rotation-Language`,
 * `X-Rotation-Automatic-Traversal`) and writes them through
 * `POST /preferences`. No storage participates, and a missing or invalid
 * header pair disables the preference controls, hides the single next-profile
 * action and leaves the current language untouched.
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

/**
 * Exact `/preferences` request body: exactly one of these keys per save, never
 * both. The reply carries the complete preference record.
 */
const PREFERENCE_KEYS = ['language', 'automaticTraversal'] as const

/** Exact `/preferences` reply keys: the full record, nothing else. */
const PREFERENCES_REPLY_KEYS = [
  'language',
  'automaticTraversal',
] as const

/** Exact `/next` body, in wire order: explicit revision and resume only. */
const NEXT_BODY_KEYS = ['revision', 'resume'] as const

/** Exact `/next` reply keys. */
const NEXT_REPLY_KEYS = ['outcome', 'recovery'] as const

const NONCE_PATTERN = /^[A-Za-z0-9+/=_-]{8,256}$/

type TextPair = { readonly en: string; readonly ru: string }

/**
 * Every visible string in both languages. The server renders `en` into the
 * static chrome and the same table is embedded for the inline client, so a
 * language change rewrites the page from one source of truth.
 */
const TEXT: Readonly<Record<string, TextPair>> = {
  docTitle: {
    en: 'opencode-gpt-rotation — profile rotation control',
    ru: 'opencode-gpt-rotation — управление профилями',
  },
  navLabel: { en: 'Dashboard sections', ru: 'Разделы панели' },
  navSummary: { en: 'Summary', ru: 'Статистика' },
  navProfiles: { en: 'Controls', ru: 'Управление' },
  navLog: { en: 'Event log', ru: 'Журнал' },
  heroTitle: {
    en: 'Rotation control panel',
    ru: 'Панель управления ротацией',
  },
  heroLede: {
    en: 'Switch profiles and continue an interrupted turn. Profile data lives only in this tab.',
    ru: 'Переключение профиля и продолжение прерванного хода. Данные профилей существуют только в этой вкладке.',
  },
  prefsTitle: { en: 'Dashboard preferences', ru: 'Настройки панели' },
  prefLanguageLabel: { en: 'Language', ru: 'Язык' },
  prefAutoLabel: {
    en: 'Automatically switch profiles',
    ru: 'Автоматически переключать профили',
  },
  prefAutoHint: {
    en: 'Switch on confirmed quota or account failures.',
    ru: 'Переключение при подтверждённых лимитах или сбоях аккаунта.',
  },
  prefsUnavailable: {
    en: 'Preferences unavailable.',
    ru: 'Настройки недоступны.',
  },
  noticeConnecting: {
    en: 'Connecting to the local server… If this message stays, reopen the dashboard through the private dashboard-launch.html file in the OpenCodeRotation folder.',
    ru: 'Подключение к локальному серверу… Если сообщение не исчезло, откройте панель заново через приватный файл запуска dashboard-launch.html из папки OpenCodeRotation.',
  },
  noticeNoScript: {
    en: 'This dashboard needs JavaScript. Open it through the launch page and try again.',
    ru: 'Для панели управления нужен JavaScript. Откройте панель через страницу запуска и повторите.',
  },
  summaryLabel: { en: 'Key figures', ru: 'Ключевые показатели' },
  statActiveLabel: { en: 'Active profile', ru: 'Активный профиль' },
  statProfilesLabel: { en: 'Profiles', ru: 'Профилей' },
  statProfilesHint: {
    en: 'In the current summary',
    ru: 'В текущей сводке',
  },
  statSwitchesLabel: { en: 'Switches', ru: 'Переключений' },
  statSwitchesHint: { en: 'In history', ru: 'В истории' },
  statUnattributedLabel: { en: 'Unattributed', ru: 'Вне профилей' },
  statUnattributedHint: {
    en: 'Not attributed to a profile',
    ru: 'Не отнесено к профилю',
  },
  profilesTitle: { en: 'Profiles', ru: 'Профили' },
  profilesNote: {
    en: 'Switch to a profile from the current connection',
    ru: 'Переключить можно профиль из текущего подключения',
  },
  logTitle: { en: 'Event log', ru: 'Журнал событий' },
  logNote: {
    en: 'Switches, errors and alerts — newest first',
    ru: 'Переключения, ошибки и оповещения — сначала новые',
  },
  nextHint: {
    en: 'Switches to the next eligible profile in rotation order. If an interrupted turn can be recovered it is resumed; otherwise the profile is activated without testing its quota.',
    ru: 'Переключает на следующий доступный профиль в порядке ротации. Если прерванный ход можно продолжить, он возобновляется; иначе профиль активируется без проверки лимита.',
  },
  nextAction: { en: 'Next working profile', ru: 'Следующий рабочий профиль' },
  launcherTitle: { en: 'Session ended', ru: 'Сессия завершена' },
  launcherIntro: {
    en: 'Open dashboard-launch.html to connect again.',
    ru: 'Откройте dashboard-launch.html, чтобы подключиться снова.',
  },
  launcherStep1Prefix: { en: 'Find the private file', ru: 'Найдите приватный файл' },
  launcherStep1Suffix: {
    en: 'in the OpenCodeRotation folder.',
    ru: 'в папке OpenCodeRotation.',
  },
  launcherStep2: {
    en: 'Open this file in a browser — it opens the dashboard.',
    ru: 'Откройте этот файл в браузере — он перейдёт в панель.',
  },
  launcherStep3: {
    en: 'If the file is missing, the control surface is off: enable it in the plugin. While the plugin is on, the file refreshes itself, and an open dashboard reconnects automatically after 15 idle minutes while the same server keeps running. Open the file again after a server restart or if the server no longer accepts the saved capability.',
    ru: 'Если файла нет, панель управления выключена: включите её в плагине. Пока плагин включён, файл обновляется сам, а открытая панель автоматически подключается снова после 15 минут бездействия, пока работает тот же сервер. Откройте файл заново после перезапуска сервера или если сервер больше не принимает сохранённый код запуска.',
  },
  launcherNote: {
    en: 'A link to the file is deliberately absent here: this address is served by the plugin’s local server and does not serve the launch page, so following a relative link would close the dashboard with an error.',
    ru: 'Ссылки на файл здесь нет намеренно: этот адрес обслуживает локальный сервер плагина и страницу запуска не отдаёт, поэтому переход по относительной ссылке закрыл бы панель ошибкой.',
  },
  footerDisclaimer: {
    en: 'Local data: the session lives only in this tab’s memory, nothing is stored.',
    ru: 'Данные локальные: сессия живёт только в памяти вкладки, ничего не сохраняется.',
  },
  footerNote: {
    en: 'The dashboard talks only to the plugin’s local server: view, switch and preference requests go to this same address, with no third-party resources. The session token travels only in the request header and never reaches the page address or links. While the plugin is on, the dashboard stays available, and a 2-second auto-refresh in a visible tab keeps the session active. A hidden tab sends no requests, and returning to it refreshes the data at once. After 15 idle minutes the dashboard reconnects automatically with the launch capability kept only in this tab’s memory, without storing it or putting it back in the address bar. If the server was restarted or no longer accepts that capability, the session closes and profile data is removed from the page: reopen dashboard-launch.html then. Dates use local time.',
    ru: 'Панель общается только с локальным сервером плагина: запросы вида, переключения и настроек отправляются на этот же адрес, без сторонних ресурсов. Токен сессии идёт только в заголовке запроса и никогда не попадает в адрес страницы или в ссылки. Пока плагин включён, панель доступна, а автообновление каждые 2 секунды в видимой вкладке поддерживает сессию активной. В скрытой вкладке запросы не отправляются, а при возврате данные обновляются сразу. После 15 минут бездействия панель автоматически подключается снова с помощью кода запуска, который хранится только в памяти этой вкладки и не сохраняется и не возвращается в адресную строку. Если сервер был перезапущен или больше не принимает этот код, сессия закрывается и данные профилей удаляются со страницы: тогда откройте dashboard-launch.html заново. Даты — по местному времени.',
  },
  statusConnecting: { en: 'Connecting…', ru: 'Подключение…' },
  statusConnected: { en: 'Connected · {time}', ru: 'Подключено · {time}' },
  statusNoData: { en: 'No data', ru: 'Нет данных' },
  statusRenderError: { en: 'Display error', ru: 'Ошибка отображения' },
  statusNoConnection: { en: 'No connection', ru: 'Нет связи' },
  statusSessionClosed: { en: 'Session closed', ru: 'Сессия закрыта' },
  statusSessionEnded: { en: 'Session ended', ru: 'Сессия завершена' },
  statusNotConnected: { en: 'Not connected', ru: 'Не подключено' },
  statusServerUnavailable: { en: 'Server unavailable', ru: 'Сервер недоступен' },
  noData: { en: 'No data', ru: 'Нет данных' },
  noticeReconnect: {
    en: 'Open dashboard-launch.html to connect again.',
    ru: 'Откройте dashboard-launch.html, чтобы подключиться снова.',
  },
  noticeBootstrapFailed: {
    en: 'The server did not issue a session. The launch capability is kept in this tab’s memory: return to the tab, restore the connection or try an action to reconnect. If the server was restarted, open dashboard-launch.html again and retry.',
    ru: 'Сервер не выдал сессию. Код запуска хранится в памяти этой вкладки: вернитесь во вкладку, восстановите соединение или попробуйте действие, чтобы подключиться снова. Если сервер был перезапущен, откройте dashboard-launch.html заново и повторите.',
  },
  noticeNoPrelaunchReply: {
    en: 'The local server did not respond. Make sure the plugin is enabled: the dashboard is available while it runs. The launch capability is kept in this tab’s memory: return to the tab, restore the connection or try an action to reconnect. If the server was restarted, open the private dashboard-launch.html file again and retry.',
    ru: 'Локальный сервер не ответил. Убедитесь, что плагин включён: панель доступна, пока он работает. Код запуска хранится в памяти этой вкладки: вернитесь во вкладку, восстановите соединение или попробуйте действие, чтобы подключиться снова. Если сервер был перезапущен, откройте приватный файл запуска dashboard-launch.html заново и повторите.',
  },
  noticeNoData: {
    en: 'The server returned no data. Retrying in 2 seconds.',
    ru: 'Сервер не вернул данные. Повтор через 2 секунды.',
  },
  noticeRenderFailed: {
    en: 'Data arrived but could not be displayed. Retrying in 2 seconds.',
    ru: 'Данные получены, но отобразить их не удалось. Повтор через 2 секунды.',
  },
  noticeNoConnection: {
    en: 'No connection to the local server. Retrying in 2 seconds. The dashboard is available while the plugin is on; if the server was restarted, open dashboard-launch.html again.',
    ru: 'Нет связи с локальным сервером. Повтор через 2 секунды. Панель доступна, пока включён плагин; если сервер был перезапущен, откройте файл запуска dashboard-launch.html заново.',
  },
  noticeSessionExpired: {
    en: 'Session closed after 15 idle minutes and the server no longer accepted the saved launch capability: profile data has been removed from the page. Open dashboard-launch.html to connect again.',
    ru: 'Сессия закрыта после 15 минут бездействия, и сервер больше не принимает сохранённый код запуска: данные профилей удалены со страницы. Откройте dashboard-launch.html, чтобы подключиться снова.',
  },
  noticeBadSwitchBody: {
    en: 'The switch request was not formed: unexpected field set.',
    ru: 'Запрос переключения не сформирован: неожиданный набор полей.',
  },
  noticeSwitching: { en: 'Switching…', ru: 'Переключение…' },
  noticeSwitchingResume: {
    en: 'Switching and continuing…',
    ru: 'Переключение с продолжением…',
  },
  noticeSwitchStale409: {
    en: 'State changed during the request. Data refreshed — choose the profile again.',
    ru: 'Состояние изменилось во время запроса. Данные обновлены — выберите профиль ещё раз.',
  },
  noticeSwitchHttpError: {
    en: 'The switch did not run: the server answered error {status}. Retrying happens on the next choice.',
    ru: 'Переключение не выполнено: сервер ответил ошибкой {status}. Повтор произойдёт при следующем выборе.',
  },
  noticeSwitchSent: {
    en: 'Request sent. See the event log for the outcome.',
    ru: 'Запрос отправлен. Итог смотрите в журнале событий.',
  },
  noticeSwitchNoReply: {
    en: 'No reply: the switch was not confirmed. Check the log in 2 seconds.',
    ru: 'Ответ не получен: переключение не подтверждено. Проверьте журнал через 2 секунды.',
  },
  noticePreferenceSaving: {
    en: 'Saving preferences…',
    ru: 'Сохранение настроек…',
  },
  noticePreferenceBusy: {
    en: 'Another save or switch is still running. Wait for it to finish, then change the preference again.',
    ru: 'Сохранение или переключение ещё выполняется. Дождитесь завершения и измените настройку снова.',
  },
  noticePreferencesSaved: {
    en: 'Preferences saved.',
    ru: 'Настройки сохранены.',
  },
  noticePreferencesFailed: {
    en: 'Could not save preferences.',
    ru: 'Не удалось сохранить настройки.',
  },
  noticePreferencesUnavailable: {
    en: 'Preferences unavailable.',
    ru: 'Настройки недоступны.',
  },
  noticeBadNextBody: {
    en: 'The next-profile request was not formed: unexpected field set.',
    ru: 'Запрос следующего профиля не сформирован: неожиданный набор полей.',
  },
  noticeNextSwitching: {
    en: 'Switching to the next working profile…',
    ru: 'Переключение на следующий рабочий профиль…',
  },
  noticeNextStale: {
    en: 'State changed during the request. Data refreshed — try again.',
    ru: 'Состояние изменилось во время запроса. Данные обновлены — повторите.',
  },
  noticeNextUnavailable: {
    en: 'The next profile is unavailable: the profile list could not be read.',
    ru: 'Следующий профиль недоступен: список профилей прочитать не удалось.',
  },
  noticeNextMismatch: {
    en: 'The reply did not match the request: no activation was confirmed. Data refreshed.',
    ru: 'Ответ не соответствует запросу: активация не подтверждена. Данные обновлены.',
  },
  noticeNextNoReply: {
    en: 'No reply: the activation was not confirmed. Check the log in 2 seconds.',
    ru: 'Ответ не получен: активация не подтверждена. Проверьте журнал через 2 секунды.',
  },
  nextActivatedPlain: {
    en: 'Profile activated. Quota not verified.',
    ru: 'Профиль активирован. Лимит не проверен.',
  },
  nextActivatedScheduled: {
    en: 'Profile activated. Continuation scheduled.',
    ru: 'Профиль активирован. Продолжение запланировано.',
  },
  nextActivatedIneligible: {
    en: 'Profile activated. No interrupted turn to continue.',
    ru: 'Профиль активирован. Продолжать нечего.',
  },
  nextNoCandidate: {
    en: 'No eligible profiles remain.',
    ru: 'Доступных профилей не осталось.',
  },
  nextStale: {
    en: 'State changed before the request was handled: no profile was activated. Data refreshed — try again.',
    ru: 'Состояние изменилось до обработки запроса: профиль не активирован. Данные обновлены — повторите.',
  },
  nextFailed: {
    en: 'The profile was not activated. The reason is in the event log.',
    ru: 'Профиль не активирован. Причина — в журнале событий.',
  },
  nextUnavailable: {
    en: 'The next profile is unavailable: the profile list could not be read.',
    ru: 'Следующий профиль недоступен: список профилей прочитать не удалось.',
  },
  nextMismatch: {
    en: 'The reply did not match the request: no activation was confirmed. Data refreshed.',
    ru: 'Ответ не соответствует запросу: активация не подтверждена. Данные обновлены.',
  },
  statActiveNone: { en: 'Not determined', ru: 'Не определён' },
  statActiveHintNone: {
    en: 'No active profile data',
    ru: 'Нет данных об активном профиле',
  },
  statActiveHintCurrent: { en: 'Current profile', ru: 'Текущий профиль' },
  statActiveHintMissing: {
    en: 'Not found in the profile list',
    ru: 'В списке профилей не найден',
  },
  profileTitle: { en: 'Profile #{number}', ru: 'Профиль #{number}' },
  profileActive: { en: 'Active', ru: 'Активный' },
  profileLastLabel: { en: 'Last used:', ru: 'Последнее использование:' },
  profileNeverUsed: { en: 'Not used yet', ru: 'Ещё не использовался' },
  profileRequests: { en: 'Requests', ru: 'Запросы' },
  profileErrors: { en: 'Errors', ru: 'Ошибки' },
  actionSwitch: { en: 'Switch', ru: 'Переключить' },
  actionSwitchResume: {
    en: 'Switch and continue',
    ru: 'Переключить и продолжить',
  },
  blockActive: {
    en: 'Current profile — no switch needed.',
    ru: 'Текущий профиль — переключение не требуется.',
  },
  blockMissing: {
    en: 'Not in the current connection: the profile remains only in history.',
    ru: 'Нет в текущем подключении: профиль остался только в истории.',
  },
  blockUnselectable: {
    en: 'This profile cannot be switched to.',
    ru: 'Профиль недоступен для переключения.',
  },
  profilesEmptyTitle: { en: 'No profiles yet', ru: 'Профилей пока нет' },
  profilesEmptyText: {
    en: 'The list appears once OpenCode reports connected profiles.',
    ru: 'Список появится, когда OpenCode сообщит о подключённых профилях.',
  },
  logEmptyTitle: { en: 'No events yet', ru: 'Событий пока нет' },
  logEmptyText: {
    en: 'Switches, errors and exhaustion alerts will appear here.',
    ru: 'Здесь появятся переключения, ошибки и оповещения об исчерпании профилей.',
  },
  pagerBack: { en: 'Back', ru: 'Назад' },
  pagerForward: { en: 'Forward', ru: 'Вперёд' },
  pagerPage: { en: 'Page {page} of {pageCount}', ru: 'Страница {page} из {pageCount}' },
  pagerLog: { en: 'Log pages', ru: 'Страницы журнала' },
  logRoute: {
    en: 'profile {from} → profile {to}',
    ru: 'профиль {from} → профиль {to}',
  },
  profileUnknown: { en: 'not determined', ru: 'не определён' },
  logSources: { en: 'Sources: {sources}', ru: 'Источники: {sources}' },
  logReason: { en: 'Reason: {reason}', ru: 'Причина: {reason}' },
  logAffected: {
    en: 'Profiles affected: {count}',
    ru: 'Затронуто профилей: {count}',
  },
  logExhausted: { en: 'All profiles exhausted', ru: 'Все профили исчерпаны' },
  logStopped: { en: 'Rotation stopped', ru: 'Ротация остановлена' },
  srOutcome: { en: 'Outcome: ', ru: 'Исход: ' },
  alertTitle: {
    en: 'All profiles are exhausted',
    ru: 'Все профили исчерпаны',
  },
  alertText: {
    en: 'Last event: {time}. Reason: {reason}. Profiles affected: {count}. Switching is not possible until at least one profile recovers.',
    ru: 'Последнее событие: {time}. Причина: {reason}. Затронуто профилей: {count}. Пока хотя бы один профиль не восстановится, переключение невозможно.',
  },
  switchScheduled: {
    en: 'Profile switched. Continuation scheduled.',
    ru: 'Профиль переключён. Продолжение запланировано.',
  },
  switchIneligibleResume: {
    en: 'Profile switched, but continuation was not scheduled: no suitable interrupted turn was found.',
    ru: 'Профиль переключён, но продолжение не запланировано: подходящий прерванный ход не найден.',
  },
  switchDone: { en: 'Profile switched.', ru: 'Профиль переключён.' },
  switchAlreadyActive: {
    en: 'The profile is already active: no switch was needed.',
    ru: 'Профиль уже активен: переключение не потребовалось.',
  },
  switchStale: {
    en: 'State changed before the request was handled: the profile was not switched. Data refreshed — choose the profile again.',
    ru: 'Состояние изменилось до обработки запроса: профиль не переключён. Данные обновлены — выберите профиль ещё раз.',
  },
  switchBusy: {
    en: 'Another switch is still running: the request was not applied. Retry in a couple of seconds.',
    ru: 'Другое переключение ещё выполняется: запрос не применён. Повторите через пару секунд.',
  },
  switchUnavailable: {
    en: 'Switching is unavailable: the profile list could not be read. Check the dashboard and retry.',
    ru: 'Переключение недоступно: список профилей прочитать не удалось. Проверьте панель и повторите.',
  },
  switchFailed: {
    en: 'The switch failed: the profile was not activated. The reason is in the event log.',
    ru: 'Переключение не удалось: профиль не активирован. Причина — в журнале событий.',
  },
  switchSent: {
    en: 'Request sent. See the event log for the outcome.',
    ru: 'Запрос отправлен. Итог смотрите в журнале событий.',
  },
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** English text for the server-rendered chrome. */
function text(key: string): string {
  const entry = TEXT[key]
  return entry === undefined ? '' : escapeText(entry.en)
}

/** English text for an attribute value. */
function attribute(key: string): string {
  const entry = TEXT[key]
  return entry === undefined ? '' : escapeAttribute(entry.en)
}

/**
 * JSON that is safe inside the nonce-bound script: no `<` or `>` can close the
 * element, and the two JavaScript line separators stay escaped.
 */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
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
.hero__aside {
  display: flex;
  flex: 0 1 340px;
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
  min-width: min(100%, 240px);
}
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
/*
 * Preference panel: language and the automatic-traversal toggle. It stays
 * hidden until an authenticated view arrives, because both values are server
 * state. With a missing or invalid header pair the controls stay visible but
 * disabled and the note explains why, so the surface degrades to the plain
 * per-profile switches instead of pretending a preference was read.
 */
.prefs {
  display: grid;
  gap: 7px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
}
.prefs__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
}
.prefs__label {
  color: var(--muted);
  font-size: 0.74rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}
.prefs__select {
  flex: none;
  padding: 5px 8px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--text);
  font: inherit;
  font-size: 0.82rem;
  font-weight: 600;
  line-height: 1.3;
  cursor: pointer;
}
.prefs__select:disabled { cursor: not-allowed; opacity: 0.55; }
.prefs__select:focus-visible,
.prefs__check:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.prefs__row--switch { gap: 7px; }
.prefs__check {
  flex: none;
  width: 15px;
  height: 15px;
  margin: 0;
  accent-color: var(--accent-strong);
}
.prefs__row--switch .prefs__label {
  color: var(--text);
  font-size: 0.8rem;
  font-weight: 700;
  letter-spacing: 0;
  text-transform: none;
}
.prefs__check:disabled + .prefs__label { color: var(--faint); }
.prefs__hint {
  color: var(--faint);
  font-size: 0.76rem;
  line-height: 1.4;
}
.prefs__note {
  color: var(--warn);
  font-size: 0.78rem;
  font-weight: 600;
  line-height: 1.4;
}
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
/*
 * The single manual-traversal action. It is the only switch affordance while
 * automatic traversal is off, so it carries its own explanation instead of
 * hiding behind a per-profile button.
 */
.next-panel {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 18px;
  margin-bottom: 12px;
  padding: 12px 14px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-md);
  background: var(--surface-2);
}
.next-panel__hint {
  flex: 1 1 320px;
  min-width: 0;
  color: var(--muted);
  font-size: 0.82rem;
  line-height: 1.45;
}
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
  .hero__aside { flex-basis: 100%; }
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
  .next-panel { align-items: stretch; flex-direction: column; }
  .next-panel .button { width: 100%; }
}
`

/**
 * Section jump bar. The three targets are the sections an authenticated view
 * always renders, so the links stay useful with an empty inventory and an
 * empty log; CSS keeps the bar hidden until the summary section is un-hidden.
 */
function renderLiveNavigation(): string {
  return (
    `<div class="dashboard-nav" role="navigation" aria-label="${attribute('navLabel')}" data-label="navLabel">` +
    `<a class="dashboard-nav__link" href="#summary" data-text="navSummary">${text('navSummary')}</a>` +
    `<a class="dashboard-nav__link" href="#profiles-section" data-text="navProfiles">${text('navProfiles')}</a>` +
    `<a class="dashboard-nav__link" href="#log-section" data-text="navLog">${text('navLog')}</a>` +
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
  const preferenceKeys = JSON.stringify(PREFERENCE_KEYS)
  const preferencesReplyKeys = JSON.stringify(PREFERENCES_REPLY_KEYS)
  const nextKeys = JSON.stringify(NEXT_BODY_KEYS)
  const nextReplyKeys = JSON.stringify(NEXT_REPLY_KEYS)
  const textTable = jsonForScript(TEXT)

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${safeNonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'">
  <meta name="color-scheme" content="light dark">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="same-origin">
  <title>${text('docTitle')}</title>
  <style>${STYLES}</style>
</head>
<body>
  <div class="page">
    <header class="hero">
      <div class="hero__copy">
        <p class="brand"><span class="brand-mark" aria-hidden="true"><span class="brand-mark__step"></span></span><span class="brand__wordmark">opencode-gpt-rotation</span></p>
        <h1 data-text="heroTitle">${text('heroTitle')}</h1>
        <p class="lede" data-text="heroLede">${text('heroLede')}</p>
      </div>
      <div class="hero__aside">
        <p class="live live--wait" id="status"><span class="live__dot" aria-hidden="true"></span><span id="status-text">${text('statusConnecting')}</span></p>
        <div class="prefs" id="prefs-panel" role="group" aria-label="${attribute('prefsTitle')}" data-label="prefsTitle" hidden>
          <div class="prefs__row">
            <label class="prefs__label" for="prefs-language" data-text="prefLanguageLabel">${text('prefLanguageLabel')}</label>
            <select class="prefs__select" id="prefs-language" disabled>
              <option value="en">English</option>
              <option value="ru">Русский</option>
            </select>
          </div>
          <div class="prefs__row prefs__row--switch">
            <input class="prefs__check" type="checkbox" id="prefs-auto" aria-describedby="prefs-auto-hint" disabled>
            <label class="prefs__label" for="prefs-auto" data-text="prefAutoLabel">${text('prefAutoLabel')}</label>
          </div>
          <p class="prefs__hint" id="prefs-auto-hint" data-text="prefAutoHint">${text('prefAutoHint')}</p>
          <p class="prefs__note" id="prefs-note" hidden></p>
        </div>
      </div>
      ${renderLiveNavigation()}
    </header>
    <main>
      <p class="notice" id="notice" role="status">${text('noticeConnecting')}</p>
      <noscript>
        <p class="notice">${text('noticeNoScript')}</p>
      </noscript>
      <div id="alert"></div>
      <section class="summary" id="summary" aria-label="${attribute('summaryLabel')}" data-label="summaryLabel" hidden>
        <div class="stat" id="stat-active">
          <span class="stat__label" data-text="statActiveLabel">${text('statActiveLabel')}</span>
          <span class="stat__value" id="stat-active-value">—</span>
          <span class="stat__hint" id="stat-active-hint">${text('statActiveHintNone')}</span>
        </div>
        <div class="stat">
          <span class="stat__label" data-text="statProfilesLabel">${text('statProfilesLabel')}</span>
          <span class="stat__value" id="stat-profiles">—</span>
          <span class="stat__hint" data-text="statProfilesHint">${text('statProfilesHint')}</span>
        </div>
        <div class="stat">
          <span class="stat__label" data-text="statSwitchesLabel">${text('statSwitchesLabel')}</span>
          <span class="stat__value" id="stat-switches">—</span>
          <span class="stat__hint" data-text="statSwitchesHint">${text('statSwitchesHint')}</span>
        </div>
        <div class="stat">
          <span class="stat__label" data-text="statUnattributedLabel">${text('statUnattributedLabel')}</span>
          <span class="stat__value" id="stat-unattributed">—</span>
          <span class="stat__hint" data-text="statUnattributedHint">${text('statUnattributedHint')}</span>
        </div>
      </section>
      <section class="section" id="profiles-section" aria-labelledby="profiles-title" hidden>
        <div class="section__head">
          <h2 class="section__title" id="profiles-title" data-text="profilesTitle">${text('profilesTitle')}</h2>
          <p class="section__note" data-text="profilesNote">${text('profilesNote')}</p>
        </div>
        <div class="next-panel" id="next-panel" hidden>
          <p class="next-panel__hint" id="next-hint" data-text="nextHint">${text('nextHint')}</p>
          <button class="button button--primary" type="button" id="next-button" data-text="nextAction" disabled>${text('nextAction')}</button>
        </div>
        <div id="profiles-body"></div>
      </section>
      <section class="section" id="log-section" aria-labelledby="log-title" hidden>
        <div class="section__head">
          <h2 class="section__title" id="log-title" data-text="logTitle">${text('logTitle')}</h2>
          <p class="section__note" data-text="logNote">${text('logNote')}</p>
        </div>
        <div id="log-body"></div>
      </section>
      <section class="section" id="launcher-section" aria-labelledby="launcher-title" hidden>
        <div class="empty">
          <p class="empty__title" id="launcher-title" data-text="launcherTitle">${text('launcherTitle')}</p>
          <p class="empty__text" data-text="launcherIntro">${text('launcherIntro')}</p>
          <ol class="empty__list">
            <li><span data-text="launcherStep1Prefix">${text('launcherStep1Prefix')}</span> <strong>dashboard-launch.html</strong> <span data-text="launcherStep1Suffix">${text('launcherStep1Suffix')}</span></li>
            <li data-text="launcherStep2">${text('launcherStep2')}</li>
            <li data-text="launcherStep3">${text('launcherStep3')}</li>
          </ol>
          <p class="empty__text" data-text="launcherNote">${text('launcherNote')}</p>
        </div>
      </section>
    </main>
    <footer class="footer">
      <p class="disclaimer" data-text="footerDisclaimer">${text('footerDisclaimer')}</p>
      <p class="footer__note" data-text="footerNote">${text('footerNote')}</p>
    </footer>
  </div>
  <script nonce="${safeNonce}">
(function () {
  'use strict';

  var POLL_MS = 2000;
  var NOTICE_HOLD_MS = 8000;
  /*
   * Abandoned-session expiry. A visible tab renews this window on every view
   * it accepts, so polling keeps the session open; only a hidden, failing,
   * malformed or halted tab ever reaches fifteen minutes and loses its data.
   */
  var SESSION_IDLE_MS = 900000;
  var LOG_PAGE_SIZE = 10;
  var ROUTES = {
    bootstrap: '/bootstrap',
    view: '/view',
    switching: '/switch',
    preferences: '/preferences',
    next: '/next'
  };
  var VIEW_KEYS = ${viewKeys};
  var SWITCH_KEYS = ${switchKeys};
  var REPLY_KEYS = ${replyKeys};
  var PREFERENCE_KEYS = ${preferenceKeys};
  var PREFERENCES_REPLY_KEYS = ${preferencesReplyKeys};
  var NEXT_KEYS = ${nextKeys};
  var NEXT_REPLY_KEYS = ${nextReplyKeys};
  var TEXT = ${textTable};

  var LANGUAGE_HEADER = 'X-Rotation-Language';
  var TRAVERSAL_HEADER = 'X-Rotation-Automatic-Traversal';

  var CAUSES = {
    quota: { en: 'ChatGPT limit', ru: 'Лимит ChatGPT', tone: 'warn' },
    'workspace-quota': { en: 'Workspace limit', ru: 'Лимит рабочего пространства', tone: 'warn' },
    'account-needs-auth': { en: 'Account sign-in required', ru: 'Требуется вход в аккаунт', tone: 'warn' },
    'account-invalid-user': { en: 'Invalid user', ru: 'Недопустимый пользователь', tone: 'warn' },
    'account-invalid-context': { en: 'Invalid sign-in context', ru: 'Недопустимый контекст входа', tone: 'warn' },
    'region-restricted': { en: 'Country or region block', ru: 'Ограничение по стране или региону', tone: 'danger' },
    forbidden: { en: 'Forbidden (403)', ru: 'Доступ запрещён (403)', tone: 'danger' },
    transport: { en: 'Network failure', ru: 'Сетевой сбой', tone: 'unknown' },
    timeout: { en: 'Timeout', ru: 'Тайм-аут', tone: 'unknown' },
    'rate-limit': { en: 'Generic rate limit (429)', ru: 'Общий лимит запросов (429)', tone: 'unknown' },
    'provider-error': { en: 'Provider error', ru: 'Ошибка провайдера', tone: 'unknown' },
    'auth-unconfirmed': { en: 'Sign-in unconfirmed', ru: 'Вход без подтверждения', tone: 'unknown' },
    'invalid-error': { en: 'Invalid error payload', ru: 'Некорректная ошибка в ответе', tone: 'unknown' },
    unknown: { en: 'Unknown cause', ru: 'Неизвестная причина', tone: 'unknown' }
  };

  var OUTCOMES = {
    observed: { en: 'Observed', ru: 'Наблюдение', tone: 'unknown' },
    stopped: { en: 'Rotation stopped', ru: 'Ротация остановлена', tone: 'danger' },
    suppressed: { en: 'Suppressed', ru: 'Подавлено', tone: 'unknown' },
    switched: { en: 'Switched', ru: 'Переключено', tone: 'ok' },
    'activation-failed': { en: 'Activation failed', ru: 'Активация не удалась', tone: 'danger' }
  };

  var SOURCES = {
    step: { en: 'step', ru: 'шаг' },
    execution: { en: 'execution', ru: 'выполнение' },
    tool: { en: 'tool', ru: 'инструмент' },
    compaction: { en: 'compaction', ru: 'уплотнение' },
    retry: { en: 'retry', ru: 'повтор' }
  };

  var REASONS = {
    quota: { en: 'Profile quotas', ru: 'Лимиты профилей' },
    account: { en: 'Account unavailability', ru: 'Недоступность аккаунтов' },
    mixed: { en: 'Quotas and accounts', ru: 'Лимиты и аккаунты' }
  };

  var SWITCH_KINDS = {
    manual: { en: 'Manual', ru: 'Вручную' },
    auto: { en: 'Automatic — failure', ru: 'Автоматически — сбой' },
    unknown: { en: 'Source not determined', ru: 'Источник не определён' }
  };

  var session = '';
  /*
   * Launch capability retained in this closure only, after the fragment was
   * cleared. It is used to re-bootstrap once per auth failure cycle; it is
   * never written to storage, cookies or the URL.
   */
  var launchCapability = '';
  var reauthInFlight = false;
  var reauthUsed = false;
  /*
   * True when a bootstrap attempt failed transiently (offline, 503 or another
   * non-auth error). The capability is kept and the next retry waits for the
   * tab to become visible, the network to come back or a user action; no timer
   * retries a failed bootstrap on its own.
   */
  var reconnectPending = false;
  var inFlight = 0;
  var viewSeq = 0;
  var appliedSeq = 0;
  var preferenceEpoch = 0;
  var noticeHoldUntil = 0;
  var idleDeadline = 0;
  var idleTimer = null;
  var timer = null;
  var busy = false;
  var saving = false;
  var halted = false;
  var view = null;
  var entries = [];
  var logPage = 0;
  var buttons = [];
  var renderedStamp = '';

  /*
   * Presentation state. 'preferenceReady' is true only after a view carried a
   * valid header pair; until then both values are unknown and every
   * preference control stays disabled. Language starts at English, which is
   * also what the server rendered, and is never reset by a bad header pair.
   */
  var currentLanguage = 'en';
  var preferenceReady = false;
  var automaticTraversal = false;

  /* Status and notice are stored as keys so a language change re-renders them. */
  var statusKey = 'statusConnecting';
  var statusVars = null;
  var statusTone = 'wait';
  var noticeKey = 'noticeConnecting';
  var noticeVars = null;

  function byId(id) { return document.getElementById(id); }

  function node(tag, className, label) {
    var element = document.createElement(tag);
    if (typeof className === 'string' && className !== '') {
      element.className = className;
    }
    if (label !== undefined && label !== null) {
      element.textContent = String(label);
    }
    return element;
  }

  function clear(target) {
    if (!target) return;
    while (target.firstChild) target.removeChild(target.firstChild);
  }

  function setText(id, label) {
    var element = byId(id);
    if (element) element.textContent = label;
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

  function t(key) {
    if (!own(TEXT, key)) return '';
    var entry = TEXT[key];
    return currentLanguage === 'ru' ? entry.ru : entry.en;
  }

  function format(key, vars) {
    var pattern = t(key);
    if (pattern === '') return '';
    return pattern.replace(/\\{([a-zA-Z0-9]+)\\}/g, function (match, name) {
      return isObject(vars) && own(vars, name) ? String(vars[name]) : '';
    });
  }

  function formatDate(at) {
    var date = new Date(at);
    if (isNaN(date.getTime())) return t('noData');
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

  /*
   * Static chrome carries a 'data-text' key for visible copy and 'data-label'
   * for aria labels, so one pass rewrites the whole frame after a language
   * change. Every value is written with textContent: no markup is parsed.
   */
  function applyChrome() {
    var root = document.documentElement;
    if (root && typeof root.setAttribute === 'function') {
      root.setAttribute('lang', currentLanguage);
    }
    document.title = t('docTitle');
    if (typeof document.querySelectorAll !== 'function') return;
    var texts = document.querySelectorAll('[data-text]');
    for (var index = 0; index < texts.length; index += 1) {
      var key = texts[index].getAttribute('data-text');
      var value = key ? t(key) : '';
      if (value !== '') texts[index].textContent = value;
    }
    var labels = document.querySelectorAll('[data-label]');
    for (var other = 0; other < labels.length; other += 1) {
      var labelKey = labels[other].getAttribute('data-label');
      var labelValue = labelKey ? t(labelKey) : '';
      if (labelValue !== '') labels[other].setAttribute('aria-label', labelValue);
    }
  }

  /** Applies a language and rewrites every rendered surface from it. */
  function applyLanguage(language) {
    currentLanguage = language === 'ru' ? 'ru' : 'en';
    applyChrome();
    if (view === null || halted) {
      renderNotice();
      return;
    }
    renderStatus();
    renderNotice();
    renderSummary();
    renderAlert();
    renderProfiles();
    renderLog();
    renderPreferenceControls();
  }

  function renderStatus() {
    setText('status-text', format(statusKey, statusVars));
    var pill = byId('status');
    if (!pill) return;
    pill.className =
      'live ' +
      (statusTone === 'ok' ? 'live--ok' : statusTone === 'error' ? 'live--error' : 'live--wait');
  }

  function setStatus(key, tone, vars) {
    statusKey = typeof key === 'string' && key !== '' ? key : 'statusConnecting';
    statusTone = tone === 'ok' || tone === 'error' ? tone : 'wait';
    statusVars = vars === undefined ? null : vars;
    renderStatus();
  }

  function renderNotice() {
    var element = byId('notice');
    if (!element) return;
    var message = noticeKey === '' ? '' : format(noticeKey, noticeVars);
    if (message === '') {
      element.textContent = '';
      element.hidden = true;
      return;
    }
    element.textContent = message;
    element.hidden = false;
  }

  function setNotice(key, vars) {
    noticeKey = typeof key === 'string' ? key : '';
    noticeVars = vars === undefined ? null : vars;
    renderNotice();
  }

  function holdNotice(key, vars) {
    setNotice(key, vars);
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
          return {
            status: response.status,
            ok: response.ok,
            data: data,
            response: response
          };
        },
        function () {
          return {
            status: response.status,
            ok: response.ok,
            data: null,
            response: response
          };
        }
      );
    });
  }

  /**
   * Reads the preference pair from an accepted /view response. Both headers
   * must be present and valid together; a missing 'headers.get', a missing
   * header or an out-of-range value returns null, which disables the
   * preference controls and leaves the current language alone.
   */
  function readPreferenceHeaders(response) {
    if (
      !response ||
      !response.headers ||
      typeof response.headers.get !== 'function'
    ) {
      return null;
    }
    var language = null;
    var traversal = null;
    try {
      language = response.headers.get(LANGUAGE_HEADER);
      traversal = response.headers.get(TRAVERSAL_HEADER);
    } catch (error) {
      return null;
    }
    if (language !== 'en' && language !== 'ru') return null;
    if (traversal !== '0' && traversal !== '1') return null;
    return {
      language: language,
      automaticTraversal: traversal === '1'
    };
  }

  /** Parses the complete preference record; an inexact payload is ignored. */
  function parsePreferenceReply(payload) {
    if (!isObject(payload)) return null;
    if (Object.keys(payload).length !== PREFERENCES_REPLY_KEYS.length) return null;
    if (!own(payload, 'language') || !own(payload, 'automaticTraversal')) {
      return null;
    }
    if (payload.language !== 'en' && payload.language !== 'ru') return null;
    if (typeof payload.automaticTraversal !== 'boolean') return null;
    return {
      language: payload.language,
      automaticTraversal: payload.automaticTraversal
    };
  }

  /**
   * Applies a server-confirmed preference record. Nothing here is optimistic:
   * the values come from a reply or from the view headers, never from the
   * control the user just touched.
   */
  function applyPreferences(preferences) {
    if (!isObject(preferences)) return;
    preferenceReady = true;
    automaticTraversal = preferences.automaticTraversal === true;
    renderedStamp = '';
    applyLanguage(preferences.language === 'ru' ? 'ru' : 'en');
  }

  /**
   * Drops every view request already in flight. Their replies no longer match
   * the counter, so a late poll cannot publish state that a write superseded.
   */
  function invalidatePolls() {
    viewSeq += 1;
    appliedSeq = viewSeq;
  }

  /**
   * Saves exactly one preference field. The body carries a single key, the
   * control stays disabled while the request runs, earlier polls are dropped
   * and there is no retry: a failure restores the controls to server state and
   * reports it, and the caller refreshes afterwards.
   */
  function savePreference(field, value) {
    if (halted) return;
    if (needsReconnect()) {
      recoverSession();
      return;
    }
    if (reauthInFlight || session === '' || view === null) return;
    if (busy || saving) {
      setNotice('noticePreferenceBusy');
      renderPreferenceControls();
      return;
    }
    if (!preferenceReady) {
      renderPreferenceControls();
      return;
    }
    var body;
    if (field === 'language') {
      if (value !== 'en' && value !== 'ru') return;
      body = { language: value };
    } else if (field === 'automaticTraversal') {
      body = { automaticTraversal: value === true };
    } else {
      return;
    }
    var keys = Object.keys(body);
    if (
      keys.length !== 1 ||
      keys[0] !== field ||
      PREFERENCE_KEYS.indexOf(field) < 0
    ) {
      return;
    }

    saving = true;
    preferenceEpoch += 1;
    invalidatePolls();
    setBusy(true);
    setNotice('noticePreferenceSaving');
    var bearer = session;

    post(ROUTES.preferences, body, bearer)
      .then(function (reply) {
        saving = false;
        setBusy(false);
        if (halted) return;
        if (reauthInFlight || reconnectPending) return;
        if (reply.status === 401 || reply.status === 403) {
          if (bearer !== session) return;
          if (hidden()) {
            pauseForSession();
            return;
          }
          haltInactiveSession();
          return;
        }
        reauthUsed = false;
        reconnectPending = false;
        var parsed = parsePreferenceReply(reply.data);
        if (parsed !== null) {
          applyPreferences(parsed);
          holdNotice('noticePreferencesSaved');
          refresh(true);
          return;
        }
        if (reply.status === 503) {
          setNotice('noticePreferencesUnavailable');
        } else {
          setNotice('noticePreferencesFailed');
        }
        renderPreferenceControls();
        refresh(true);
      })
      .catch(function () {
        saving = false;
        setBusy(false);
        if (halted) return;
        if (reauthInFlight || reconnectPending) return;
        if (idleExpired()) {
          expireSession();
          return;
        }
        setNotice('noticePreferencesFailed');
        renderPreferenceControls();
        refresh(true);
      });
  }

  /**
   * Validates one /next reply. Activation accepts a scheduled or ineligible
   * continuation, and 'not-requested' only when no continuation was asked for;
   * the terminal outcomes carry an optional recovery field. Anything else is a
   * mismatch and is never treated as success.
   */
  function parseNextReply(payload, resume) {
    if (!isObject(payload)) return null;
    var outcome = typeof payload.outcome === 'string' ? payload.outcome : '';
    var recovery = typeof payload.recovery === 'string' ? payload.recovery : '';
    if (outcome === 'activated') {
      if (recovery === 'scheduled' || recovery === 'ineligible') {
        return { outcome: outcome, recovery: recovery };
      }
      if (recovery === 'not-requested' && resume !== true) {
        return { outcome: outcome, recovery: recovery };
      }
      return null;
    }
    if (
      outcome === 'no-candidate' ||
      outcome === 'stale' ||
      outcome === 'failed' ||
      outcome === 'unavailable'
    ) {
      if (recovery !== '' && recovery !== 'not-requested') return null;
      return {
        outcome: outcome,
        recovery: recovery === '' ? 'not-requested' : recovery
      };
    }
    return null;
  }

  /** Copy key for a validated /next reply. */
  function nextMessage(payload, resume) {
    var reply = parseNextReply(payload, resume);
    if (reply === null) return 'nextMismatch';
    if (reply.outcome === 'activated') {
      if (reply.recovery === 'scheduled') return 'nextActivatedScheduled';
      if (reply.recovery === 'ineligible') return 'nextActivatedIneligible';
      return 'nextActivatedPlain';
    }
    if (reply.outcome === 'no-candidate') return 'nextNoCandidate';
    if (reply.outcome === 'stale') return 'nextStale';
    if (reply.outcome === 'failed') return 'nextFailed';
    return 'nextUnavailable';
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

  /** True when a retained capability can retry a bootstrap without reopening. */
  function needsReconnect() {
    return (
      !halted &&
      !reauthInFlight &&
      launchCapability !== '' &&
      (reconnectPending || session === '')
    );
  }

  /**
   * Defers a bootstrap while the tab is hidden. No request is sent from a
   * hidden tab: the retained capability is enough to retry once visibility,
   * the online event or a user action makes the page active again.
   */
  function pauseForSession() {
    reauthUsed = false;
    reconnectPending = true;
    session = '';
    idleDeadline = 0;
    stopTimer();
    stopIdle();
    setStatus('statusConnecting', 'wait');
    setNotice('');
  }

  function schedule() {
    if (
      halted ||
      hidden() ||
      reauthInFlight ||
      reconnectPending ||
      session === '' ||
      timer !== null
    ) {
      return;
    }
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
      if (hidden()) return;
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
    if (halted || reauthInFlight) return;
    if (hidden()) {
      stopIdle();
      return;
    }
    idleDeadline = 0;
    stopIdle();
    /* Idle expiry is a fresh failure cycle: allow one transparent re-bootstrap. */
    reauthUsed = false;
    recoverSession();
  }

  function refresh(force) {
    if (halted || reauthInFlight || reconnectPending) return;
    if (idleExpired()) {
      expireSession();
      return;
    }
    if (session === '') return;
    if (hidden()) return;
    if (inFlight > 0 && force !== true) return;
    var seq = viewSeq + 1;
    viewSeq = seq;
    var epoch = preferenceEpoch;
    var bearer = session;
    inFlight += 1;
    post(ROUTES.view, {}, bearer)
      .then(function (reply) {
        inFlight -= 1;
        if (halted) return;
        if (reauthInFlight || reconnectPending) return;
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
          if (bearer !== session) return;
          if (hidden()) {
            pauseForSession();
            return;
          }
          haltInactiveSession();
          return;
        }
        if (!reply.ok || !isObject(reply.data)) {
          setStatus('statusNoData', 'error');
          setNotice('noticeNoData');
          schedule();
          return;
        }
        reauthUsed = false;
        reconnectPending = false;
        releaseNotice();
        var failed = false;
        var applied = false;
        try {
          applied = apply(reply.data, reply.response, epoch) === true;
        } catch (error) {
          failed = true;
        }
        if (failed) {
          setStatus('statusRenderError', 'error');
          setNotice('noticeRenderFailed');
        } else if (applied && !hidden()) {
          /*
           * Activity is a current, accepted view in a visible tab: hidden,
           * stale, failed, malformed and expired replies never reach here.
           */
          renewIdle();
        }
        schedule();
      })
      .catch(function () {
        inFlight -= 1;
        if (halted) return;
        if (reauthInFlight || reconnectPending) return;
        if (idleExpired()) {
          expireSession();
          return;
        }
        setStatus('statusNoConnection', 'error');
        setNotice('noticeNoConnection');
        schedule();
      });
  }

  function onVisibility() {
    if (hidden()) {
      stopTimer();
      stopIdle();
      return;
    }
    if (halted || reauthInFlight) return;
    if (needsReconnect()) {
      reauthUsed = false;
      recoverSession();
      return;
    }
    if (idleExpired()) {
      expireSession();
      return;
    }
    if (session === '' || inFlight > 0) return;
    stopTimer();
    refresh();
  }

  function onOnline() {
    if (halted || reauthInFlight || hidden()) return;
    if (needsReconnect()) {
      reauthUsed = false;
      recoverSession();
      return;
    }
    if (idleExpired()) {
      expireSession();
      return;
    }
    if (session === '' || inFlight > 0) return;
    stopTimer();
    refresh();
  }

  function halt() {
    halted = true;
    inFlight = 0;
    reauthInFlight = false;
    reauthUsed = false;
    reconnectPending = false;
    launchCapability = '';
    stopTimer();
    stopIdle();
    session = '';
    idleDeadline = 0;
    renderedStamp = '';
    noticeHoldUntil = 0;
    saving = false;
    view = null;
    entries = [];
    logPage = 0;
    buttons = [];
    setStatus('statusSessionEnded', 'error');
    setNotice('noticeReconnect');
    clear(byId('profiles-body'));
    clear(byId('log-body'));
    clear(byId('alert'));
    hide('summary');
    hide('profiles-section');
    hide('log-section');
    renderPreferenceControls();
    show('launcher-section');
  }

  /**
   * Transparent re-authentication. One 401/403 or idle expiry starts a failure
   * cycle: the capability retained in this closure is exchanged once for a
   * fresh bearer, then polling and actions resume. A second auth failure before
   * any accepted view, or a capability rejected by the server, ends the cycle
   * with the neutral reconnect notice. A transient failure (offline, 503 or
   * another non-auth error) keeps the capability and pauses instead: the next
   * retry happens only on visibility, the online event or a user action, never
   * on a timer and never in a tight loop.
   */
  function recoverSession() {
    if (halted || reauthInFlight) return;
    if (hidden()) {
      pauseForSession();
      return;
    }
    if (reauthUsed || launchCapability === '') {
      halt();
      return;
    }
    reauthUsed = true;
    reauthInFlight = true;
    reconnectPending = false;
    stopTimer();
    stopIdle();
    invalidatePolls();
    session = '';
    idleDeadline = 0;
    setStatus('statusConnecting', 'wait');
    setNotice('');
    post(ROUTES.bootstrap, {}, launchCapability)
      .then(function (reply) {
        reauthInFlight = false;
        if (halted) return;
        if (
          reply.status === 400 ||
          reply.status === 401 ||
          reply.status === 403
        ) {
          halt();
          return;
        }
        if (
          !reply.ok ||
          !isObject(reply.data) ||
          typeof reply.data.token !== 'string' ||
          reply.data.token === ''
        ) {
          reauthUsed = false;
          reconnectPending = true;
          stopTimer();
          stopIdle();
          setStatus('statusServerUnavailable', 'error');
          setNotice('noticeBootstrapFailed');
          return;
        }
        reconnectPending = false;
        session = reply.data.token;
        if (hidden()) {
          reauthUsed = false;
          stopIdle();
          idleDeadline = 0;
          setStatus('statusConnecting', 'wait');
          return;
        }
        renewIdle();
        setStatus('statusConnecting', 'ok');
        refresh(true);
      })
      .catch(function () {
        reauthInFlight = false;
        if (halted) return;
        reauthUsed = false;
        reconnectPending = true;
        session = '';
        stopTimer();
        stopIdle();
        idleDeadline = 0;
        setStatus('statusNoConnection', 'error');
        setNotice('noticeNoPrelaunchReply');
      });
  }

  /** A session auth failure is recoverable while the launch capability lasts. */
  function haltInactiveSession() {
    recoverSession();
  }

  /**
   * Applies one /view payload and reports acceptance. Returns true only when
   * the reply carried a usable data object and the view reached the page; a
   * malformed payload returns false, and a render failure propagates to the
   * caller. Only true counts as activity for the session window.
   *
   * Preference headers are read only from a reply that belongs to the current
   * write epoch and only while no save or switch owns the controls, so a poll
   * issued before a save can never publish a superseded preference.
   */
  function apply(rawView, response, epoch) {
    var picked = pick(rawView, VIEW_KEYS);
    if (!isObject(picked.data)) return false;
    var data = picked.data;
    view = {
      data: data,
      profiles: Array.isArray(picked.profiles) ? picked.profiles : [],
      revision: typeof picked.revision === 'string' ? picked.revision : '',
      recoverable: picked.recoverable === true
    };
    entries = mergeEntries(data, Array.isArray(picked.history) ? picked.history : []);
    setStatus('statusConnected', 'ok', { time: formatDate(Date.now()) });

    var languageChanged = false;
    if (!busy && !saving && typeof epoch === 'number' && epoch === preferenceEpoch) {
      var snapshot = readPreferenceHeaders(response);
      if (snapshot === null) {
        preferenceReady = false;
      } else {
        preferenceReady = true;
        automaticTraversal = snapshot.automaticTraversal === true;
        if (snapshot.language !== currentLanguage) {
          currentLanguage = snapshot.language;
          languageChanged = true;
        }
      }
    }
    if (languageChanged) applyChrome();

    var stamp = stampOf(picked);
    if (stamp !== '' && stamp === renderedStamp && !busy && !languageChanged) {
      return true;
    }
    show('summary');
    show('profiles-section');
    show('log-section');
    hide('launcher-section');
    renderSummary();
    renderAlert();
    renderProfiles();
    renderLog();
    renderPreferenceControls();
    renderedStamp = busy ? '' : stamp;
    return true;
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
    setText('stat-active-value', active === null ? t('statActiveNone') : '#' + active);
    setText(
      'stat-active-hint',
      active === null
        ? t('statActiveHintNone')
        : known
          ? t('statActiveHintCurrent')
          : t('statActiveHintMissing')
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
    alert.appendChild(node('p', 'alert__title', t('alertTitle')));
    alert.appendChild(
      node(
        'p',
        'alert__text',
        format('alertText', {
          time: formatDate(newest.at),
          reason: reasonLabel(newest.reason),
          count: String(newest.profiles)
        })
      )
    );
    slot.appendChild(alert);
  }

  function reasonLabel(reason) {
    var entry = own(REASONS, reason) ? REASONS[reason] : REASONS.mixed;
    var label = currentLanguage === 'ru' ? entry.ru : entry.en;
    return label.toLowerCase();
  }

  function sourceLabel(key) {
    if (!own(SOURCES, key)) return '';
    var entry = SOURCES[key];
    return currentLanguage === 'ru' ? entry.ru : entry.en;
  }

  function liveLabel(live) {
    if (!live || typeof live.label !== 'string') return '';
    return live.label.trim();
  }

  function blockReason(isActive, live) {
    if (isActive) return t('blockActive');
    if (!live) return t('blockMissing');
    if (live.selectable !== true) return t('blockUnselectable');
    return '';
  }

  function countField(label, value, danger) {
    var wrap = node('div', danger ? 'count count--danger' : 'count');
    wrap.appendChild(node('dt', null, label));
    wrap.appendChild(node('dd', null, value));
    return wrap;
  }

  function actionButton(label, primary, target, resume, blockedReason) {
    var button = node(
      'button',
      primary ? 'button button--primary' : 'button',
      label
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
    renderPreferenceControls();
  }

  /** True only when the server confirmed that automatic traversal is off. */
  function manualTraversal() {
    return preferenceReady && !automaticTraversal;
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
    var heading = node('h3', null, format('profileTitle', { number: String(number) }));
    heading.id = 'live-profile-' + number;
    element.setAttribute('aria-labelledby', heading.id);

    var head = node('header', 'profile__head');
    var title = node('div', 'profile__title');
    title.appendChild(heading);
    var label = liveLabel(live);
    if (label !== '') title.appendChild(node('span', 'profile__label', label));
    if (isActive) {
      title.appendChild(node('span', 'badge badge--active', t('profileActive')));
    }
    head.appendChild(title);

    var last = node('p', 'profile__last');
    last.appendChild(
      node('span', 'profile__last-label', t('profileLastLabel'))
    );
    last.appendChild(
      node(
        'span',
        'profile__last-value',
        usage && typeof usage.lastUsedAt === 'number'
          ? formatDate(usage.lastUsedAt)
          : t('profileNeverUsed')
      )
    );
    head.appendChild(last);
    element.appendChild(head);

    var counts = node('dl', 'counts');
    counts.appendChild(countField(t('profileRequests'), usage ? count(usage.requests) : '—', false));
    var errors = usage && typeof usage.errors === 'number' ? usage.errors : null;
    counts.appendChild(
      countField(t('profileErrors'), usage ? count(usage.errors) : '—', errors !== null && errors > 0)
    );
    element.appendChild(counts);

    /*
     * With automatic traversal off the single "next working profile" action is
     * the only switch affordance, so the cards carry no buttons at all. When
     * the preference pair is unknown the shell keeps the per-profile switches,
     * exactly as it behaved before preferences existed.
     */
    if (manualTraversal()) return element;

    var reason = blockReason(isActive, live);
    var actions = node('div', 'actions');
    actions.appendChild(actionButton(t('actionSwitch'), false, number, false, reason));
    if (view && view.recoverable === true) {
      actions.appendChild(
        actionButton(t('actionSwitchResume'), true, number, true, reason)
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

  function pager(page, pageCount, labelKey, onSelect) {
    var nav = node('nav', 'pager');
    nav.setAttribute('aria-label', t(labelKey));
    nav.tabIndex = -1;
    var previous = node('button', 'pager__step', t('pagerBack'));
    previous.type = 'button';
    previous.disabled = page <= 0;
    previous.addEventListener('click', function () {
      onSelect(page - 1);
    });
    nav.appendChild(previous);
    nav.appendChild(
      node(
        'span',
        'pager__count',
        format('pagerPage', { page: String(page + 1), pageCount: String(pageCount) })
      )
    );
    var next = node('button', 'pager__step', t('pagerForward'));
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
      empty.appendChild(node('p', 'empty__title', t('profilesEmptyTitle')));
      empty.appendChild(
        node('p', 'empty__text', t('profilesEmptyText'))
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
    return number === null ? t('profileUnknown') : '#' + number;
  }

  function switchLabel(kind) {
    var entry = own(SWITCH_KINDS, kind) ? SWITCH_KINDS[kind] : SWITCH_KINDS.unknown;
    return currentLanguage === 'ru' ? entry.ru : entry.en;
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
        format('logRoute', {
          from: profileWord(entry.from),
          to: profileWord(entry.to)
        })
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
    var cause = own(CAUSES, entry.cause) ? CAUSES[entry.cause] : CAUSES.unknown;
    var outcome = own(OUTCOMES, entry.outcome)
      ? OUTCOMES[entry.outcome]
      : OUTCOMES.observed;
    var causeLabel = currentLanguage === 'ru' ? cause.ru : cause.en;
    var outcomeLabel = currentLanguage === 'ru' ? outcome.ru : outcome.en;

    var item = node('li', 'switch switch--log');
    item.appendChild(timeNode(entry.at));
    var kind = node('span', 'switch__kind');
    kind.appendChild(node('span', 'badge badge--' + cause.tone, causeLabel));
    item.appendChild(kind);

    var detail = node('span', 'switch__detail');
    if (entry.profile === null) {
      detail.appendChild(node('span', 'sr-only', t('profileUnknown')));
      var placeholder = node('span', 'pill pill--empty', '—');
      placeholder.setAttribute('aria-hidden', 'true');
      detail.appendChild(placeholder);
    } else {
      detail.appendChild(node('span', 'pill', '#' + entry.profile));
    }
    var labels = [];
    for (var index = 0; index < entry.sources.length; index += 1) {
      var one = sourceLabel(entry.sources[index]);
      if (one !== '') labels.push(one);
    }
    if (labels.length > 0) {
      detail.appendChild(
        node('span', 'switch__sources', format('logSources', { sources: labels.join(', ') }))
      );
    }
    item.appendChild(detail);

    var outcomeWrap = node('span', 'switch__outcome');
    outcomeWrap.appendChild(node('span', 'sr-only', t('srOutcome')));
    outcomeWrap.appendChild(
      node('span', 'badge badge--' + outcome.tone, outcomeLabel)
    );
    item.appendChild(outcomeWrap);
    return item;
  }

  function exhaustedRow(entry) {
    var item = node('li', 'switch switch--log switch--alert');
    item.appendChild(timeNode(entry.at));
    var kind = node('span', 'switch__kind');
    kind.appendChild(
      node('span', 'badge badge--danger', t('logExhausted'))
    );
    item.appendChild(kind);
    var detail = node('span', 'switch__detail');
    detail.appendChild(
      node('span', 'switch__sources', format('logReason', { reason: reasonLabel(entry.reason) }))
    );
    detail.appendChild(
      node('span', 'switch__sources', format('logAffected', { count: String(entry.profiles) }))
    );
    item.appendChild(detail);
    var outcomeWrap = node('span', 'switch__outcome');
    outcomeWrap.appendChild(
      node('span', 'badge badge--danger', t('logStopped'))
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
      empty.appendChild(node('p', 'empty__title', t('logEmptyTitle')));
      empty.appendChild(
        node('p', 'empty__text', t('logEmptyText'))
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
      host.appendChild(pager(logPage, pageCount, 'pagerLog', goLogPage));
    }
  }

  /**
   * Renders the preference panel and the single next-profile action from
   * server state. It also restores the controls after a failed save, because
   * nothing is applied optimistically: the select and the checkbox always show
   * the last confirmed values.
   */
  function renderPreferenceControls() {
    var panel = byId('prefs-panel');
    var select = byId('prefs-language');
    var toggle = byId('prefs-auto');
    var note = byId('prefs-note');
    var nextPanel = byId('next-panel');
    var nextButton = byId('next-button');
    var live = view !== null && !halted;
    var ready = preferenceReady && live;
    var locked = busy || saving || halted || !ready;

    if (panel) panel.hidden = !live;
    if (select) {
      select.disabled = locked;
      select.value = currentLanguage;
    }
    if (toggle) {
      toggle.checked = automaticTraversal;
      toggle.disabled = locked;
    }
    if (note) {
      if (ready) {
        note.textContent = '';
        note.hidden = true;
      } else if (live) {
        note.textContent = t('prefsUnavailable');
        note.hidden = false;
      } else {
        note.textContent = '';
        note.hidden = true;
      }
    }

    var manual = live && preferenceReady && !automaticTraversal;
    if (nextPanel) nextPanel.hidden = !manual;
    if (nextButton) {
      nextButton.disabled =
        !manual ||
        locked ||
        view === null ||
        typeof view.revision !== 'string' ||
        view.revision === '';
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
      if (recovery === 'scheduled') return 'switchScheduled';
      if (recovery === 'ineligible') {
        return resume ? 'switchIneligibleResume' : 'switchDone';
      }
      return 'switchDone';
    }
    if (outcome === 'already-active') return 'switchAlreadyActive';
    if (outcome === 'stale') return 'switchStale';
    if (outcome === 'busy') return 'switchBusy';
    if (outcome === 'unavailable') return 'switchUnavailable';
    if (outcome === 'failed') return 'switchFailed';
    return 'switchSent';
  }

  function submit(target, resume) {
    if (halted) return;
    if (needsReconnect()) {
      recoverSession();
      return;
    }
    if (busy || reauthInFlight || session === '' || view === null) return;
    if (typeof target !== 'number' || !isFinite(target)) return;

    var body = { target: target, revision: view.revision, resume: resume === true };
    var keys = Object.keys(body);
    var exact = keys.length === SWITCH_KEYS.length;
    for (var index = 0; exact && index < SWITCH_KEYS.length; index += 1) {
      exact = keys[index] === SWITCH_KEYS[index];
    }
    if (!exact) {
      setNotice('noticeBadSwitchBody');
      return;
    }

    setBusy(true);
    invalidatePolls();
    setNotice(resume ? 'noticeSwitchingResume' : 'noticeSwitching');
    var bearer = session;

    post(ROUTES.switching, body, bearer)
      .then(function (reply) {
        setBusy(false);
        if (halted) return;
        if (reauthInFlight || reconnectPending) return;
        if (reply.status === 401 || reply.status === 403) {
          if (bearer !== session) return;
          if (hidden()) {
            pauseForSession();
            return;
          }
          haltInactiveSession();
          return;
        }
        reauthUsed = false;
        reconnectPending = false;
        var payload = pick(reply.data, REPLY_KEYS);
        if (isObject(payload) && typeof payload.outcome === 'string') {
          if (payload.outcome === 'activated' || payload.outcome === 'already-active') {
            renewIdle();
          }
          holdNotice(switchMessage(payload, resume));
          refresh(true);
          return;
        }
        if (reply.status === 409) {
          setNotice('noticeSwitchStale409');
          refresh(true);
          return;
        }
        if (!reply.ok) {
          setNotice('noticeSwitchHttpError', { status: String(reply.status) });
          refresh(true);
          return;
        }
        setNotice('noticeSwitchSent');
        refresh(true);
      })
      .catch(function () {
        setBusy(false);
        if (halted) return;
        if (reauthInFlight || reconnectPending) return;
        if (idleExpired()) {
          expireSession();
          return;
        }
        setNotice('noticeSwitchNoReply');
      });
  }

  /**
   * Advances to the next working profile when automatic traversal is off. The
   * body is exactly the view revision plus the explicit resume flag, and the
   * request never tests a quota: the reply says whether a continuation was
   * scheduled, and the plain activation message states that quota is unverified.
   */
  function submitNext() {
    if (halted) return;
    if (needsReconnect()) {
      recoverSession();
      return;
    }
    if (busy || reauthInFlight || session === '' || view === null) return;
    if (!manualTraversal()) return;

    var body = { revision: view.revision, resume: view.recoverable === true };
    var keys = Object.keys(body);
    var exact = keys.length === NEXT_KEYS.length;
    for (var index = 0; exact && index < NEXT_KEYS.length; index += 1) {
      exact = keys[index] === NEXT_KEYS[index];
    }
    if (!exact) {
      setNotice('noticeBadNextBody');
      return;
    }

    setBusy(true);
    invalidatePolls();
    setNotice('noticeNextSwitching');
    var bearer = session;

    post(ROUTES.next, body, bearer)
      .then(function (reply) {
        setBusy(false);
        if (halted) return;
        if (reauthInFlight || reconnectPending) return;
        if (reply.status === 401 || reply.status === 403) {
          if (bearer !== session) return;
          if (hidden()) {
            pauseForSession();
            return;
          }
          haltInactiveSession();
          return;
        }
        reauthUsed = false;
        reconnectPending = false;
        if (parseNextReply(reply.data, body.resume) !== null) {
          holdNotice(nextMessage(reply.data, body.resume));
          refresh(true);
          return;
        }
        if (reply.status === 409) {
          setNotice('noticeNextStale');
          refresh(true);
          return;
        }
        if (reply.status === 503) {
          setNotice('noticeNextUnavailable');
          refresh(true);
          return;
        }
        setNotice('noticeNextMismatch');
        refresh(true);
      })
      .catch(function () {
        setBusy(false);
        if (halted) return;
        if (reauthInFlight || reconnectPending) return;
        if (idleExpired()) {
          expireSession();
          return;
        }
        setNotice('noticeNextNoReply');
        refresh(true);
      });
  }

  function start(capability) {
    launchCapability = typeof capability === 'string' ? capability : '';
    if (launchCapability === '') {
      setStatus('statusNotConnected', 'error');
      setNotice('noticeReconnect');
      return;
    }
    reauthInFlight = true;
    reauthUsed = false;
    reconnectPending = false;
    setStatus('statusConnecting', 'wait');
    post(ROUTES.bootstrap, {}, launchCapability)
      .then(function (reply) {
        reauthInFlight = false;
        if (halted) return;
        if (
          reply.status === 400 ||
          reply.status === 401 ||
          reply.status === 403
        ) {
          launchCapability = '';
          reconnectPending = false;
          setStatus('statusNotConnected', 'error');
          setNotice('noticeReconnect');
          return;
        }
        if (
          !reply.ok ||
          !isObject(reply.data) ||
          typeof reply.data.token !== 'string' ||
          reply.data.token === ''
        ) {
          reconnectPending = true;
          stopIdle();
          idleDeadline = 0;
          setStatus('statusServerUnavailable', 'error');
          setNotice('noticeBootstrapFailed');
          return;
        }
        reconnectPending = false;
        session = reply.data.token;
        if (hidden()) {
          stopIdle();
          idleDeadline = 0;
          setStatus('statusConnecting', 'wait');
          return;
        }
        renewIdle();
        setStatus('statusConnecting', 'ok');
        refresh();
      })
      .catch(function () {
        reauthInFlight = false;
        if (halted) return;
        reconnectPending = true;
        stopIdle();
        idleDeadline = 0;
        setStatus('statusNoConnection', 'error');
        setNotice('noticeNoPrelaunchReply');
      });
  }

  var languageSelect = byId('prefs-language');
  if (languageSelect && typeof languageSelect.addEventListener === 'function') {
    languageSelect.addEventListener('change', function () {
      savePreference('language', languageSelect.value);
    });
  }

  var traversalToggle = byId('prefs-auto');
  if (traversalToggle && typeof traversalToggle.addEventListener === 'function') {
    traversalToggle.addEventListener('change', function () {
      savePreference('automaticTraversal', traversalToggle.checked === true);
    });
  }

  var nextAction = byId('next-button');
  if (nextAction && typeof nextAction.addEventListener === 'function') {
    nextAction.addEventListener('click', function () {
      submitNext();
    });
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibility);
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('online', onOnline);
  }

  applyChrome();
  start(takeLaunch());
})();
  </script>
</body>
</html>`
}
