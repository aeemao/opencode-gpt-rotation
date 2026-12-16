# AGENTS.md — opencode-gpt-rotation (merge)

Инструкции для AI-агента, который поддерживает объединённый плагин OpenCode `opencode-gpt-rotation`. Отвечать и писать документацию — по-русски. Секреты (токены, почты, сырые id аккаунтов) не выводить ни в код, ни в логи, ни в отчёт: в отчётах только номера профилей `#N` и типы событий.

## Миссия

Объединённая версия: поведение версии друга (ротация по квоте, цепочка, кулдауны, автопродолжение) плюс локальные патчи — логический пул `codex-pool`, fallback-ротация, guard отозванного входа, экспоненциальный backoff, флаги. Патчи должны быть **выключаемыми**: при выключенном флаге поведение обязано совпадать с версией друга.

## Карта архитектуры

| Файл | Роль |
|---|---|
| `index.ts` | Точка входа `Plugin.define({ id: 'opencode-gpt-rotation' })` (`:292-3660`). Хук `ctx.session.hook('model.request', …, { providerID: 'openai' })` (`:3631`), подписка `ctx.event.subscribe` (`:3600`), обработчики событий, построение инвентаря, `port` для политики, планировщик продолжения, usage-наблюдение. |
| `policy.ts` | Чистая политика: `isExplicitQuota`, `asProfile`, `selectNext`, `rotateDetailed`/`rotate`, `traversalOrder` (`:348-377`), `nextIndex`, `exclusionWindow` + backoff (`:500-539`), `resetChain`, работа с `excludedUntil` / `blockedUntil` / `failureCounts`. Никакого I/O, только `Port` и `Gate`. |
| `flags.ts` | Все флаги: `flag`, `patchesEnabled`, `patchFlag`, обёртки `codexPoolEnabled`, `fallbackRotationEnabled`, `poolScopeRecoveryEnabled`, `preferTokenSharingEnabled`, `syntheticUserEnabled`, `antiAbuseEnabled`, `authGuardEnabled`, `backoffEnabled`. |
| `guard.ts` | Персистентный список креденшелов с отозванным входом: `guard.json`, `loadBlockedAuth` / `blockAuthCredential` / `unblockAuthCredential`, только id, атомарная запись, права owner-only. |
| `continuation.ts` | Чистая политика продолжения: `decideRecovery`, `buildRecoveryAdmission`, `RECOVERY_TEXT`, `RECOVERY_TIMEOUT_MS`, `GOAL_SETTLE_MS`, ключи `recoveryKey` / `goalRecoveryKey`. |
| `reporting.ts` | Журнал `rotation.log` (allowlist-формат, ротация 256 КБ), общая очередь записи, уведомления macOS. |
| `usage.ts` / `dashboard.ts` | `usage.json` (номера профилей, токены, соль + SHA-256 id) и статический рендер `usage.html`. `profileNumbers` отдаёт номера, по которым политика строит детерминированный обход. |
| `paths.ts` | Платформенный каталог `OpenCodeRotation` и безопасное чтение env. |

События подписки (`index.ts:3602-3611`): `credential.switched`, `credential.updated`, `session.step.started`, `session.step.failed`, `session.step.ended`, `session.retry.scheduled`, `session.idle`, `rpc.opencode.goal.changed`.

## Критические инварианты

Нарушение любого — критический баг, даже если тесты зелёные.

