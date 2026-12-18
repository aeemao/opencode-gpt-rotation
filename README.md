![opencode-gpt-rotation](assets/rotation.svg)

**English** · [Русский](README.ru.md) · [Español](README.es.md) · [简体中文](README.zh-CN.md)

# opencode-gpt-rotation

An OpenCode V2 plugin: when OpenAI returns one of the supported failures (an explicit limit-exhausted error, a `provider.auth` failure with a fresh nested `needs_auth`, or a strict supported error code), the plugin switches the globally active OpenAI OAuth profile to the next eligible one and makes a single best-effort attempt to continue the interrupted work.

OpenCode V2 · [MIT](LICENSE)

[Quick start](#quick-start) · [Usage](#usage) · [Stats](#stats) · [Dashboard](#dashboard) · [Troubleshooting](#troubleshooting) · [FAQ](#faq)

<a id="quick-start"></a>
## Quick start

Requirements:

- OpenCode V2 (desktop app with a local server, or CLI).
- Two or more OpenAI OAuth profiles already connected.
- Profiles must be connected via OAuth. API-key profiles, profiles with a sign-in error and profiles that need a new sign-in do not take part in rotation.

> [!WARNING]
> **If you previously had `openai-oauth-rotation`, upgrade first and then install.** Do not keep both versions in `~/.config/opencode/plugins/`: they share internal lock keys, do not isolate from each other, and both will activate on the same limit error. The step order is in [Upgrade from openai-oauth-rotation](#upgrade).

```bash
git clone https://github.com/aeemao/opencode-gpt-rotation.git
mkdir -p ~/.config/opencode/plugins
cp -R opencode-gpt-rotation/plugins/opencode-gpt-rotation ~/.config/opencode/plugins/
```

Install only the `plugins/opencode-gpt-rotation` subdirectory: the rest of the repository is sources, tests and documentation. Nothing needs to be written to `opencode.json`; global plugins in `~/.config/opencode/plugins/` load automatically. The dashboard and the patches stay off until their two environment variables are set; see [Configuration](#configuration).

If OpenCode is already running, it normally reloads plugins by itself. If that did not happen, run `/reload` in OpenCode. No app restart is needed.

<a id="upgrade"></a>
## Upgrade from openai-oauth-rotation

There is one rule: no copy of the old version may remain in the plugins directory.

1. Find the old plugin by its identifier, not by directory name. The old version declares `id: 'openai-oauth-rotation'`; this one declares `id: 'opencode-gpt-rotation'`; a hand-renamed directory is still the old version.

```bash
grep -rl "id: 'openai-oauth-rotation'" ~/.config/opencode/plugins
```

2. Take the directory you found out of discovery: move it outside `~/.config/opencode/plugins/`:

```bash
mkdir -p ~/Desktop/opencode-plugins-old
mv ~/.config/opencode/plugins/openai-oauth-rotation ~/Desktop/opencode-plugins-old/
```

If step 1 reported a different path, substitute it in the `mv`.

3. Install the new version and check that the old one is no longer in discovery:

```bash
cp -R opencode-gpt-rotation/plugins/opencode-gpt-rotation ~/.config/opencode/plugins/
grep -rl "id: 'openai-oauth-rotation'" ~/.config/opencode/plugins
```

The second `grep` should print nothing. Then `/reload`. The `~/Library/Logs/OpenCodeRotation/` directory is shared by both versions: the log and statistics are preserved and profile numbers do not change.

<a id="usage"></a>
## Usage

What the plugin does:

- Reacts only for the `openai` provider, and only to three supported failure classes: an exact quota exhaustion (`provider.chatgpt-limit`, `provider.chatgpt-workspace-limit`), an auth failure OpenCode marks `provider.auth` when a matching fresh nested `needs_auth` for the same profile is present, or one of the strict supported error codes. A generic 429, a geo block, a network failure and a 5xx response are outside that set and stop rotation.
- Switches the active profile through the usual activation API of an already connected profile: no tokens are read and no new sign-in is required.
- After a confirmed activation, makes a single best-effort attempt to continue the interrupted work: `/goal resume` if the goal was paused because of this failure, otherwise a message asking the model to continue the answer.
- Writes a local log, statistics and an HTML dashboard to `~/Library/Logs/OpenCodeRotation/`.
- Shows a notification through `osascript`, when it is available, only after the new profile is confirmed active.

### Rotation

On a supported failure, the plugin:

1. determines the profile the failure occurred on and confirms it is still active;
2. chooses the next eligible profile in circular order after the current one, skipping profiles already exhausted in this chain;
3. fixes the choice, activates the profile and verifies that the active one is exactly that profile;
4. writes the confirmation to the log and starts the attempt to continue the work.

Compact example with three connected profiles:

```text
profiles #1 #2 #3 · limit error on #1
→ activate #2, confirmed → limit error on #2
→ activate #3, confirmed → limit error on #3
→ no eligible profile left in this chain: stop until the chain resets
```

Traversal order is set by the permanent profile numbers shown in the dashboard: profiles go in ascending number order, circularly, starting strictly after the current one, so every profile keeps its place regardless of the order in which OpenCode returned the connection list. Profiles whose number is not yet known go after the numbered ones, in the order of their identifier codes. If the numbers are unavailable or the projection is invalid (wrong size, repeated, not an integer), the whole ordering is discarded and traversal uses that same deterministic identifier order. Order is computed once per switch, there is no randomness, and the current profile is never chosen again.

Each profile is tried at most once per sequential failure chain. When no eligible profiles remain in the chain, switching stops. Chain memory is reset after one confirmed successful step on the current profile, after a manual profile change, and 120 seconds after the last switch; from that point all eligible profiles are available again. The minimum interval between switches is 60 seconds; an exception is made for a failure on the profile that was just confirmed after the switch, since otherwise the chain could not continue. One lap is exhausted once: after every eligible profile has failed in the chain, rotation stops and does not start a second lap. A profile excluded after a switch stays excluded for a fixed 30 minutes; where several exclusions apply, the earliest expiry wins.

The profile change is global: it affects all OpenCode sessions, not only the one that failed. Duplicate identifiers in the connection list and an incomplete or unparseable API response are treated as “cannot switch”: the plugin prefers not to change the profile rather than pick the wrong one.

### Session recovery and goal resumption

Continuation runs only in a root session without a fork, with the same agent and the same model, and only if the last message is exactly that assistant answer which failed with the error and the original user message sits directly before it.

1. The goal is checked first. If it was paused precisely because of this failure (reason `The session failed: …` or `The goal stopped after an error`), `/goal resume` is called.
2. Otherwise, not earlier than 500 ms after the failure and before the continuation window elapses, a single visible message is queued asking the model to continue the unfinished answer within the original request and not to repeat actions already performed. The message is written in Russian by the plugin.

The attempt is single: it is logged before sending, and there are no retries and no alternative path if sending fails. The wait is cancelled by a new input or new activity in the session, by a profile change, and when the window elapses.

The window is `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS`: 5000 ms by default, clamped to at most 30000 ms, and honoured only while `OPENAI_OAUTH_PATCHES` is on. Empty, non-numeric or non-positive values fall back to 5000.

### Global profile effects

- Switching changes the global active OpenAI profile: the new profile also acts in other sessions, including ones already open.
- A manual profile change by the user resets the chain and is counted in statistics as a manual switch.
- The plugin does not modify `opencode.json` or other OpenCode files; `/reload` reloads plugins without restarting the app.

### Limitations

- The plugin relies on OpenCode V2 internal APIs and events, including the `provider.auth` connection metadata and its nested `needs_auth` flag, so behaviour on other versions is not guaranteed. Rotation covers only the supported failure set above; any other failure is left to OpenCode.
- Recovery is best-effort: the original request is not restarted and there is no guarantee that tools already executed will not run again. The model may repeat an action, so review the result.
- `model.request` carries no user message id, so recovery can only be tied to the single next primary request in the same session, agent and model after an admitted recovery. What is unsupported is only lineage tracking for a goal-resumed request followed across a manual bounded traversal; `/goal resume` itself is unchanged and is not removed.
- Optional features from other branches are not imported; only the controls documented here exist.
- The plugin does not increase quota or create accounts. It only moves work to another profile that is already connected.

<a id="configuration"></a>
## Configuration

There are no plugin options in `opencode.json`; the directory in `~/.config/opencode/plugins/` is enough and `/reload` is all a load fix needs. Two environment variables gate the optional patches and the dashboard; two more tune continuation. Further options, if any, are listed in the plugin README:

| Variable | Effect |
|---|---|
| `OPENAI_OAUTH_PATCHES` | Master switch for optional patches. Trimmed empty, unset, `0` and `false` count as off; any other value counts as on. |
| `OPENAI_OAUTH_DASHBOARD=1` | the dashboard entry points; on its own it does not turn the dashboard on |
| `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` | length of the continuation window in whole milliseconds: default `5000`, clamped to at most `30000`; empty, non-numeric or non-positive falls back to `5000`. Read only when `OPENAI_OAUTH_PATCHES` is on, so with patches off the window is always `5000`. |
| `OPENAI_OAUTH_SYNTHETIC_USER` | treats synthetic `<background-result …>` messages as user input, which closes the current turn. Off by default; only meaningful when `OPENAI_OAUTH_PATCHES` is on. |

The variables are read from the environment of the OpenCode server process, so they must be set before it starts; a value changed after the server is up has no effect until it restarts. Dashboard activation is the one exception to the general switch rule: it is enabled only when both variables are the literal `1`, so `OPENAI_OAUTH_DASHBOARD=1` alone is not enough and `true` for either does not enable it.

```bash
export OPENAI_OAUTH_PATCHES=1
export OPENAI_OAUTH_DASHBOARD=1
```

The plugin takes part in rotation only for profiles connected via OAuth. API-key profiles, profiles with a sign-in error and profiles that need a new sign-in are skipped.

### Removal

```bash
rm -rf ~/.config/opencode/plugins/opencode-gpt-rotation
```

Then `/reload`. Files in `~/Library/Logs/OpenCodeRotation/` are preserved; you can delete them by hand.

<a id="stats"></a>
## Stats

The files do not appear at the same time:

| File | Created | Contents |
|---|---|---|
| `~/Library/Logs/OpenCodeRotation/usage.json` | on the plugin's first start | local statistics |
| `~/Library/Logs/OpenCodeRotation/usage.html` | at the same location, refreshed every 10 seconds | dashboard |
| `~/Library/Logs/OpenCodeRotation/usage.ru.html` | written with `usage.html`, refreshed every 10 seconds | Russian translation of the same report: static, scriptless and report-only |
| `~/Library/Logs/OpenCodeRotation/dashboard-launch.html` | with the dashboard, regenerated at every server start and refreshed every 2 seconds | bookmarkable localhost launcher for the current process |
| `~/Library/Logs/OpenCodeRotation/error-history.json` | — | private file holding up to 100 sanitized error and exhaustion entries |
| `~/Library/Logs/OpenCodeRotation/rotation.log` | with the first logged event, so it may be missing before the first switch or first rejection | confirmed switches and the reasons a switch was discarded; moves to `rotation.log.1` above 256 KiB |

```bash
open ~/Library/Logs/OpenCodeRotation/usage.html
tail -n 20 ~/Library/Logs/OpenCodeRotation/rotation.log
```

Example lines:

```text
2026-01-01T10:00:00.000Z quota activated from=#1 to=#2 verified=#2
2026-01-01T10:00:30.000Z quota suppressed reason=cooldown
```

`reason=` accepts the rotation outcome values and rejection reasons: `cooldown`, `busy`, `stale`, `unavailable`, `failed`, `ignored`, `retired`, `quarantine`, `ambiguous`, `unmatched*`. The line contains only the timestamp, the outcome word and profile numbers.

<a id="dashboard"></a>
### Dashboard

Only the interactive dashboard requires both `OPENAI_OAUTH_PATCHES=1` and `OPENAI_OAUTH_DASHBOARD=1`, set literally on the server process before it starts. The static `usage.html` report works without them.

The offline reports are scriptless, so they only display the report and hold no live controls: `usage.html` is English and `usage.ru.html` is Russian.

- A page header, then all profiles at once, not only the rotating ones. Each profile appears as a safe label with its permanent `#N`; no email address or account identifier is shown.
- The colour scheme follows the system appearance automatically: dark when the system is dark, with no toggle.
- Journal events are listed 10 per page. `error-history.json` holds up to 100 sanitized error and exhaustion entries.
- Refresh: `usage.html` re-reads its state every 10 seconds; `dashboard-launch.html` re-reads every 2 seconds.
- `dashboard-launch.html` is the permanent bookmark for the dashboard: the same file is regenerated automatically at every server start, with the current ephemeral loopback port and a fresh internal capability. The capability can be reused for any number of opens while the process runs: it does not expire after 60 seconds and is not consumed by the exchange. The bookmark keeps working across restarts because that same file is updated in place; a token left over from an earlier process is rejected. A graceful stop overwrites the launcher with an inert stopped page that carries no token. Once enabled, the local listener and the launcher stay available until the plugin stops. A successful refresh in a visible tab keeps that session alive; 15 minutes without activity expire that session only, not the listener. A fifth launch replaces the least recently used session. After its session has ended, open `dashboard-launch.html` to connect again — no `/reload` is needed.
- A profile can be switched by hand from the dashboard. That switch is counted as manual and resets the chain; optionally, once, it can be followed by a single continuation of the interrupted chat, or by `/goal resume` when the goal is eligible.

Counters:

| Counter | Meaning |
|---|---|
| active profile | the profile OpenCode is using now |
| requests and errors | request and error counts collected from OpenCode events |
| data coverage over tokens | covered requests of all requests, with a percentage |
| switch history | confirmed switches, including manual ones |
| unattributed requests | requests that could not be assigned to any profile |

Statistics are an estimate from OpenCode events, not OpenAI billing data.

#### Preferences

The live dashboard opens in English and has an EN/RU selector. The setting is saved privately to `OpenCodeRotation/preferences.json`:

```json
{"language":"en","automaticTraversal":true}
```

`language` is `"en"` or `"ru"`; `automaticTraversal` is `true` or `false`. Both default to English and on. A malformed or unsafe `preferences.json` fails closed for automation, so an untrusted file never leaves rotation enabled.

`POST /preferences` takes a single field per request; `POST /next` takes `{"revision", "resume"}`. Both use the same bearer token, origin and loopback checks as the rest of the dashboard. Neither renews a dashboard session, and no profile is switched from `/preferences`.

#### Automatic switching off

With automatic switching off, rotation is suppressed on eligible quota failures and confirmed `provider.auth` account failures. The failure is still logged and the unique resumable interruption is kept, so a manual switch and its single continuation remain available.

#### Next working profile

With next working profile off, `POST /next` on its own activates the next eligible profile in sequential OAuth order without a test prompt, and reports that quota is not verified. It never enables automatic switching.

When a unique, unexpired, recoverable interruption is present, the same action switches and resumes first. Only a confirmed quota or `provider.auth` account failure attributable to that request then advances the traversal: it is bounded by the original deadline and by the eligible membership frozen at the start, and each profile is tried once. Success, a denial, exhaustion, new input, an unrelated transition, or a change of mode or owner cancels it.

<a id="privacy"></a>
## Privacy

- Tokens, email addresses, account identifiers and conversation text are neither copied nor stored.
- In `usage.json` the profile is stored as a SHA-256 of the identifier with a random salt; the salt is in the same file. Only profile numbers appear in the log, the dashboard, the notification and the switch history.
- The continuation message identifier is a hash computed from the session and the messages; conversation content is not part of it.
- `preferences.json` holds only the interface language and the automatic-switching toggle.
- The `~/Library/Logs/OpenCodeRotation/` directory is created with `0700` permissions and files with `0600`. `usage.json` and `usage.html` are written atomically via a temporary file; the log is append-only, without atomic rewrite.
- The plugin sends no telemetry and makes no network requests, apart from the usual calls to the local OpenCode API. The notification is shown with `osascript`, without network.
- Separately, about continuing the answer: it is a normal OpenCode request, so the existing conversation context may be sent to the provider under the newly active account. This follows from the profile change, and is not an additional data send by the plugin.

Log lines contain no personal data, so you can attach them to a bug report, but review them before publishing.

<a id="troubleshooting"></a>
## Troubleshooting

Start with the log: it already contains the reason no switch happened.

```bash
tail -n 40 ~/Library/Logs/OpenCodeRotation/rotation.log
grep -c 'quota activated' ~/Library/Logs/OpenCodeRotation/rotation.log
grep 'reason=' ~/Library/Logs/OpenCodeRotation/rotation.log | tail -n 20
```

| Reason | Meaning |
|---|---|
| `cooldown` | 60 seconds have not passed since the previous switch, or the error did not come from the freshly confirmed profile. |
| `busy` | a switch is already in progress, so this failure was not acted on. |
| `stale` | the error snapshot is out of date (more than 120 seconds) or the profile changed in the meantime; there is nothing to wait for, repeat the request. |
| `unavailable` | the connection list or the active profile cannot be read, or there is no eligible profile. |
| `failed` | activation failed, or the profile active after the switch is not the one that was chosen. |
| `ignored` | the failure is not in the supported set, so rotation does not apply. |
| `ambiguous`, `unmatched*`, `retired`, `quarantine` | an OpenCode event could not be matched to the request unambiguously; the plugin discarded the switch. |

If there is no line at all, check that the directory is in `~/.config/opencode/plugins/`, that the old `openai-oauth-rotation` has been moved out of it, and run `/reload`.

The `usage.html` dashboard opens locally, without JavaScript or external resources; its counters update on the next state write and the page re-reads the file every 10 seconds. `dashboard-launch.html` re-reads every 2 seconds and carries the bookmarkable localhost link for the current process, rewritten at each server start. Only the interactive dashboard requires both `OPENAI_OAUTH_PATCHES=1` and `OPENAI_OAUTH_DASHBOARD=1`, set literally before the server starts. The static `usage.html` report works without them.

<a id="faq"></a>
## FAQ

<details>
<summary>Does the profile switch on any 429 or network error?</summary>

No. Quota rotation needs an exact quota exhaustion (`provider.chatgpt-limit` or `provider.chatgpt-workspace-limit`) on the `openai` provider; auth rotation needs `provider.auth` together with a matching fresh nested `needs_auth` for that same profile; one of the strict supported error codes also qualifies. A generic 429, a geo block, a timeout, a network failure and a 5xx response are treated as temporary: rotation stops and no profile is switched.

</details>

<details>
<summary>Does the plugin circumvent ChatGPT limits?</summary>

No. It does not increase quota or create accounts: it moves work to another already connected OAuth profile when OpenAI explicitly reports that the limit is exhausted.

</details>

<details>
<summary>How is the next account chosen?</summary>

By the permanent dashboard numbers: traversal goes in ascending number order, circularly, starting strictly after the current profile and skipping profiles already exhausted in the current chain. Profiles without a known number go after the numbered ones, in identifier order; if numbers are unavailable, the whole traversal uses that same identifier order. The order of the connection list does not influence it and there is no randomness.

</details>

<details>
<summary>Why is there no continuation after the switch?</summary>

Continuation is best-effort and is sent at most once. If the session is still busy, the log shows `recovery reason=waiting-idle`: the plugin waits for it to become free and re-checks the session within the continuation window, after which it writes `recovery reason=expired` and abandons the attempt. That window is `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` — 5000 ms by default, at most 30000 ms, read only while `OPENAI_OAUTH_PATCHES` is on. The entries `recovery reason=goal-returned` and `recovery reason=prompt-returned` only mean that `/goal resume` or the message send returned without an error; they do not prove that the model continued the work. A partially ready answer and earlier assistant steps do not prevent continuation; what matters is that the last message is still that failed answer. A new input, a profile change or a modified history cancel the attempt.

</details>

<details>
<summary>Can a tool run twice?</summary>

Yes. The plugin does not restart the original request; it asks the model to continue from the current state, and there is no reliable “exactly once” guarantee, so review the result.

</details>

<details>
<summary>Why can the log profile number differ from the dashboard one?</summary>

The log and the notification print the profile's position in the connection list at the moment of the switch, while traversal and the dashboard use the permanent numbers: they are different quantities. The switch history is best read in the dashboard, where you can see which number belongs to which profile.

</details>

<details>
<summary>Where are the log, statistics and dashboard stored?</summary>

In `~/Library/Logs/OpenCodeRotation/`: `rotation.log` (`rotation.log.1` after rotation), `usage.json`, `usage.html`, `usage.ru.html`, `dashboard-launch.html`, `error-history.json`. When the plugin is uninstalled, these files remain.

</details>

<details>
<summary>Is anything configured in <code>opencode.json</code>?</summary>

No plugin options. The `plugins/opencode-gpt-rotation` directory in `~/.config/opencode/plugins/` is enough; if the plugin does not load, run `/reload`. The only switches are the environment variables `OPENAI_OAUTH_PATCHES=1` and `OPENAI_OAUTH_DASHBOARD=1`, both literal and set before the server starts, plus the optional `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` window and the `OPENAI_OAUTH_SYNTHETIC_USER` classification flag ([Configuration](#configuration)).

</details>

<a id="contributing"></a>
## Contributing

Repository: <https://github.com/aeemao/opencode-gpt-rotation>

From the repository root:

```bash
node --experimental-strip-types --test tests/opencode-gpt-rotation*.test.ts
```

Node 22.15 or later on the 22.x branch, or 24 or later, is required: without it `--experimental-strip-types` does not work. The tests use the built-in test runner and do not touch the network or accounts.

<a id="support"></a>
## Support

Optional. If the plugin has been useful, you can send Toncoin (TON) on The Open Network to the address:

```text
UQC549GT-pEud4eCAzaTPB9mGKye1A5A2gnlNEHSIe3KN1RS
```

<a id="license"></a>
## License

MIT, Copyright (c) 2026 aeemao. The full text is in the [MIT](LICENSE) file.