# opencode-gpt-rotation

Плагин OpenCode V2, который автоматически переключает активный OpenAI OAuth-профиль при явном исчерпании квоты и продолжает прерванную работу в той же сессии.

- ID плагина: `opencode-gpt-rotation` (`index.ts:293`).
- Проверено на OpenCode V2 Desktop 2.5.1. Плагин использует внутренние API и события OpenCode V2, на других версиях поведение не гарантируется.
- Это объединённая версия: поведение версии друга (ротация, цепочка, кулдауны, продолжение) плюс локальные патчи (пул `codex-pool`, fallback-ротация, защита от злоупотреблений, флаги).

## Требования

- Windows, macOS или Linux.
- Аккаунты уже подключены через OAuth в OpenCode. API-ключи и профили, требующие повторного входа, в ротации не участвуют.
- Плагин не работает с паролями и токенами: он только активирует уже подключённый профиль штатным API (`ctx.credential.activate`).

## Установка

Папка установки: `~/.config/opencode/plugins/opencode-gpt-rotation`, на Windows `%USERPROFILE%\.config\opencode\plugins\opencode-gpt-rotation`.

```bash
mkdir -p ~/.config/opencode/plugins
cp -R opencode-gpt-rotation ~/.config/opencode/plugins/opencode-gpt-rotation
```

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\opencode\plugins" | Out-Null
Copy-Item -Recurse -Force .\opencode-gpt-rotation "$env:USERPROFILE\.config\opencode\plugins\opencode-gpt-rotation"
```

Запись в `opencode.json` не нужна: всё, что лежит в `plugins/`, подхватывается автоматически. После копирования перезапустите OpenCode или выполните `/reload`.

Проверка:

```bash
opencode plugin list
opencode api get /api/plugin
```

В списке должна быть запись `opencode-gpt-rotation` со статусом `active`.

### Обновление со старого `openai-oauth-rotation`

> **Важно.** Старый плагин имеет в коде другой `id` — `openai-oauth-rotation`. Пока он лежит в каталоге плагинов, оба плагина работают одновременно и мешают друг другу (двойные активации, гонки ротации). Перед установкой этой версии старый плагин нужно **убрать** из каталога плагинов.

```bash
grep -rl "id: 'openai-oauth-rotation'" ~/.config/opencode/plugins
mv ~/.config/opencode/plugins/openai-oauth-rotation ~/opencode-plugins-old/
```

На Windows — `Move-Item "$env:USERPROFILE\.config\opencode\plugins\openai-oauth-rotation" "$env:USERPROFILE\opencode-plugins-old\"`.

Каталог данных `OpenCodeRotation` (журнал, статистика, `guard.json`) общий для обеих версий и при обновлении **не удаляется**: номера профилей `#N` и накопленная статистика сохраняются.

### Предусловие для Codex pool (рекомендуется)

`oc-codex-multi-auth` по умолчанию сам перебирает свои аккаунты и может держать запрос до ~10 минут, прежде чем вернуть 429. Чтобы плагин переключался сразу, отключите это в `~/.opencode/openai-codex-auth-config.json` (Windows: `C:\Users\<you>\.opencode\openai-codex-auth-config.json`):

```json
{
  "retryAllAccountsRateLimited": false
}
```

После изменения перезапустите OpenCode.

## Что делает