1. **Аккаунт никогда не «переезжает» между методами.** Плагин только активирует существующие креденшелы через `ctx.credential.activate`; новых учёток, токенов и копий он не создаёт.
2. **`codex-pool` — один логический профиль.** `codex-multi-*`, `chatgpt-browser`, `chatgpt-headless` вместе дают ровно одного кандидата `CODEX_POOL_ID` (`policy.ts:165`); каждый `chatgpt-token-sharing` — отдельный профиль (`TOKEN_SHARING_METHOD_ID`, `index.ts:321`).
3. **Тип метода — только через `ctx.integration.connection.resolve`** (`resolveCredentialMethodID` / `methodKind`, `index.ts:343-387`). Никогда по label, имени аккаунта или сырому id.
4. **Логические id — только через `acceptedOAuthID`** (`index.ts:1847-1860`). Сырые `credentialID`, `observedCredentialID`, `step.credentialID` из событий нельзя сравнивать с логическими напрямую; для активации пула берётся реальный представитель (`activateCodexPool`, `index.ts:451-482`).
5. **Никаких токенов и почт в `rotation.log`, `usage.json`, `usage.html`, `guard.json`.** В журнале допустимы номер `#N`, тип события и причина; в `guard.json` — только id креденшела.
6. **Выключенный флаг = поведение версии друга.** `OPENAI_OAUTH_PATCHES=0` должен снимать все локальные патчи сразу; при `OPENAI_OAUTH_CODEX_POOL=0` инвентарь и активный профиль отдаются как есть (`index.ts:410-517`), при `OPENAI_OAUTH_AUTH_GUARD=0` синтетический `provider.auth-revoked` не квалифицируется как квота (`policy.ts:242-256`), при `OPENAI_OAUTH_BACKOFF=0` окно исключения ровно `EXCLUSION_MS`.
7. **Fail closed.** Ambiguous-сессии, дубликаты в инвентаре, истёкшие снимки, чужие эпохи, неизвестные формы данных — отказ от ротации, кроме явно предусмотренных fallback-веток (fallback-ротация, транзиентный `provider.auth`).
8. **Один коммит состояния перед активацией.** Исключения, кулдаун, цепочка и инвалидация эпохи записываются вместе на финальном тике `now()`; отклонённая ротация не должна менять gate (`policy.ts:737-759`). Окно исключения не продлевается: побеждает ранний expiry.
9. **Windows-пути.** `%LOCALAPPDATA%` + `node:path.join`, `O_NOFOLLOW`/`O_DIRECTORY` = 0 на win32, запись только через temp + `rename`, права `0700`/`0600` применяются где поддерживаются (`paths.ts`, `reporting.ts:150-177`, `usage.ts:111-130`).
10. **Старый плагин не должен лежать рядом.** `openai-oauth-rotation` (другой `id` в коде) и `opencode-gpt-rotation` в одном каталоге плагинов дают двойные активации и гонки. Общие ключи `Symbol.for('openai-oauth-rotation.*')` сохранены намеренно — это совместимость состояния, а не старый плагин.
11. **Не логировать и не отдавать наружу** содержимое запросов/ответов, ошибок провайдера целиком, id аккаунтов.

## Ключевые константы

| Имя | Где | Значение |
|---|---|---|
| `GATE_KEY` | `index.ts:57` | `Symbol.for('openai-oauth-rotation.v2')` — общий gate в `globalThis`, переживает перезагрузку |
| `CODEX_POOL_ID` | `policy.ts:165` | `'codex-pool'` |
| `SNAPSHOT_TTL_MS` / `SWITCH_COOLDOWN_MS` | `policy.ts:114-117` | `120_000` / `60_000` |
| `CHAIN_TTL_MS` | `policy.ts:156` | `= SNAPSHOT_TTL_MS` |
| `EXCLUSION_MS` | `policy.ts:150` | `OPENAI_OAUTH_ROTATION_EXCLUSION_MS`, по умолчанию `18_000_000` (патчи вкл.) / `1_800_000` |
| `BACKOFF_CAP_MS` | `policy.ts:521` | 24 ч, множитель ≤ 4x |
| `BLOCKED_FAR_FUTURE_MS` | `index.ts:80` | 365 дней — окно блокировки отозванного входа |
| `CODEX_POOL_SETTLE_MS` / `GOAL_SETTLE_MS` | `index.ts:70`, `continuation.ts:52` | `2000` / `500` |
| `RECOVERY_TIMEOUT_MS` | `continuation.ts:50` | `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS`, `30_000` / `5_000` |
| `CODEX_INVENTORY_TTL_MS` / `AUTO_SWITCH_TTL_MS` | `index.ts:330`, `:74` | `60_000` / `30_000` |
| `openaiOAuthRecovery` | `continuation.ts:423` | метаданные сообщения восстановления (`= 1`) |

