# AGENTS.md — opencode-gpt-rotation

Maintenance instructions for an AI agent working on the OpenCode plugin `opencode-gpt-rotation`. Write code, documentation and reports in English. Never put secrets (tokens, email addresses, raw account ids) into code, logs or reports: reports use profile numbers `#N` and event types only.

## Contract

The plugin rotates the active OpenAI OAuth profile on an **exact, attributed** failure and continues the interrupted turn. Quota failures and confirmed account failures rotate; every other failure is logged and left alone. The scope is deliberately narrow; the items listed as absent must stay absent unless the user asks for them explicitly:

- Rotation triggers, all on provider `openai`: `provider.chatgpt-limit`, `provider.chatgpt-workspace-limit` and `provider.auth`. The two quota types need no further evidence. `provider.auth` qualifies only when the same credential is confirmed in one of exactly two ways: a fresh inventory read whose nested status is `connection.status.status === 'needs_auth'` and whose connection matches the observed credential, or a parsed `response.body` JSON whose `code` or `error.code` is exactly `subscription_sharing_invalid_user` or `chatpass_v2_invalid_authorization_context`. A flat `status: 'needs_auth'`, an unparsed body scanned for text, and prefix, suffix or substring matches do not qualify.
- Denial precedence. A failure carrying more than one signal is denied before it can qualify, in this order: HTTP `403`, then a country/region block, then a generic `429` or rate-limit code. Country, region, network and unknown failures stop rotation — they are logged and never replayed on another profile.
- Attribution. Only one uniquely attributed, terminal `openai` step may activate a rotation; ambiguous, unmatched, duplicated, stale and foreign-epoch failures suppress it.
- Failure state, upstream: one fixed 30-minute exclusion (`1_800_000` ms), cleared for a profile on verified successful activation. No configurable or long exclusion, no exponential backoff, no persisted blocklist. With the optional patch layer on — off by default — the base can be lengthened and backoff added, exactly as Invariant 4 states.
- Every failure is logged, quota or not: sanitized `step`, `execution`, `tool` and `compaction` failures and every scheduled retry, in `rotation.log`, with a separate bounded `error-history.json` (Invariant 8).
- Continuation stays scoped to the interrupted chat and its Goal: `/goal resume` when the failure paused a goal, otherwise one recovery message in the same session. The plugin never prompts the user on its own; a bare switch (see below) sends nothing at all.
- No host-credential pooling, no revocation guard file, no fallback rotation from unattributable failures, no automatic return to another credential method, no secret or token resolution. Fallback rotation is opt-in and narrow: with `OPENAI_OAUTH_PATCHES=1` and `OPENAI_OAUTH_FALLBACK_ROTATION=1` only a step failure whose error text or code contains the account quota-rejection marker `subscription_sharing_usage_limit_exceeded` (the ChatGPT shared-subscription limit) and which is attributable to the currently active credential is a confirmed account rejection, and it rotates to the next profile logging reason `fallback`; the marker list lives in `FALLBACK_REJECTION_MARKERS` so it can be extended. Every other non-quota failure still stops exactly like upstream — the upstream tests assert that `api_error`, `rate_limit_exceeded`, `usage_limit_reached`, `provider.rate-limit` and auth errors do not rotate — and both flags off keeps upstream and rotates nothing.
- Two optional feature flags, both off unless present as exactly `1` in the environment the server starts with: `OPENAI_OAUTH_PATCHES` for patch and rotation behaviour, `OPENAI_OAUTH_DASHBOARD` for the control surface. One optional continuation window (`OPENAI_OAUTH_RECOVERY_TIMEOUT_MS`, default `5000`, capped at `30000`) and one optional message-classification flag (`OPENAI_OAUTH_SYNTHETIC_USER`).

Configuration is not environment-only: every `OPENAI_OAUTH_*` value can also come from `rotation-flags.json` in the private data directory. The file is re-read on plugin reload (and whenever its modification time changes), a present environment variable beats the file (an empty one hides it), the file beats the built-in default, and unknown or malformed keys are ignored silently. Numeric keys are `rotationExclusionMS` and `recoveryTimeoutMS`; the recovery window from the file follows the same positive-integer rule and the same `30000` ms cap as the variable.

