# opencode-gpt-rotation

OpenCode V2 plugin that switches the active OpenAI OAuth profile when a request fails with an explicit quota error or a confirmed account failure, then continues the interrupted turn in the same session. A private loopback dashboard adds manual switching and live status; an offline HTML page reports usage and failures.

- Plugin id: `opencode-gpt-rotation`.
- Built against OpenCode V2 internal APIs and events. Other versions are unverified.
- Local patches are **off by default**: with `OPENAI_OAUTH_PATCHES` unset, behaviour matches the upstream version. See [Options](#options) and [Optional local patches](#optional-local-patches-off-by-default).

## Requirements

- Accounts are already connected through OAuth in OpenCode. API keys and profiles that need a fresh sign-in are not part of rotation.
- The plugin never handles tokens or secrets. It activates an already connected profile through `ctx.credential.activate` and does nothing else with credentials.

## Install

Target directory: `~/.config/opencode/plugins/opencode-gpt-rotation`.

```bash
mkdir -p ~/.config/opencode/plugins
cp -R opencode-gpt-rotation ~/.config/opencode/plugins/opencode-gpt-rotation
```

No entry in `opencode.json` is needed; everything under `plugins/` is loaded automatically. Restart OpenCode or run `/reload` afterwards.

Verify:

```bash
opencode plugin list
```

Expect an `opencode-gpt-rotation` entry with status `active`.

### Upgrading in place

Copy the new files over the existing directory and reload. An upgrade is a no-op by default: every patch added in this build is off until `OPENAI_OAUTH_PATCHES` is set, so an existing configuration keeps behaving as before. If you do enable the patches on Windows, add `OPENAI_OAUTH_WIN32_STORAGE=1`, otherwise `guard.json`, `usage.json`, `error-history.json` and the dashboard stay in memory or disabled — see [Optional local patches](#optional-local-patches-off-by-default).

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
- **Always stop.** HTTP `403`, country/region blocks, network failures, timeouts, generic `429` or rate-limit codes and unknown payload shapes are logged and never rotate, even when another signal on the same failure would qualify.
- **Attribution required.** The error must belong to a specific tracked request and session. Ambiguous, unmatched, duplicated or unattributed events suppress rotation rather than guess (fail closed).
- **Fixed exclusion upstream.** A profile that hit quota is excluded for 30 minutes (`1_800_000` ms). The window is not configurable, is not extended by repeated failures inside it (the earliest expiry wins), and is not persisted across restarts. With `OPENAI_OAUTH_PATCHES` on, the base becomes `rotationExclusionBaseMS()` and `OPENAI_OAUTH_BACKOFF` can multiply it — see [Optional local patches](#optional-local-patches-off-by-default); the earliest-expiry rule still holds.
- **Reset on verified success.** A verified successful activation of a profile clears that profile's exclusion and failure state.
- **Deterministic order.** Numbered profiles `#N` from `usage.json` (where it is written) are visited first in ascending order, remaining profiles after them ordered by id. Traversal is circular, starts strictly after the current profile and skips excluded profiles.
- **Continuation.** After a verified switch the interrupted work is resumed in the same session: `/goal resume` when the failure paused a goal, otherwise one recovery message inside the same session, admitted only within the opt-in `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` window of the failure. Default `5000` ms; the value is capped at `30000` ms, so a larger setting is clamped.
- **No unsolicited prompt.** The plugin never prompts, opens a dialog or asks for confirmation. A manual Switch in the dashboard switches profile only; it starts no prompt. Switch and resume continues work in exactly two cases: a unique fresh interruption whose Goal is paused for failure, or a deterministic chat — a root session with no fork at the interrupted assistant message.
- **Persistence is automatic and separate.** On supported systems `rotation.log`, `error-history.json`, `usage.json` and `usage.html` are written without any option; there is no toggle and `OPENAI_OAUTH_PATCHES` does not affect them. Where the required POSIX protections are unavailable, nothing is written and rotation is unaffected.
- **Deliberately absent by default:** host-credential pooling, persisted revocation guard, fallback rotation from an unattributable failure, automatic return to another credential method, long exclusions and exponential backoff. The opt-in patch layer can enable long exclusions and backoff (see below); with `OPENAI_OAUTH_PATCHES` unset none of them exists.

## Options

All options are optional environment variables. The continuation and classification settings are read on each call, so a plugin reload applies a change; the two enable flags are read when the plugin starts.

| Variable | Type | Default | Effect |
|---|---|---|---|
| `OPENAI_OAUTH_PATCHES` | legacy flag | off | Master switch for the local patches. Parsed as a legacy flag: the value is trimmed and lower-cased, and the patches are off only when it is unset, empty, `0` or `false`. ` 1 `, `TRUE` and any other value enable them. |
| `OPENAI_OAUTH_DASHBOARD` | exact raw `1` | off | Starts the private loopback dashboard. Enabled only when its raw value is exactly `1` **and** `OPENAI_OAUTH_PATCHES` is exactly `1`; `true`, padded or quoted values and every other value leave it off and nothing listens. |
| `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` | positive integer, milliseconds | `5000`, opt-in | Window after a quota failure in which the continuation message is admitted. Capped at `30000`; larger values are clamped. Empty, non-numeric or non-positive falls back to the default. |
| `OPENAI_OAUTH_SYNTHETIC_USER` | boolean-ish | off | Treats synthetic `<background-result …>` messages as user input, so they close the current turn. Only meaningful with `OPENAI_OAUTH_PATCHES` enabled. |

Example — enable the patches, the dashboard and a 10 s continuation window:

```bash
export OPENAI_OAUTH_PATCHES=1
export OPENAI_OAUTH_DASHBOARD=1
export OPENAI_OAUTH_RECOVERY_TIMEOUT_MS=10000
export OPENAI_OAUTH_SYNTHETIC_USER=1
```

`OPENAI_OAUTH_PATCHES` is parsed as a legacy flag (trimmed, lower-cased; off only when unset, empty, `0` or `false`), while `OPENAI_OAUTH_DASHBOARD` is compared raw and untrimmed and additionally requires `OPENAI_OAUTH_PATCHES` to be exactly `1`. Both are read when the plugin starts, so export them **before** the OpenCode server starts; setting them inside a running session does not start the listener, and a padded or quoted dashboard value is treated as off. The continuation and classification options are read per call.

## Optional local patches (off by default)

With `OPENAI_OAUTH_PATCHES` unset the plugin behaves exactly like upstream. The author's documented scope excludes every feature below — pooling, the revocation guard, long exclusions, backoff, Windows private storage — so enabling them is a local experiment, not a supported mode. Each patch is additionally gated by the master switch: a patch variable alone changes nothing.

| Variable | Default when enabled | Effect |
|---|---|---|
| `OPENAI_OAUTH_PATCHES` | off | Master switch for everything in this section. Parsed as a legacy flag (trimmed, lower-cased) and off unless unset, empty, `0` or `false`. |
| `OPENAI_OAUTH_CODEX_POOL` + `OPENAI_OAUTH_CODEX_POOL_IDS` | off, empty membership | Collapses an explicit list of credentials into one logical profile presented to policy as `codex-pool`. The list is comma- or space-separated credential ids **or** labels. Membership is explicit because the host exposes no non-secret method id on a connection and the plugin never calls `connection.resolve`. Policy activates the pool through a representative id with a 60 s cache. |
| `OPENAI_OAUTH_POOL_SCOPE_RECOVERY` | off | When a pool activation produces `provider.auth` together with an `api.responses.write` scope failure, the interrupted turn is retried once after 2 s instead of being dropped. It never counts as a quota failure. |
| `OPENAI_OAUTH_PREFER_TOKEN_SHARING` | off | On an idle inventory, moves off the pool back to a token-sharing profile. |
| `OPENAI_OAUTH_ROTATION_EXCLUSION_MS` | numeric; `1_800_000` upstream, `18_000_000` with patches on | Base exclusion window in milliseconds. `0` disables exclusions; empty, negative or non-numeric keeps the default. |
| `OPENAI_OAUTH_ANTIABUSE` / `OPENAI_OAUTH_AUTH_GUARD` | off | A credential whose sign-in is revoked is blocked instead of retried. The block is persisted in `guard.json` where private storage is supported and is cleared on `credential.updated`. |
| `OPENAI_OAUTH_BACKOFF` | off | Exclusion windows grow 1x / 2x / 4x per consecutive failure, capped at 24 h, plus 0-15% deterministic jitter. Counters reset on a successful step. |
| `OPENAI_OAUTH_WIN32_STORAGE` | off | Opt-in private storage on Windows, where upstream disables it. |
| `OPENAI_OAUTH_FALLBACK_ROTATION` | off | Off by default, requires the master switch `OPENAI_OAUTH_PATCHES=1`; with both on, a step failure whose error text or code contains the account quota-rejection marker `subscription_sharing_usage_limit_exceeded` (the ChatGPT shared-subscription limit) and which is attributable to the currently active credential is a confirmed account rejection, so the plugin rotates to the next profile and logs reason `fallback`. Every other non-quota failure still stops exactly like upstream — `api_error`, `rate_limit_exceeded`, `usage_limit_reached`, `provider.rate-limit` and auth errors do not rotate (upstream tests assert this) — and the marker list lives in `FALLBACK_REJECTION_MARKERS` so it can be extended. |

On Windows, `guard.json`, `usage.json`, `error-history.json` and the dashboard need `OPENAI_OAUTH_WIN32_STORAGE=1`. Without it they stay in memory only or stay disabled: the guard blocks for the current process, and the usage counters and error history are not written.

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

Leave any line out to keep that patch inert. All values are read from the process environment when the process starts, so a plugin reload alone does not pick up a changed variable; the `rotation-flags.json` file described below is re-read on every plugin reload, and a present variable still wins over it. `OPENAI_OAUTH_DASHBOARD` still needs its raw `1` and `OPENAI_OAUTH_PATCHES` at exactly `1` before the listener starts.

- **Environment is read at process start.** The `OPENAI_OAUTH_*` variables are read from the process environment when the server starts, so changing one needs a restart of the OpenCode app; a plugin reload alone does not pick it up.
- **JSON config is re-read on every reload.** `rotation-flags.json` is re-read on each plugin reload, so prefer the file for live tuning: edit it, run `/reload`, done. An absent, unreadable or malformed file behaves exactly as if it were absent.
- **Environment wins over the file.** A value present in the environment takes precedence over the same key in the file, which in turn overrides the built-in default. Boolean keys accept `true` / `false` or the strings `"1"`, `"0"`, `"true"`, `"false"`; a key of the wrong type or an unknown key is ignored silently.
- **File location and keys.** `%LOCALAPPDATA%\OpenCodeRotation\rotation-flags.json` on Windows, `~/Library/Logs/OpenCodeRotation/rotation-flags.json` on macOS, `$XDG_STATE_HOME/OpenCodeRotation/rotation-flags.json` (default `~/.local/state`) elsewhere. Keys: `patches`, `codexPool`, `codexPoolIds`, `excludeIds`, `fallbackRotation`, `poolScopeRecovery`, `preferTokenSharing`, `syntheticUser`, `antiAbuse`, `authGuard`, `backoff`, `win32Storage`, `dashboard` (boolean or string), `rotationExclusionMS`, `recoveryTimeoutMS` (number).
- **Pool ids or labels.** `OPENAI_OAUTH_CODEX_POOL_IDS` accepts credential ids or labels. Ids are regenerated when a credential is re-created by a fresh sign-in, so labels are the more stable choice for a long-lived pool; both are matched case-insensitively, and an entry that matches nothing is simply ignored.
- **An empty pool list is not an error.** With `OPENAI_OAUTH_CODEX_POOL=1` but a list that is empty or matches no credential, the plugin behaves as if the pool were disabled and treats every credential individually — only the grouping is lost, not rotation.
- **Excluded credentials.** `OPENAI_OAUTH_EXCLUDE_IDS` lists credential ids or labels, comma- or space-separated and matched case-insensitively: an excluded credential is never chosen by rotation and is left out of the rotation inventory, but it can still be activated manually. The usual case is keeping a whole pool unused until its quota resets.

## Dashboard

The dashboard is opt-in: it exists only when `OPENAI_OAUTH_DASHBOARD` and `OPENAI_OAUTH_PATCHES` are both present as exactly `1` (raw, untrimmed), with both read before startup. Otherwise nothing listens and the pages below are not produced.

- **Loopback only.** The listener binds IPv4 `127.0.0.1`; it is not reachable from another host or interface.
- **Authenticated.** Every request carries a token; unauthenticated requests are rejected. The page shows no tokens, credentials or raw credential ids — only runtime-derived connection labels, kept in memory and never persisted.
- **Opening it.** The plugin writes a private `dashboard-launch.html` into the `OpenCodeRotation` directory. Open that file in a browser; it carries a one-use link.
- **The link is sensitive.** The link is valid for 60 seconds and only once. Anyone holding it can act on the dashboard while it is valid, so do not copy or share the file. When the link expires or has been used, reopen `dashboard-launch.html` to obtain a fresh one.
- **Profile capacity.** The dashboard shows all profiles at once; four connected logins are kept, and a fifth valid login replaces the least recently used of the four.
- **Navigation.** Views are reached from the header navigation.
- **Dark mode.** Appearance follows the operating system's dark-mode setting.
- **Session lifetime.** An authenticated session is idle for 15 minutes and then ends. The dashboard's own idle clock restarts only when the listener starts, on a successful bootstrap and on an authenticated Switch; read polling does not touch it. After 15 idle minutes the listener closes and the plugin removes `dashboard-launch.html`, so the dashboard is gone rather than suspended. Run a plugin reload (`/reload`) to start a new listener and get a fresh launcher; reopening the old file does nothing once it is gone.
- **Manual switching.** Switch activates another already-connected profile and nothing else — it starts no prompt. Switch and resume activates the profile and continues the interrupted turn, but only for a unique eligible interruption; otherwise it behaves like Switch. The eligibility conditions are the ones in [Behaviour](#behaviour).
- **Read-only views.** The dashboard shows live status and the log and error views described under [Data and reporting](#data-and-reporting); those views change nothing.

## Data and reporting

Local reporting is automatic, not configurable, and is **off on Windows** and on any host where the required POSIX protections are unavailable — owner-only permissions, no-follow opens and atomic temp-plus-rename writes. Where those protections cannot be guaranteed, nothing is written: `rotation.log`, `error-history.json`, `usage.json` and `usage.html` do not exist. Rotation, exclusions, continuation and quota detection run independently of this and are unaffected. No variable enables or disables reporting, and `OPENAI_OAUTH_PATCHES` does not affect it.

On supported systems, `OpenCodeRotation` lives in the platform state/log location; the root guide describes how it is resolved.

| File | Contents |
|---|---|
| `rotation.log` | switches and suppression reasons; rolled to `rotation.log.1` at 256 KB |
| `error-history.json` | the latest 100 sanitized errors and alerts, bounded and private, separate from `rotation.log` |
| `usage.json` | per-profile counters: numbers `#N`, requests, errors, tokens. Credential ids are stored as SHA-256 with a local salt |
| `usage.html` | passive static panel rendered from `usage.json` and the error history: every profile at once and 10 combined log rows per page, no JavaScript and no controls |
| `dashboard-launch.html` | private browser launcher for the opt-in dashboard; holds the one-use 60-second link described under [Dashboard](#dashboard) |

No tokens, email addresses or raw credential ids are written to these files. Profile numbers `#N` are stable across upgrades on supported systems. `dashboard-launch.html` is a live access link, not a report: anyone who can read it can act on the dashboard while the link is valid.

## Limitations

- Only the `openai` provider is handled.
- Token-sharing account limits are not exposed by the API, so the plugin reacts to the error, not to remaining quota.
- When every profile is excluded, automatic rotation stops and waits for an exclusion to expire. A manual switch is available only through the opt-in dashboard.
- On Windows and where the required POSIX protections are unavailable, no report or statistics files are produced, so `#N` numbering and usage history are unavailable there; rotation itself still works.
- Statistics are derived from OpenCode events, an estimate rather than OpenAI billing data; some requests land in `unattributed`.
- Internal event and API names may change between OpenCode versions.

## Diagnostics

Reporting exists only on supported systems; on Windows or without the required POSIX protections there is no log to read and switching must be observed from the session itself.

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
- The old `openai-oauth-rotation` plugin is still installed. Remove it and run `/reload`.

Plugin load errors are reported in the OpenCode log; see the root guide for its location.

## Removal

1. Stop OpenCode.
2. Delete the plugin directory:

```bash
rm -rf ~/.config/opencode/plugins/opencode-gpt-rotation
```

3. Start OpenCode again. On supported systems, the `OpenCodeRotation` directory stays and is removed manually.