# opencode-gpt-rotation

OpenCode V2 plugin that switches the active OpenAI OAuth profile when a request fails with an explicit quota error or a confirmed account failure, then continues the interrupted turn in the same session. A private loopback dashboard adds manual switching, live status and an EN/RU language switch; offline HTML pages report usage and failures.

- Plugin id: `opencode-gpt-rotation`.
- Built against OpenCode V2 internal APIs and events. Other versions are unverified.
- Local patches are **off by default**: with `OPENAI_OAUTH_PATCHES` unset, behaviour matches the upstream version. See [Options](#options) and [Optional local patches](#optional-local-patches-off-by-default).

## Requirements

- Accounts are already connected through OAuth in OpenCode. API keys and profiles that need a fresh sign-in are not part of rotation.
- The plugin never handles tokens or secrets. It activates an already connected profile through `ctx.credential.activate` and does nothing else with credentials.

## Install

Target directory: `~/.config/opencode/plugins/opencode-gpt-rotation`.

```bash
mkdir -p ~/.config/opencode/plugins/opencode-gpt-rotation
cp opencode-gpt-rotation/*.ts ~/.config/opencode/plugins/opencode-gpt-rotation/
```

The plugin is exactly the flat set of `.ts` files in that directory; `README.md` and `AGENTS.md` are documentation and are not loaded. Copy **all** of them — a subset does not load. Both leaf modules of this build are part of that set: `storage-safety.ts`, required by `reporting.ts`, `usage.ts` and `dashboard-control.ts`, and `stale-reasons.ts`, required by `index.ts` and `reporting.ts`, so an install that copies only the files an older build had fails at load with a missing module.

No entry in `opencode.json` is needed; everything under `plugins/` is loaded automatically. Restart OpenCode or run `/reload` afterwards.

Verify:

```bash
opencode plugin list
```

Expect an `opencode-gpt-rotation` entry with status `active`.

### Upgrading in place

Copy every `.ts` file over the existing directory again — including the ones this build adds, `storage-safety.ts` and `stale-reasons.ts` — and reload; copying only the files that changed by hand risks leaving out a module the others import. An upgrade is a no-op by default: every patch added in this build is off until `OPENAI_OAUTH_PATCHES` is set, so an existing configuration keeps behaving as before. If you do enable the patches on Windows, add `OPENAI_OAUTH_WIN32_STORAGE=1`, otherwise `guard.json`, `usage.json`, `error-history.json` and the dashboard stay in memory or disabled — see [Optional local patches](#optional-local-patches-off-by-default).

### Do not run it beside `openai-oauth-rotation`

The old plugin has a different id in its source. While its directory is present, both plugins run, activate profiles twice and race each other. Remove the old directory before installing this one:

```bash
grep -rl "id: 'openai-oauth-rotation'" ~/.config/opencode/plugins
mv ~/.config/opencode/plugins/openai-oauth-rotation ~/opencode-plugins-old/
```

The `OpenCodeRotation` data directory is shared by both versions and is not deleted on upgrade: on supported systems, profile numbers `#N` and accumulated statistics survive.

## Behaviour

- **Exact triggers.** Rotation starts only on provider `openai`: an exact error type `provider.chatgpt-limit` or `provider.chatgpt-workspace-limit`, or an account failure corroborated as described below.
- **Account corroboration.** `provider.auth` alone never rotates. It qualifies only with the same credential confirmed, by a nested `connection.status.status === 'needs_auth'` read from a fresh inventory, or by a strict JSON code in `response.body` at `code` or `error.code` equal to exactly `subscription_sharing_invalid_user` or `chatpass_v2_invalid_authorization_context`. Near matches — trimmed, cased, prefixed or truncated codes — do not qualify.
- **Always stop.** HTTP `403`, country/region blocks, network failures, timeouts, generic `429` or rate-limit codes and unknown payload shapes are logged and never rotate, even when another signal on the same failure would qualify. The opt-in fallback below does not override this list: it is reachable only from a plain provider error or a 5xx, never from a denial.
- **Attribution required.** The error must belong to a specific tracked request and session. Ambiguous, unmatched, duplicated or unattributed events suppress rotation rather than guess (fail closed).
- **Fixed exclusion upstream.** A profile that hit quota is excluded for 30 minutes (`1_800_000` ms). The window is not configurable, is not extended by repeated failures inside it (the earliest expiry wins), and is not persisted across restarts. With `OPENAI_OAUTH_PATCHES` on, the base becomes `rotationExclusionBaseMS()` and `OPENAI_OAUTH_BACKOFF` can multiply it — see [Optional local patches](#optional-local-patches-off-by-default); the earliest-expiry rule still holds.
- **Reset on verified success.** A verified successful activation of a profile clears that profile's exclusion and failure state.
- **Deterministic order.** Numbered profiles `#N` from `usage.json` (where it is written) are visited first in ascending order, remaining profiles after them ordered by id. Traversal is circular, starts strictly after the current profile and skips excluded profiles.
- **Continuation.** After a verified switch the interrupted work is resumed in the same session: `/goal resume` when the failure paused a goal, otherwise one recovery message inside the same session, admitted only within the opt-in `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` window of the failure. Default `5000` ms; the value is capped at `30000` ms, so a larger setting is clamped.
- **No unsolicited prompt.** The plugin never prompts, opens a dialog or asks for confirmation. A manual Switch in the dashboard switches profile only; it starts no prompt. Switch and resume continues work in exactly two cases: a unique fresh interruption whose Goal is paused for failure, or a deterministic chat — a root session with no fork at the interrupted assistant message.
- **Persistence is automatic and separate.** On the supported POSIX hosts `rotation.log`, `error-history.json`, `usage.json` and `usage.html` are written without any option; there is no toggle and `OPENAI_OAUTH_PATCHES` does not affect them. Where the required POSIX protections are unavailable and the Windows opt-in storage is off, nothing is written and rotation is unaffected.
- **Deliberately absent by default:** host-credential pooling, persisted revocation guard, fallback rotation from an unattributable failure, automatic return to another credential method, long exclusions, exponential backoff, optional branch pools, guards and fallbacks, and re-enabling automatic traversal from a manual request. The opt-in patch layer can enable the pool, the guard, long exclusions and backoff — see [Optional local patches](#optional-local-patches-off-by-default); with `OPENAI_OAUTH_PATCHES` unset none of them exists.

## Options

All options are optional environment variables. The continuation and classification settings are read on each call, so a plugin reload applies a change; the two enable flags are read when the plugin starts.

| Variable | Type | Default | Effect |
|---|---|---|---|
| `OPENAI_OAUTH_PATCHES` | legacy flag | off | Master switch for the local patches. Parsed as a legacy flag: the value is trimmed and lower-cased, and the patches are off only when it is unset, empty, `0` or `false`. ` 1 `, `TRUE` and any other value enable them. |
| `OPENAI_OAUTH_DASHBOARD` | exact raw `1`, or `dashboard: true` in the JSON file | off | Starts the private loopback dashboard. While the variable is present its raw value must be exactly `1` — `true`, a padded or quoted value, an empty string and every other value leave it off and hide the file. When the variable is absent, the JSON key `dashboard: true` enables it. Either way the master switch must be on too: `OPENAI_OAUTH_PATCHES` exactly `1` while that variable is present, the JSON key `patches: true` when it is absent. |
| `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` | positive integer, milliseconds | `5000`, opt-in | Window after a quota failure in which the continuation message is admitted. Capped at `30000`; larger values are clamped. Empty, non-numeric or non-positive falls back to the default. |
| `OPENAI_OAUTH_SYNTHETIC_USER` | boolean-ish | off | Treats synthetic `<background-result …>` messages as user input, so they close the current turn. Only meaningful with `OPENAI_OAUTH_PATCHES` enabled. |

Example — enable the patches, the dashboard and a 10 s continuation window:

```bash
export OPENAI_OAUTH_PATCHES=1
export OPENAI_OAUTH_DASHBOARD=1
export OPENAI_OAUTH_RECOVERY_TIMEOUT_MS=10000
export OPENAI_OAUTH_SYNTHETIC_USER=1
```

`OPENAI_OAUTH_PATCHES` is parsed as a legacy flag (trimmed, lower-cased; off only when unset, empty, `0` or `false`), while `OPENAI_OAUTH_DASHBOARD` is compared raw and untrimmed. The dashboard gate notes one further detail: it reads the master switch raw as well — exact `1` while `OPENAI_OAUTH_PATCHES` is present — and, only when that variable is absent, accepts the JSON key `patches: true`. Both are read when the plugin starts, so export them **before** the OpenCode server starts; setting them inside a running session does not start the listener, and a padded or quoted dashboard value is treated as off. The continuation and classification options are read per call.

## Optional local patches (off by default)

With `OPENAI_OAUTH_PATCHES` unset the plugin behaves exactly like upstream. The author's documented scope excludes every feature below — pooling, the revocation guard, long exclusions, backoff, Windows private storage — so enabling them is a local experiment, not a supported mode. Each patch is additionally gated by the master switch: a patch variable alone changes nothing.

| Variable | Default when enabled | Effect |
|---|---|---|
| `OPENAI_OAUTH_PATCHES` | off | Master switch for everything in this section. Parsed as a legacy flag (trimmed, lower-cased) and off unless unset, empty, `0` or `false`. While it is on, a session that once became `ambiguous` no longer suppresses a quota failure after its live attribution is exact again - exactly one live step, one live request bound to it through `step.request` and, once `ready`, an accepted credential the step either omits or names identically, a fresh step and session in the current epoch, and no duplicate delivery, or a step with `step.request` unset whose every live request of the session is a fresh `ready` matching candidate and all share one accepted credential, which is then bound to the step; a further live request that no step claims cannot shadow that owner, a bound `pending` request hands the quota to the ordinary deferred path, and a repeated `model.request` in an already ambiguous session supersedes the previous bound request instead of adding a second live one when it names the same assistant message, or via the unique live step only when the payload omits `assistantMessageID`; any imprecise or conflicting live shape keeps the upstream suppression, and with the switch off nothing changes. |
| `OPENAI_OAUTH_CODEX_POOL` + `OPENAI_OAUTH_CODEX_POOL_IDS` | off, empty membership | Collapses an explicit list of credentials into one logical profile presented to policy as `codex-pool`. The list is comma- or space-separated credential ids **or** labels. Membership is explicit because the host exposes no non-secret method id on a connection and the plugin never calls `connection.resolve`. Policy activates the pool through a representative id with a 60 s cache. The pool's own `all_accounts_rate_limited` is the single exception to the generic-`429` stop: a `provider.rate-limit` on the pool profile whose parsed `response.body` names that code exactly — a `429` status is allowed, any other stated status is not — rotates like a quota failure, while a bare `429`, another code or an unparsed body still stops. |
| `OPENAI_OAUTH_POOL_SCOPE_RECOVERY` | off | When a pool activation produces `provider.auth` together with an `api.responses.write` scope failure, the interrupted turn is retried once after 2 s instead of being dropped. It never counts as a quota failure. |
| `OPENAI_OAUTH_PREFER_TOKEN_SHARING` | off | On an idle inventory, moves off the pool back to a token-sharing profile. |
| `OPENAI_OAUTH_ROTATION_EXCLUSION_MS` | numeric; `1_800_000` upstream, `18_000_000` with patches on | Base exclusion window in milliseconds. `0` disables exclusions; empty, negative or non-numeric keeps the default. |
| `OPENAI_OAUTH_ANTIABUSE` / `OPENAI_OAUTH_AUTH_GUARD` | off | A credential whose sign-in is revoked is blocked instead of retried. The block is persisted in `guard.json` where private storage is supported and is cleared on `credential.updated`. The file holds ids only and is bounded at 64 KiB; reads and writes run through one in-process queue, so concurrent calls cannot interleave. |
| `OPENAI_OAUTH_BACKOFF` | off | Exclusion windows grow 1x / 2x / 4x per consecutive failure, capped at 24 h, plus 0-15% deterministic jitter. Counters reset on a successful step. |
| `OPENAI_OAUTH_WIN32_STORAGE` | off | Opt-in private storage on Windows, where upstream disables it. |
| `OPENAI_OAUTH_FALLBACK_ROTATION` | off | Off by default and inert without the master switch `OPENAI_OAUTH_PATCHES=1`. With both on, a step failure that the classifier stops as a plain `provider-error` — `provider.error`, `provider.internal` or a 5xx — and whose error text or code carries the account quota-rejection marker `subscription_sharing_usage_limit_exceeded` as a whole token (the ChatGPT shared-subscription limit) counts as a confirmed account rejection and rotates to the next profile, logging reason `fallback` — but only on one live, uniquely attributed request whose own observed credential id, epoch and time are still fresh, inside `SNAPSHOT_TTL_MS` (120 s) of the failure. It cancels no denial: `403`, a country/region block, `transport`, a timeout and a generic `429` or rate-limit code stay stopped, and only a fresh, confirmed record qualifies — a stale, duplicated, unattributed or quarantined event never switches, and the credential is never inferred from `port.active()`, the active profile or the current epoch: a missing id, time or epoch fails closed. The retry is best-effort and carries no uptime guarantee — the interrupted turn can still be lost, and whether it resumes is decided by the ordinary continuation rules. Every other non-quota failure still stops exactly like upstream — `api_error`, `rate_limit_exceeded`, `usage_limit_reached`, `provider.rate-limit` and auth errors do not rotate (upstream tests assert this) — and the marker list lives in `FALLBACK_REJECTION_MARKERS` so it can be extended. |

On Windows, `guard.json`, `usage.json`, `error-history.json`, `preferences.json`, the launch file and therefore the dashboard need `OPENAI_OAUTH_WIN32_STORAGE=1`. Without it they stay in memory only or stay disabled: the guard blocks for the current process and nothing about it survives a restart, while the usage counters, error history and preferences are not written. See [Data and reporting](#data-and-reporting) for what that opt-in does and does not verify.

`guard.json` stays best-effort even with that opt-in, and an in-memory block is not a stored one. Reads and writes run through one queue inside the process, so calls cannot interleave there; two OpenCode processes sharing the directory are last-writer-wins, so a block stored by one is not guaranteed to be seen by the other. The file is bounded at 64 KiB. A corrupt file — invalid JSON, a wrong `version` or a wrong shape — is ignored on read and replaced by the next change. An oversized file (over 64 KiB) or an unsafe one (a symbolic link or a junction as `lstat` reports it, a file with a second hard link, or a wrong owner or mode on POSIX) is refused on read **and** on write: nothing is overwritten, the file stays until it is removed by hand, and the block lives in memory for the current process only.

Example — a full local setup:

```bash
export OPENAI_OAUTH_PATCHES=1
export OPENAI_OAUTH_DASHBOARD=1
export OPENAI_OAUTH_WIN32_STORAGE=1
export OPENAI_OAUTH_CODEX_POOL=1
export OPENAI_OAUTH_CODEX_POOL_IDS='<id-or-label-a>,<id-or-label-b>'
export OPENAI_OAUTH_POOL_SCOPE_RECOVERY=1
export OPENAI_OAUTH_PREFER_TOKEN_SHARING=1
export OPENAI_OAUTH_ANTIABUSE=1
export OPENAI_OAUTH_AUTH_GUARD=1
export OPENAI_OAUTH_BACKOFF=1
export OPENAI_OAUTH_ROTATION_EXCLUSION_MS=18000000
```

Leave any line out to keep that patch inert. All values are read from the process environment when the process starts, so a plugin reload alone does not pick up a changed variable; the `rotation-flags.json` file described below is re-read on every plugin reload, and a present variable still wins over it. The dashboard gate keeps its own rule: `OPENAI_OAUTH_DASHBOARD` must be raw `1` while it is present (or `dashboard: true` in the file when it is absent), and the master switch must be on as exact `1` (or `patches: true` in the file when `OPENAI_OAUTH_PATCHES` is absent) before the listener starts.

- **Environment is read at process start.** The `OPENAI_OAUTH_*` variables are read from the process environment when the server starts, so changing one needs a restart of the OpenCode app; a plugin reload alone does not pick it up.
- **JSON config is re-read on every reload.** `rotation-flags.json` is re-read on each plugin reload, so prefer the file for live tuning: edit it, run `/reload`, done. An absent, unreadable or malformed file behaves exactly as if it were absent.
- **The file stays small and plain.** It is read only while it is a plain single-link regular file of at most 64 KiB inside a plain directory: a symbolic link or a junction — what `lstat` reports as a link, while other reparse points are not specifically detected — an extra hard link or an oversized file keeps the built-in defaults instead of being followed or read. The probe happens once per synchronous pass, so the flag reads of one turn share it, and the parsed values are reused until the file's modification time or size changes.
- **Environment wins over the file.** A value present in the environment takes precedence over the same key in the file, which in turn overrides the built-in default. Boolean keys accept `true` / `false` or the strings `"1"`, `"0"`, `"true"`, `"false"`; a key of the wrong type or an unknown key is ignored silently.
- **File location and keys.** `%LOCALAPPDATA%\OpenCodeRotation\rotation-flags.json` on Windows, `~/Library/Logs/OpenCodeRotation/rotation-flags.json` on macOS, `$XDG_STATE_HOME/OpenCodeRotation/rotation-flags.json` (default `~/.local/state`) elsewhere. Keys: `patches`, `codexPool`, `codexPoolIds`, `excludeIds`, `fallbackRotation`, `poolScopeRecovery`, `preferTokenSharing`, `syntheticUser`, `antiAbuse`, `authGuard`, `backoff`, `win32Storage`, `dashboard` (boolean or string), `rotationExclusionMS`, `recoveryTimeoutMS` (number).
- **Pool ids or labels.** `OPENAI_OAUTH_CODEX_POOL_IDS` accepts credential ids or labels. Ids are regenerated when a credential is re-created by a fresh sign-in, so labels are the more stable choice for a long-lived pool; both are matched case-insensitively, and an entry that matches nothing is simply ignored.
- **An empty pool list is not an error.** With `OPENAI_OAUTH_CODEX_POOL=1` but a list that is empty or matches no credential, the plugin behaves as if the pool were disabled and treats every credential individually — only the grouping is lost, not rotation.
- **Excluded credentials.** `OPENAI_OAUTH_EXCLUDE_IDS` lists credential ids or labels, comma- or space-separated and matched case-insensitively: an excluded credential is never chosen by rotation and is left out of the rotation inventory, but it can still be activated manually. The pool collapses its member rows into `codex-pool` before exclusions are applied; excluding `codex-pool` or any pool member id or label excludes the whole pool from rotation (manual switching is unaffected). The usual case is keeping a whole pool unused until its quota resets.

## Dashboard

The dashboard is opt-in: it exists only when both its own flag and the master switch are on before startup. Each one is either the raw environment value exactly `1` (untrimmed; an empty string counts as present and off, and hides the file) or, when that variable is absent, the JSON boolean `true` in `rotation-flags.json` — `dashboard` for the dashboard, `patches` for the master switch. Otherwise nothing listens and the pages below are not produced.

- **Loopback only.** The listener binds IPv4 `127.0.0.1`; it is not reachable from another host or interface.
- **Authenticated.** Every request carries an internal capability; unauthenticated requests are rejected. The page shows no tokens, credentials or raw credential ids — only runtime-derived connection labels, kept in memory and never persisted.
- **Opening it.** The plugin writes a private `dashboard-launch.html` into the `OpenCodeRotation` directory and regenerates the same file automatically at every server start, with the current ephemeral loopback port and a fresh internal capability. Open that file in a browser. Bookmark it: the path never changes, so the bookmark keeps working after a restart because the file is updated in place.
- **The capability is reusable.** While the process runs, the capability it contains can be used for any number of opens. It has no 60-second expiry and is not consumed by the exchange; a token left over from an earlier process is rejected. A graceful stop overwrites the launcher with an inert stopped page that carries no token. The link still grants dashboard control to anyone who can read the file, so do not copy or share it. Loopback binding, `Host` and `Origin` checks, the fetch metadata policy and JSON-only bodies are unchanged.
- **Profile capacity.** The dashboard shows all profiles at once; four connected logins are kept, and a fifth valid login replaces the least recently used of the four.
- **Navigation.** Views are reached from the header navigation.
- **Language.** The live dashboard opens in English; an EN/RU selector switches it to Russian and back. The choice and the automatic-traversal setting are saved together in a private `preferences.json`, described under [Automatic traversal](#automatic-traversal).
- **Dark mode.** Appearance follows the operating system's dark-mode setting.
- **Session lifetime.** An authenticated session is idle for 15 minutes and then ends. The dashboard's own idle clock restarts on a successful bootstrap and on an authenticated Switch, and a visible view that polls successfully renews only the session that polls. Saving a preference or requesting Next does not renew an idle session. The opt-in listener and the private launcher stay up until the plugin is disposed or the server closes, and a closed session shows the neutral reconnect text `Open dashboard-launch.html to connect again.` instead of a refresh; opening the launcher again resumes the dashboard — no `/reload` is needed. The four kept logins and their least-recently-used replacement are unchanged by this.
- **Manual switching.** Switch activates another already-connected profile and nothing else — it starts no prompt. Switch and resume activates the profile and continues the interrupted turn, but only for a unique eligible interruption; otherwise it behaves like Switch. The eligibility conditions are the ones in [Behaviour](#behaviour).
- **Read-only views.** The dashboard shows live status and the log and error views described under [Data and reporting](#data-and-reporting); those views change nothing.

### Control endpoints

The dashboard's writes are two authenticated `POST` requests. Both use the same loopback, bearer-token and origin protections as every other dashboard request, saves never switch a profile, and neither route renews an idle session.

| Request | Body | Effect |
|---|---|---|
| `POST /preferences` | exactly one of `{"language":"en"}` / `{"language":"ru"}`, or `{"automaticTraversal":true}` / `{"automaticTraversal":false}` | Saves one preference. Both keys at once, neither key, extra keys and unknown values are rejected. |
| `POST /next` | exactly `{"revision": string, "resume": boolean}` | Switches to the next eligible working profile; see [Automatic traversal](#automatic-traversal). |

## Automatic traversal

Autonomous rotation on a qualifying failure is governed by the `automaticTraversal` preference, which defaults to `true`. The setting applies without a restart and changes nothing else: triggers, attribution, the fixed 30-minute exclusion and `OPENAI_OAUTH_PATCHES` behave as described under [Behaviour](#behaviour).

- **Storage.** `preferences.json` holds exactly `{"language":"en"|"ru","automaticTraversal":true|false}` — both keys, nothing else, at most 128 bytes. It is private, like the other state files, and on Windows needs `OPENAI_OAUTH_WIN32_STORAGE=1`.
- **Absent is not invalid.** A `preferences.json` that does not exist is the normal first-run state, not an error: the plugin uses `en` and `true`, autonomous switching stays allowed, the preference controls work, and the file is created by the first save. Nothing is written by a read.
- **`{}` is invalid, not "reset".** A file that exists but does not carry the exact valid pair — `{}`, `{"language":"en"}` without the toggle, an extra key, `{not valid json`, more than 128 bytes, a symbolic link or a file with the wrong permissions — fails closed: both preferences read as unknown, autonomous switching is suppressed and the preference controls stay unavailable. Read-only views keep working. The plugin never rewrites such a file, and a dashboard save cannot repair it, because the save is refused for the same reason the read is — it stays broken until you repair or remove it by hand.
- **Repairing it by hand.** Write back exactly the documented pair — for example the default `{"language":"en","automaticTraversal":true}` plus a trailing newline, the same bytes the plugin writes itself — or restore the previous copy from a backup. Keep it a plain single-link file of at most 128 bytes with owner-only permissions where the platform has them. Deleting it is equally valid, because an absent file means the defaults. Do not "reset" it with `{}`: that is the invalid state, not the empty one.
- **No reload for reads, one reload for the gate.** Every preference read re-opens the file (the observer's `getPreferences` re-reads it instead of caching), so a repaired file is visible to the dashboard and to the preference controls on the next request without a restart. The copy the rotation gate consults is kept in memory in `index.ts`: a dashboard save replaces it immediately, it is refreshed at plugin start and on a dashboard preference read, and a hand-edited file alone does not reach it until one of those happens — so after a hand repair run `/reload`, or restart the server, to be sure autonomous switching is back on.
- **On (default).** A qualifying quota failure or a confirmed `provider.auth` account failure switches profiles automatically.
- **Off.** The failure is still logged, but no profile switches on its own. A unique resumable interruption is retained, and manual Switch and Switch and resume stay available: manual switching is never gated by this preference.
- **Bounded traversal.** With the preference off, `POST /next` with `resume: false` activates the next circular eligible connected OAuth profile, skipping the active profile and anything unavailable, excluded or not selectable. It may report `Profile activated. Quota not verified.` and sends no test prompt.
- **Resume.** `POST /next` with `resume: true` is accepted only when exactly one unique, unexpired recoverable interruption exists; it switches first and then resumes that turn. Traversal then advances only when the recovered request independently hits a further confirmed quota or account failure — never on a bare attempt — and only while inside the original absolute recovery deadline and the eligible membership frozen at the start. Each profile is tried at most once.
- **Cancellation.** Verified success, a denial, exhaustion, the deadline, new user input, an unrelated profile, model or epoch, ambiguity, or a change of mode or owner cancels the chain. A `next` request never re-enables automatic mode.
- **Lineage caveat.** The OpenCode `model.request` event carries no user message id or text, so continuation after an admitted recovery is limited to the single next primary request in the same session, agent and model. Unsupported is only lineage tracking for a goal-resumed request followed across a manual bounded traversal; `/goal resume` behaviour is unchanged and is not removed.

## Data and reporting

Local reporting is automatic and not configurable. It is on for the supported POSIX hosts — owner-only permissions, no-follow opens and atomic temp-plus-rename writes — and on Windows only through the opt-in `OPENAI_OAUTH_WIN32_STORAGE=1` patch. Where neither applies, nothing is written: `rotation.log`, `error-history.json`, `usage.json` and `usage.html` do not exist. Rotation, exclusions, continuation and quota detection run independently of this and are unaffected; on a POSIX host no variable enables or disables reporting.

On Windows the opt-in storage is checked for path substitution rather than for permissions. Node cannot pass `O_NOFOLLOW` there, so `storage-safety.ts` re-checks the final data directory and each file with `lstat` behind every open: a symbolic link or a directory junction is refused as `lstat` reports it (other reparse points are not specifically detected), a file must be a single-link regular file (a second hard link is refused), and a descriptor that is already open must report the same `dev`/`ino` identity as the path. A refusal is handled like a missing safe location — the write is skipped and rotation continues. This is **not** an owner or ACL check: Windows exposes no POSIX owner uid and reports mode `0o666`, so nothing here proves that the directory belongs to the current account or that another local account cannot read it. Treat a Windows store as private by convention, not by verification, and make it private before enabling the opt-in: restrict the access control list of `OpenCodeRotation` to your own account and the trusted system services that need it. The plugin never reads or changes an ACL itself, and this guide gives no command for it.

On the supported POSIX hosts, `OpenCodeRotation` lives in the platform state/log location; the root guide describes how it is resolved.

| File | Contents |
|---|---|
| `rotation.log` | switches and suppression reasons; rolled to `rotation.log.1` at 256 KB |
| `error-history.json` | the latest 100 sanitized errors and alerts, bounded and private, separate from `rotation.log` |
| `usage.json` | per-profile counters: numbers `#N`, requests, errors, tokens. Credential ids are stored as SHA-256 with a local salt |
| `usage.html` | passive static panel rendered from `usage.json` and the error history: every profile at once and 10 combined log rows per page, no JavaScript and no controls; English page, with its Russian sibling linked beside it |
| `usage.ru.html` | Russian translation of `usage.html`: static, scriptless and report-only, a sibling link and never a global control |
| `preferences.json` | private dashboard preferences: `language` (`en` or `ru`) and `automaticTraversal` (boolean); see [Automatic traversal](#automatic-traversal) |
| `dashboard-launch.html` | private, bookmarkable browser launcher for the opt-in dashboard; regenerated at every server start with the current loopback port and a fresh reusable capability, described under [Dashboard](#dashboard) |

No tokens, email addresses or raw credential ids are written to these files. Profile numbers `#N` are stable across upgrades on supported systems. `dashboard-launch.html` is a live access link, not a report: anyone who can read it can act on the dashboard while the capability it carries belongs to the running process.

## Limitations

- Only the `openai` provider is handled.
- Token-sharing account limits are not exposed by the API, so the plugin reacts to the error, not to remaining quota.
- When every profile is excluded, automatic rotation stops and waits for an exclusion to expire. A manual switch is available only through the opt-in dashboard.
- Without `OPENAI_OAUTH_WIN32_STORAGE=1` on Windows, and where the required POSIX protections are unavailable, no report or statistics files are produced, so `#N` numbering and usage history are unavailable there; rotation itself still works.
- Statistics are derived from OpenCode events, an estimate rather than OpenAI billing data; some requests land in `unattributed`.
- Only `language` and `automaticTraversal` are runtime preferences. The recovery window, the exclusion and the environment flags are not dashboard controls.
- Because `model.request` carries no user message id or text, a recovered turn can only be linked to the single next primary request in the same session, agent and model; lineage tracking for a goal-resumed request followed across a manual bounded traversal is not tracked, while `/goal resume` itself is unchanged and not removed.
- Invalid, oversized or unsafely permissioned `preferences.json` fails closed: no autonomous switching and no preference controls until the file is repaired or removed.
- A manual Next does not verify quota; it reports `Profile activated. Quota not verified.` and sends no test prompt.
- Internal event and API names may change between OpenCode versions.

## Diagnostics

Reporting exists only on the supported POSIX hosts and on Windows with `OPENAI_OAUTH_WIN32_STORAGE=1`; elsewhere there is no log to read and switching must be observed from the session itself.

```bash
tail -n 20 <OpenCodeRotation>/rotation.log
```

A successful switch looks like:

```text
2026-01-01T10:00:00.000Z quota activated from=#1 to=#2 verified=#2
2026-01-01T10:00:03.000Z recovery reason=prompt-returned
```

Common reasons for seeing no switch:

- All remaining profiles are inside their exclusion window — 30 minutes upstream, longer with `OPENAI_OAUTH_PATCHES` and `OPENAI_OAUTH_BACKOFF`.
- The error was not attributable to a single tracked request, so rotation was suppressed.
- The error was not `provider.chatgpt-limit` / `provider.chatgpt-workspace-limit` (for example a plain `429` or a timeout).
- Another rotation was already in progress; concurrent switches are suppressed.
- `automaticTraversal` is off in `preferences.json`, so the failure was logged without an automatic switch; use Next or a manual switch.
- `preferences.json` is unreadable, malformed, oversized or an empty `{}` object, which also suppresses autonomous switching; see [Automatic traversal](#automatic-traversal) for the safe repair.
- The old `openai-oauth-rotation` plugin is still installed. Remove it and run `/reload`.

Plugin load errors are reported in the OpenCode log; see the root guide for its location.

## Testing

The repository root holds the pinned toolchain and the test runner; the plugin directory itself is the flat `.ts` set documented above.

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
```

`npm test` runs `node tools/test-isolated.mjs`, which gives every run a temporary profile root and strips every `OPENAI_OAUTH_*` variable, then discovers every `tests/opencode-gpt-rotation*.test.ts`. To run a single file, pass it from the repository root:

```bash
node tools/test-isolated.mjs tests/opencode-gpt-rotation-storage-safety.test.ts
```

A bare file name is accepted; a path outside `tests/` or a name that is not a rotation test is refused. Edit the sources in the plugin directory, never the installed copy under the OpenCode config directory.

## Removal

1. Stop OpenCode.
2. Delete the plugin directory:

```bash
rm -rf ~/.config/opencode/plugins/opencode-gpt-rotation
```

3. Start OpenCode again. On supported systems, the `OpenCodeRotation` directory stays and is removed manually.