## Control surface

- Manual switching is opt-in and requires **both** `OPENAI_OAUTH_PATCHES=1` and `OPENAI_OAUTH_DASHBOARD=1` before the server starts. Either flag absent, `0` or any other value and the control surface does not exist and nothing listens. The flags are read once at start: setting them later has no effect until the server is restarted.
- The listener binds IPv4 loopback `127.0.0.1` only — no `::1`, no other interface, no wildcard bind — so it is unusable from another origin or another host.
- Every request must carry the private internal launch capability of the running process. The launcher file `dashboard-launch.html` is regenerated automatically at every server start with the current ephemeral loopback port and a fresh capability; the capability is reusable for any number of opens while the process runs, never expires and is never consumed by the exchange. A capability issued by an earlier process is rejected. A graceful stop overwrites the launcher with an inert stopped page that carries no capability.
- The listener and its permanent launcher stay available until plugin disposal or server close; idleness does not shut them down. An abandoned authenticated session ends after 15 minutes (`900_000` ms) of idleness, a visible successful view poll renews only its own session, and reopening the launcher resumes the dashboard without a plugin reload. A closed session shows the neutral reconnect text `Open dashboard-launch.html to connect again.` (`RU` equivalent) rather than a refresh.
- It switches an already-connected profile through the same inventory and `Port`. It never resolves, reads or writes credentials, and never starts a prompt.
- A bare switch never prompts, never asks for confirmation and never emits a message. The switch-and-resume action exists only when exactly one unique eligible interrupted turn is pending; with zero or with several candidates it is not offered and only the plain switch remains.
- Two runtime preferences live in a private `preferences.json` as exactly `{"language":"en"|"ru","automaticTraversal":true|false}`, defaulting to `en` and `true` when the file is absent. The live dashboard opens in English and offers an EN/RU selector; the static pages stay fixed, English `usage.html` and Russian `usage.ru.html`, scriptless, report-only sibling links that are never global controls.
- Preference storage fails closed. Malformed, oversized or unsafely permissioned `preferences.json` suppresses autonomous switching and leaves the preference controls unavailable; read-only views keep working and the file is never silently rewritten.
- Writes are two bearer-authenticated `POST` routes under the same loopback and origin checks as every other dashboard request: `/preferences` takes exactly one of `{"language":"en"|"ru"}` or `{"automaticTraversal":true|false}`, and `/next` takes exactly `{"revision":string,"resume":boolean}`. Both keys, neither key, extra keys and unknown values are rejected. Saving a preference never switches a profile, and neither route renews an idle session.
- `automaticTraversal` off suppresses autonomous rotation after logging on qualifying quota and confirmed `provider.auth` failures, retaining a unique resumable interruption; manual switch and switch-and-resume stay available. With it off, `POST /next` `resume:false` activates the next circular eligible connected OAuth profile, skipping active, unavailable, excluded and non-selectable ones, may report `Profile activated. Quota not verified.`, and sends no test prompt. `resume:true` requires exactly one unique unexpired recoverable interruption: it switches first, then resumes.
- Bounded traversal advances only on a subsequent independently confirmed quota or account failure of the recovered request, inside the original absolute recovery deadline and the eligible membership frozen at the start, each profile at most once. Verified success, a denial, exhaustion, the deadline, new user input, an unrelated profile/model/epoch, ambiguity or a mode/owner change cancels it, and it never re-enables automatic mode.
- Lineage caveat: `model.request` carries no user message id or text, so post-recovery lineage covers only the single next primary same-session/agent/model request after the exact admitted recovery. Only lineage tracking for a goal-resumed request followed across a manual bounded traversal is unsupported; `/goal resume` behaviour itself is unchanged and is not removed.

## Layout