- **Ротация по квоте.** Переключает активный OAuth-профиль только при явной ошибке квоты: `provider.chatgpt-limit` и `provider.chatgpt-workspace-limit` на любом профиле `openai`, плюс `provider.rate-limit` — **только** на профиле `codex-pool` (так OpenCode отдаёт `all_accounts_rate_limited` от пула). Прочие 429, таймауты и сетевые ошибки квотой не считаются (`policy.ts:167-256`).
- **Логическая группировка `codex-pool`.** Все host-креденшелы пула — `codex-multi-*`, `chatgpt-browser`, `chatgpt-headless` — это **один** профиль `codex-pool`; каждый `chatgpt-token-sharing` остаётся отдельным профилем. Тип метода определяется через `ctx.integration.connection.resolve` (не по имени аккаунта).
- **Детерминированный порядок обхода.** Пронумерованные профили идут по возрастанию своих номеров из `usage.json`, остальные — после них в порядке id; обход круговой, начинается строго после текущего профиля, пропускает исключённые и заблокированные (`policy.ts:338-403`).
- **Цепочка и кулдауны** (логика версии друга): кулдаун переключений 60 с, свежесть наблюдения 120 с, окно цепочки 120 с. Профиль, только что подтверждённый как активированный, может один раз обойти кулдаун и продолжить цепочку; завершённый ход или ручное переключение сбрасывают цепочку (`policy.ts:113-156`, `index.ts:3382-3403`).
- **Автопродолжение.** После подтверждённого переключения: `/goal resume`, если был приостановлен goal, вызванный этим сбоем, иначе одно сообщение-восстановление в ту же сессию (`openaiOAuthRecovery` в метаданных). Синтетические сообщения `<background-result …>` считаются пользовательскими и служат границей хода. Окно восстановления — 30 с от сбоя.
- **Fallback-ротация.** Если сбой не удалось сопоставить с конкретным запросом (ambiguous / unmatched), плагин всё равно ротирует — от текущего активного профиля (`index.ts:3193-3334`).
- **Транзиентная ошибка пула.** `provider.auth` с текстом `api.responses.write` сразу после активации пула — это не квота: одна проверка-продолжение через ~2 с без ротации, потому что OpenCode ещё перезагружает провайдер пула (`index.ts:3051-3083`, `CODEX_POOL_SETTLE_MS = 2000`).
- **Автовозврат с пула.** Пока `codex-pool` активен и ошибок нет, повода для ротации нет, поэтому после освобождения сессий (нет активных отслеживаемых OpenAI-сессий) плагин сам активирует первый доступный `chatgpt-token-sharing` профиль: одна активация, без исключений, кулдауна и сообщения о продолжении (`index.ts:2582-2641`).
- **Совместимость путей.** Windows / macOS / Linux, права «только владелец», атомарная запись.

## Защита от злоупотреблений (anti-abuse)

- **Guard отозванного входа.** Если OpenCode сообщает `provider.auth` со словами «sign-in has expired or was revoked» / «Connect again», id этого креденшела сохраняется в `OpenCodeRotation/guard.json` и исключается из кандидатов примерно на 365 дней, а плагин сразу ротирует на следующий профиль синтетическим сбоем `provider.auth-revoked`. Событие `credential.updated` (свежий вход) снимает блокировку и чистит файл (`index.ts:3091-3128`, `guard.ts`). В `guard.json` только id креденшелов — без почты и токенов.
- **Экспоненциальная выдержка с джиттером.** Каждый подряд идущий сбой одного профиля увеличивает его окно исключения: 1x, 2x, 4x и дальше плоско (множитель не больше 4), с потолком 24 ч и детерминированным джиттером 0–15 % (хеш от id и момента) (`policy.ts:500-539`).
- **Кулдаун переключений** 60 с: повторные сбои не превращаются в шторм активаций.
- **Никакого автовозврата в середине запроса.** Возврат с пула выполняется только когда отслеживаемых OpenAI-сессий не осталось, и никогда при занятом gate (`index.ts:2582-2587`, `3446-3448`).
- **Ранний expiry не продлевается.** Повторный сбой внутри уже открытого окна не сдвигает срок: сохраняется самый ранний из двух, поэтому преждевременные ретраи не отодвигают реальное время сброса лимита (`policy.ts:739-752`).
- **Fail closed.** Неизвестные формы данных, дубликаты в инвентаре, гонки и ambiguous-результаты ведут к отказу от ротации, а не к угадыванию.

## Флаги

Все флаги необязательные и по умолчанию **включены**. Значение `0` или `false` (без учёта регистра, с обрезкой пробелов) выключает флаг; отсутствующая или пустая переменная оставляет значение по умолчанию (`flags.ts:27-45`). Мастер-выключатель `OPENAI_OAUTH_PATCHES=0` возвращает поведение версии друга целиком, не трогая её собственные возможности.

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `OPENAI_OAUTH_PATCHES` | вкл | мастер-выключатель всех локальных патчей |
| `OPENAI_OAUTH_CODEX_POOL` | вкл | логический профиль `codex-pool` и активация пула |
| `OPENAI_OAUTH_FALLBACK_ROTATION` | вкл | ротация от текущего активного профиля при ambiguous/unmatched |
| `OPENAI_OAUTH_POOL_SCOPE_RECOVERY` | вкл | выдержка 2 с для пула и повтор `provider.auth` + `api.responses.write` |
| `OPENAI_OAUTH_PREFER_TOKEN_SHARING` | вкл | автовозврат с `codex-pool` на `chatgpt-token-sharing` |
| `OPENAI_OAUTH_SYNTHETIC_USER` | вкл | `<background-result …>` считается пользовательским сообщением |
| `OPENAI_OAUTH_ANTIABUSE` | вкл | зонт для двух флагов ниже |
| `OPENAI_OAUTH_AUTH_GUARD` | вкл | блокировка и обход отозванного входа (`guard.json`) |
| `OPENAI_OAUTH_BACKOFF` | вкл | экспоненциальное окно исключения с джиттером |
| `OPENAI_OAUTH_ROTATION_EXCLUSION_MS` | `18000000` (5 ч); при `OPENAI_OAUTH_PATCHES=0` — `1800000` (30 мин) | окно исключения профиля, положительное целое в мс |
| `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` | `30000`; при `OPENAI_OAUTH_PATCHES=0` — `5000` | окно автопродолжения, положительное целое в мс |