## Рабочий процесс

1. Редактировать **только исходники в этом каталоге**. Установленную копию в `%USERPROFILE%\.config\opencode\plugins\opencode-gpt-rotation\` не править.
2. Проверить типы/синтаксис, если доступен инструмент:

```powershell
bunx tsc --noEmit --allowImportingTsExtensions .\index.ts
```

Либо сборка CLI, если она есть в системе: `opencode-cli build .\index.ts --no-bundle`.
3. Скопировать изменённые `.ts` в установленную папку (все файлы плоские, импорты относительные с расширением `.ts`):

```powershell
Copy-Item .\*.ts "$env:USERPROFILE\.config\opencode\plugins\opencode-gpt-rotation\" -Force
```

4. Перезагрузить и проверить (если CLI есть в PATH, иначе — перезапуск OpenCode):

```powershell
opencode-cli reload
opencode api get /api/plugin
Select-String -Path "$env:USERPROFILE\.local\share\opencode\log\opencode.log" -Pattern "opencode-gpt-rotation","ERROR" | Select-Object -Last 20
```

5. Убедиться, что старый `openai-oauth-rotation` в каталоге плагинов отсутствует.
6. **Не запускать модельные вызовы**, пока у пользователя идёт активная сессия, если он об этом не попросил: тестовый запрос может переключить его профиль и прервать ход.

## Чек-лист тестирования

- Типы/синтаксис: `bunx tsc --noEmit` (или сборка CLI) по всем файлам — 0 ошибок.
- Тесты версии друга лежат только в соседнем репозитории `../opencode-gpt-rotation-friend/tests/*.test.ts` и покрывают **upstream**-поведение; после мерджа их нужно адаптировать, зелёный прогон там не доказывает корректность патчей.
- Политика: `earliest` — повторный сбой внутри открытого окна не продлевает expiry; backoff — 1x/2x/4x и потолок 24 ч с джиттером 0–15 %; `blockedUntil` — заблокированный профиль не кандидат даже после истечения исключения.
- Отозванный вход: `provider.auth` + «sign-in has expired or was revoked» → id в `guard.json`, ротация на следующий профиль, `credential.updated` снимает блокировку.
- Гонка scope пула: `provider.auth` + `api.responses.write` сразу после активации `codex-pool` → одна проверка через ~2 с без ротации.
- Синтетическое восстановление: сообщение `<background-result …>` считается пользовательским; окно 30 с; новый ввод пользователя или смена модели/профиля отменяют admission.
- Паритет флагов: с `OPENAI_OAUTH_PATCHES=0` инвентарь, окно исключения и отсутствие `codex-pool` совпадают с версией друга.
- Дубли событий: `busy` / `quarantine` подавляются, второй активации нет.
- Windows: запись в `%LOCALAPPDATA%\OpenCodeRotation\`, ротация `rotation.log`, отсутствие уведомлений.
- Секреты: в `rotation.log`, `usage.json`, `usage.html`, `guard.json` нет токенов, почт и сырых id.

## Известные ограничения

- Внутренние API и имена событий OpenCode V2 могут меняться между версиями; проверенная версия — Desktop 2.5.1.
- `provider.rate-limit` классифицируется как квота только на профиле `codex-pool`; на остальных профилях это обычная ошибка.
- Лимиты token-sharing аккаунтов недоступны через API: реакция только на факт ошибки.
- Уведомления — только macOS (`osascript`); на Windows и Linux их нет.
- Статистика приблизительная: часть запросов попадает в `unattributed`.