| File | Role |
|---|---|
| `index.ts` | `Plugin.define({ id: 'opencode-gpt-rotation' })`, the `model.request` hook scoped to `providerID: 'openai'`, event subscription, inventory, policy `Port`, continuation scheduler, usage observation. |
| `policy.ts` | Pure policy: trigger gate for classified failures, candidate selection, traversal order, exclusion handling, chain reset. No I/O, only `Port` and `Gate`. |
| `failure.ts` | Failure classification: the exact trigger set, `provider.auth` confirmation (nested `needs_auth`, strict body `code` / `error.code`), denial precedence (`403`, country/region, generic `429`), the sanitized `step` / `execution` / `tool` / `compaction` classes and `retry scheduled`. No I/O. |
| `continuation.ts` | Pure continuation policy: recovery decision, admission, message text and metadata key, timeout constants. |
| `flags.ts` | Environment flags and their defaults. |
| `reporting.ts` | `rotation.log` writer (allowlisted format, 256 KB roll), shared write queue. |
| `dashboard.ts` | Static `usage.html` (English) and `usage.ru.html` (Russian) render: scriptless, report-only sibling links, never global controls. |
| `dashboard-live.ts` | Live dashboard view with runtime-only safe connection labels and the EN/RU selector. |
| `dashboard-history.ts` | Bounded private `error-history.json` and the ten-row paginated log views. |
| `dashboard-control.ts` | Opt-in, authenticated, loopback-only manual switching and the `POST /preferences` and `POST /next` routes: it validates requests and delegates through the host. It writes no preference file. |
| `usage.ts` | `usage.json` counters and profile numbering; also the owner of `preferences.json` persistence through `loadPreferencesFile`, `getPreferences`, `updatePreferences` and `serializePreferences`. |
| `paths.ts` | Resolution of the platform `OpenCodeRotation` directory and safe env reads. |

## Invariants

Violating any of these is a critical bug, even with green tests.

1. **Existing credentials only.** Activation goes through `ctx.credential.activate`. The plugin never creates accounts, copies credentials, or reads tokens and secrets.
2. **Exact qualification.** Rotation is reachable only from `provider.chatgpt-limit`, `provider.chatgpt-workspace-limit`, or a `provider.auth` confirmed by a fresh matching nested `connection.status.status === 'needs_auth'` or by a parsed `response.body` JSON `code` / `error.code` equal to one of the two documented codes, on an `openai` provider, and must be attributable to one tracked terminal step. `403`, country/region blocks, network failures, timeouts, generic `429`, rate-limit codes and unknown payload shapes never rotate.
3. **Fail closed.** Ambiguous sessions, duplicate inventory entries, stale snapshots, foreign epochs and unknown payload shapes suppress rotation instead of guessing.
4. **One exclusion base, fixed by default.** With `OPENAI_OAUTH_PATCHES` unset the base exclusion is exactly `EXCLUSION_MS` (`1_800_000` ms) and not configurable; with the patches on it is `rotationExclusionBaseMS()` — `18_000_000` ms by default, overridable by `OPENAI_OAUTH_ROTATION_EXCLUSION_MS` and `0` meaning no exclusion. Except in that unpatched base case the backoff multiplier and the earliest-wins merge apply on top. Repeated failures inside an open window keep the earliest expiry; a verified successful activation clears the profile's state.
5. **Patches off by default.** With `OPENAI_OAUTH_PATCHES` unset or `0`/`false`, behaviour equals the upstream version. No patch may become active without the flag, and the control surface additionally needs `OPENAI_OAUTH_DASHBOARD=1`; both are read before the server starts.
6. **Bounded continuation.** The recovery message is admitted only inside `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` (default `5000`); new user input or a profile/model change cancels admission. The window is positive-integer only; invalid values fall back to the default.
7. **State commits once, before activation.** Exclusion, cooldown and chain state are written on the final `now()` tick; a rejected rotation must leave the gate unchanged.
8. **Reporting is allowlisted.** `rotation.log`, `error-history.json`, `usage.json` and `usage.html` carry profile numbers `#N`, event types, error classes, reasons and counters — never tokens, emails, raw credential ids, request or response bodies, or full provider errors. `error-history.json` is private, separate from `rotation.log` and bounded to the most recent 100 entries. Connection labels are derived at runtime, kept in memory and never persisted. `usage.json` keys credential ids by SHA-256 with a local salt.
9. **Portable paths.** Resolve the data directory through `paths.ts` and `node:path.join`, write through temp plus `rename`, and apply owner-only permissions where the platform supports them.
10. **No side effects on unrequested turns.** Do not run model calls while the user has an active session unless asked: a test request can switch their profile and cut a turn short.
11. **Edit sources only.** Change the files in this directory, not the installed copy under `~/.config/opencode/plugins/opencode-gpt-rotation`.
12. **Never log request or response bodies**, full provider errors or account ids.
13. **No unsolicited interaction.** The plugin never prompts, opens a dialog or asks for confirmation. Manual switching is reachable only through the opt-in authenticated loopback control, which does not exist unless both flags are set, and a bare switch sends no message.
14. **The pool layer stays outside the credential API.** The `codex-pool` layer never calls `connection.resolve` or any `ctx.credential.*` method for its members, and it never derives membership on its own: the members are exactly what `OPENAI_OAUTH_CODEX_POOL_IDS` lists, because the host exposes no non-secret method id on a connection. The layer is fully gated by `OPENAI_OAUTH_PATCHES` and `OPENAI_OAUTH_CODEX_POOL`; with either flag off, inventory, ordering and activation are behaviourally identical to upstream.
15. **The guard file is optional and id-only.** `guard.json` holds revoked credential ids with a timestamp and the reason `auth-revoked` — never a token, email, label or request body. Persistence is best-effort: where private storage is unavailable (Windows without `OPENAI_OAUTH_WIN32_STORAGE=1`) the same guard lives in memory for the current process only, and an unreadable, corrupt or absent file must never break the plugin or block a rotation by accident.
16. **Preferences fail closed.** `preferences.json` carries only `language` (`en` or `ru`) and `automaticTraversal` (boolean), defaulting to `en` and `true` when absent. Malformed, oversized or unsafely permissioned storage suppresses autonomous switching and disables the preference controls instead of guessing; it is never silently rewritten. Saving a preference activates no profile and renews no session.