Числовые переменные: нечисловое, неположительное или пустое значение заменяется значением по умолчанию. Флаги читаются при каждом вызове, поэтому для смены значения достаточно перезагрузки плагина.

## Журнал, статистика и пути

Каталог `OpenCodeRotation`:

- Windows: `%LOCALAPPDATA%\OpenCodeRotation` (обычно `C:\Users\<you>\AppData\Local\OpenCodeRotation`)
- macOS: `~/Library/Logs/OpenCodeRotation`
- Linux: `~/.local/state/OpenCodeRotation` (или `$XDG_STATE_HOME/OpenCodeRotation`)

| Файл | Что внутри |
|---|---|
| `rotation.log` | переключения и причины отказов; при 256 КБ уходит в `rotation.log.1` |
| `usage.json` | статистика по профилям: номера `#N`, запросы, ошибки, токены; id креденшелов хранятся как SHA-256 с локальной солью |
| `usage.html` | статическая панель (перерисовывается по `usage.json`, без JavaScript) |
| `guard.json` | id креденшелов с отозванным входом (только id) |

Уведомления о переключении отправляются только в macOS (`osascript`); на Windows и Linux их нет. Номера `#N` постоянные, почты и идентификаторы в журнал не попадают.

## Ограничения

- Работает только с провайдером `openai`.
- Лимиты token-sharing аккаунтов недоступны через API: плагин реагирует только на факт ошибки, а не на остаток квоты.
- Если все профили исчерпаны, ротация останавливается и ждёт истечения исключений; ручного переключения плагин не делает.
- Сразу после активации `codex-pool` возможна преходящая ошибка `provider.auth` про `api.responses.write`: она повторяется через ~2 с без ротации.
- Статистика — оценка по событиям OpenCode, а не данные биллинга OpenAI; часть запросов попадает в `unattributed`.
- Внутренние имена событий и API OpenCode V2 могут меняться между версиями.

## Диагностика

```powershell
Get-Content "$env:LOCALAPPDATA\OpenCodeRotation\rotation.log" -Tail 20
Start-Process "$env:LOCALAPPDATA\OpenCodeRotation\usage.html"
```

```bash
tail -n 20 ~/Library/Logs/OpenCodeRotation/rotation.log
open ~/Library/Logs/OpenCodeRotation/usage.html
```

Успешное переключение:

```text
2026-01-01T10:00:00.000Z quota activated from=#1 to=#2 verified=#2
2026-01-01T10:00:30.000Z recovery reason=prompt-returned
```

| `reason=` | Что значит |
|---|---|
| `cooldown` | с прошлого переключения прошло меньше 60 с |
| `stale` | наблюдение устарело (старше 120 с) или профиль уже сменился |
| `unavailable` | нет доступного кандидата либо порт не вернул данные |
| `busy` | параллельная ротация уже идёт |
| `ambiguous`, `unmatched*`, `retired`, `quarantine` | событие нельзя однозначно сопоставить с запросом; ротация подавлена |

Частые причины отсутствия переключений:

- В каталоге плагинов остался старый `openai-oauth-rotation` — уберите его и выполните `/reload`.
- Не выполнено предусловие `retryAllAccountsRateLimited: false` — пул держит запрос до 429 вместо быстрой ошибки.
- Профиль заблокирован в `guard.json` после отзыва входа: выполните повторный вход в OpenCode (событие снимает блокировку) или удалите `guard.json` при остановленном OpenCode.
- Ошибки загрузки плагина ищите в `opencode.log` (`.../opencode/log/opencode.log`).

## Удаление

1. Остановите OpenCode.
2. Удалите папку плагина:

```bash
rm -rf ~/.config/opencode/plugins/opencode-gpt-rotation
```

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.config\opencode\plugins\opencode-gpt-rotation"
```

3. Запустите OpenCode снова. Каталог `OpenCodeRotation` остаётся и удаляется вручную.