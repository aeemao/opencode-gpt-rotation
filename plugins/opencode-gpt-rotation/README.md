# opencode-gpt-rotation

OpenCode V2 plugin that switches the active OpenAI OAuth profile when a request fails with an explicit quota error, then continues the interrupted turn in the same session.

- Plugin id: `opencode-gpt-rotation`.
- Built against OpenCode V2 internal APIs and events. Other versions are unverified.
- Local patches are **off by default**: with `OPENAI_OAUTH_PATCHES` unset, behaviour matches the upstream version. See [Options](#options).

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

### Do not run it beside `openai-oauth-rotation`

The old plugin has a different id in its source. While its directory is present, both plugins run, activate profiles twice and race each other. Remove the old directory before installing this one:

```bash
grep -rl "id: 'openai-oauth-rotation'" ~/.config/opencode/plugins
mv ~/.config/opencode/plugins/openai-oauth-rotation ~/opencode-plugins-old/
```

The `OpenCodeRotation` data directory is shared by both versions and is not deleted on upgrade: on supported systems, profile numbers `#N` and accumulated statistics survive.

## Behaviour

- **Quota only.** Rotation starts only on an exact, attributed error code on provider `openai`: `provider.chatgpt-limit` or `provider.chatgpt-workspace-limit`. Generic `429`, rate-limit, timeout and network errors are not quota and never rotate.
- **Attribution required.** The error must belong to a specific tracked request and session. Ambiguous, unmatched, duplicated or unattributed events suppress rotation rather than guess (fail closed).
- **Fixed exclusion.** A profile that hit quota is excluded for 30 minutes (`1_800_000` ms). The window is not configurable, is not extended by repeated failures inside it (the earliest expiry wins), and is not persisted across restarts.
- **Reset on verified success.** A verified successful activation of a profile clears that profile's exclusion and failure state.
- **Deterministic order.** Numbered profiles `#N` from `usage.json` (where it is written) are visited first in ascending order, remaining profiles after them ordered by id. Traversal is circular, starts strictly after the current profile and skips excluded profiles.
- **Continuation.** After a verified switch the interrupted work is resumed in the same session: `/goal resume` when the failure paused a goal, otherwise one recovery message inside the same session, admitted only within the opt-in `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` window of the failure. Default `5000` ms; the value is capped at `30000` ms, so a larger setting is clamped.
- **Persistence is automatic and separate.** On supported systems `rotation.log`, `usage.json` and `usage.html` are written without any option; there is no toggle and `OPENAI_OAUTH_PATCHES` does not affect them. Where the required POSIX protections are unavailable, nothing is written and rotation is unaffected.
- **Deliberately absent:** host-credential pooling, persisted revocation guard, fallback rotation from an unattributable failure, automatic return to another credential method, long exclusions and exponential backoff.

## Options

All options are optional environment variables, read on each call, so a plugin reload applies a change.

| Variable | Type | Default | Effect |
|---|---|---|---|
| `OPENAI_OAUTH_PATCHES` | boolean-ish | off | Master switch for the local patches. `0` or `false` (case-insensitive, trimmed) disables them; any other non-empty value enables. |
| `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` | positive integer, milliseconds | `5000`, opt-in | Window after a quota failure in which the continuation message is admitted. Capped at `30000`; larger values are clamped. Empty, non-numeric or non-positive falls back to the default. |
| `OPENAI_OAUTH_SYNTHETIC_USER` | boolean-ish | off | Treats synthetic `<background-result …>` messages as user input, so they close the current turn. Only meaningful with `OPENAI_OAUTH_PATCHES` enabled. |

Example — enable the patches with a 10 s continuation window:

```bash
export OPENAI_OAUTH_PATCHES=1
export OPENAI_OAUTH_RECOVERY_TIMEOUT_MS=10000
export OPENAI_OAUTH_SYNTHETIC_USER=1
```

## Data and reporting

Local reporting is automatic, not configurable, and is **off on Windows** and on any host where the required POSIX protections are unavailable — owner-only permissions, no-follow opens and atomic temp-plus-rename writes. Where those protections cannot be guaranteed, nothing is written: `rotation.log`, `usage.json` and `usage.html` do not exist. Rotation, exclusions, continuation and quota detection run independently of this and are unaffected. No variable enables or disables reporting, and `OPENAI_OAUTH_PATCHES` does not affect it.

On supported systems, `OpenCodeRotation` lives in the platform state/log location; the root guide describes how it is resolved.

| File | Contents |
|---|---|
| `rotation.log` | switches and suppression reasons; rolled to `rotation.log.1` at 256 KB |
| `usage.json` | per-profile counters: numbers `#N`, requests, errors, tokens. Credential ids are stored as SHA-256 with a local salt |
| `usage.html` | static panel rendered from `usage.json`, no JavaScript |

No tokens, email addresses or raw credential ids are written to these files. Profile numbers `#N` are stable across upgrades on supported systems.

## Limitations

- Only the `openai` provider is handled.
- Token-sharing account limits are not exposed by the API, so the plugin reacts to the error, not to remaining quota.
- When every profile is excluded, rotation stops and waits for an exclusion to expire. There is no manual switch.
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

- All remaining profiles are inside their 30-minute exclusion window.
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