## Logs and error history

- One line per failure, quota or not: timestamp, class (`step`, `execution`, `tool`, `compaction`), profile `#N` when attributable, and an allowlisted error type or code. Every `retry scheduled` event gets the same treatment.
- `error-history.json` is separate from `rotation.log`, private and bounded; it holds the same sanitized shape, keeps the most recent 100 entries and no raw ids.
- A full traversal and its exhaustion are reported together, once per cycle: one line combining the walk over the eligible profiles and the exhaustion verdict, not one line per profile.
- The dashboard renders all profiles at once, and its log views paginate ten rows per page.
- Connection labels are derived at runtime for display only.

## Workflow

1. Edit sources here; keep all files flat with explicit `.ts` relative imports.
2. Type-check when a toolchain is available:

```bash
bunx tsc --noEmit --allowImportingTsExtensions ./index.ts
```

3. Run the tests:

```bash
node --experimental-strip-types --test tests/opencode-gpt-rotation*.test.ts
```

4. Copy the changed `.ts` files into the installed plugin directory, then reload OpenCode (`/reload` or a restart) and confirm the plugin is `active`. Flag changes need a server restart, not only a reload.
5. Confirm the old `openai-oauth-rotation` directory is absent.

## Test checklist

- Types and syntax: `bunx tsc --noEmit` over every file, zero errors; test suite green.
- Qualification: both quota codes rotate. `provider.auth` rotates with a fresh matching nested `connection.status.status === 'needs_auth'` or a strict `response.body` `code` / `error.code` match, and activates nothing for a flat status, an unparsed body or any other code.
- Denial precedence: `403` outweighs a country/region block, which outweighs a generic `429`; none of the three rotates, and region, network and unknown failures log without switching.
- Attribution: an unattributable or ambiguous failure logs suppression and activates nothing.
- Logging: one sanitized line each for a `step`, `execution`, `tool` and `compaction` failure and for `retry scheduled`; `error-history.json` stays bounded at 100 entries and id-free; one cycle reports traversal and exhaustion together.
- Control: the loopback control is inert unless both flags are `1` before start, rejects unauthenticated requests, binds `127.0.0.1` only, keeps the same loopback, `Host`, `Origin`, fetch-metadata and JSON-body protections, accepts the current process capability repeatedly and rejects a capability from an earlier process, keeps listening until plugin disposal, ends an abandoned session after 15 idle minutes and resumes from the launcher without a reload, never resolves credentials and never prompts.
- Control actions: a bare switch sends no message; switch-and-resume is rejected when there are zero or several eligible interrupted turns.
- Preferences: `/preferences` accepts exactly one key — `language` as `en` or `ru`, or `automaticTraversal` as a boolean — and rejects both keys, neither key, extra keys and unknown values; a save activates no profile and renews no idle session. `/next` rejects anything other than `{"revision":string,"resume":boolean}`.
- Preference storage: an absent `preferences.json` yields `en` and `true`; malformed, oversized or wrongly permissioned storage suppresses autonomous switching, disables the controls and leaves read-only views working.
- Traversal off: a qualifying quota or confirmed account failure is logged with no automatic switch and leaves a unique resumable interruption for manual switch-and-resume; manual switching is unaffected.
- Next: `{"revision":string,"resume":false}` activates the next circular eligible connected profile, skipping active, unavailable, excluded and non-selectable profiles, and sends no test request; `resume:true` is rejected without exactly one unique unexpired recoverable interruption.
- Bounded traversal: the chain advances only on a further confirmed quota or account failure of the recovered request, inside the original deadline and the frozen eligible set, once per profile; success, denial, exhaustion, deadline, new input, unrelated profile/model/epoch, ambiguity and mode/owner change each stop it, and it never re-enables automatic mode.
- Language and reports: the live dashboard opens in English and switches to Russian; `usage.html` stays English and `usage.ru.html` its Russian sibling, both scriptless and report-only with no global controls.
- Exclusion: with `OPENAI_OAUTH_PATCHES` off the window is `1_800_000` ms; with the patches on it is `rotationExclusionBaseMS()` (`18_000_000` by default, override via `OPENAI_OAUTH_ROTATION_EXCLUSION_MS`, `0` disables it) with the backoff multiplier and the earliest-wins merge applied; in both modes a second failure inside an open window keeps the earlier expiry and a verified success clears it.
- Order: numbered profiles ascending from `usage.json`, the rest by id, circular from after the current profile, excluded profiles skipped.
- Continuation: a switch resumes once inside the window; an expired window or intervening user input does not.
- Concurrency: a duplicate event during an in-flight rotation produces no second activation.
- Reporting: `rotation.log`, `error-history.json`, `usage.json` and `usage.html` contain no tokens, emails or raw credential ids; `rotation.log` rolls at 256 KB, the dashboard shows all profiles at once and ten log rows per page.
- Flags: unset `OPENAI_OAUTH_PATCHES` reproduces upstream behaviour; numeric parsing rejects empty, non-numeric and non-positive input.

## Known limitations

- Internal OpenCode V2 APIs and event names may change between versions; only the tested version is claimed.
- `provider.auth` confirmation and the `403` / country-region / generic-`429` signals depend on error payload shapes that are only claimed for the tested version.
- Token-sharing account limits are not exposed by the API, so the plugin reacts to failures only.
- Manual switching exists only behind the opt-in loopback control; with it off, an exhausted inventory means rotation waits for an exclusion to expire.
- Statistics are estimated from plugin events; some requests land in `unattributed` and nothing is billed-accurate.
- `model.request` carries no user message id or text, so post-recovery lineage is limited to the single next primary same-session/agent/model request. Only lineage tracking for a goal-resumed request followed across a manual bounded traversal is unsupported; `/goal resume` itself still runs and is not removed.
- Malformed, oversized or unsafely permissioned `preferences.json` disables autonomous switching and the preference controls; only `language` and `automaticTraversal` are runtime preferences, while the flags, the recovery window and the 30-minute exclusion remain outside the dashboard.