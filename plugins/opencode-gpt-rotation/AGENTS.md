# AGENTS.md — opencode-gpt-rotation

Maintenance instructions for an AI agent working on the OpenCode plugin `opencode-gpt-rotation`. Write code, documentation and reports in English. Never put secrets (tokens, email addresses, raw account ids) into code, logs or reports: reports use profile numbers `#N` and event types only.

## Contract

The plugin rotates the active OpenAI OAuth profile on an **exact, attributed** quota error and continues the interrupted turn. The scope is deliberately narrow; the items listed as absent must stay absent unless the user asks for them explicitly:

- Rotation triggers: `provider.chatgpt-limit` and `provider.chatgpt-workspace-limit` on provider `openai`, attributed to a specific tracked request. Nothing else — no generic `429`, no rate-limit code, no timeout, no network error.
- Failure state: one fixed 30-minute exclusion (`1_800_000` ms), cleared for a profile on verified successful activation. No configurable or long exclusion, no exponential backoff, no persisted blocklist.
- No host-credential pooling, no revocation guard file, no fallback rotation from unattributable failures, no automatic return to another credential method, no secret or token resolution.
- One optional continuation window (`OPENAI_OAUTH_RECOVERY_TIMEOUT_MS`, default `5000`) and one optional message-classification flag (`OPENAI_OAUTH_SYNTHETIC_USER`). Patch behaviour is off by default (`OPENAI_OAUTH_PATCHES`).

## Layout

| File | Role |
|---|---|
| `index.ts` | `Plugin.define({ id: 'opencode-gpt-rotation' })`, the `model.request` hook scoped to `providerID: 'openai'`, event subscription, inventory, policy `Port`, continuation scheduler, usage observation. |
| `policy.ts` | Pure policy: quota qualification, candidate selection, traversal order, exclusion handling, chain reset. No I/O, only `Port` and `Gate`. |
| `continuation.ts` | Pure continuation policy: recovery decision, admission, message text and metadata key, timeout constants. |
| `flags.ts` | Environment flags and their defaults. |
| `reporting.ts` | `rotation.log` writer (allowlisted format, 256 KB roll), shared write queue. |
| `usage.ts` / `dashboard.ts` | `usage.json` counters and the static `usage.html` render. |
| `paths.ts` | Resolution of the platform `OpenCodeRotation` directory and safe env reads. |

## Invariants

Violating any of these is a critical bug, even with green tests.

1. **Existing credentials only.** Activation goes through `ctx.credential.activate`. The plugin never creates accounts, copies credentials, or reads tokens and secrets.
2. **Exact qualification.** Rotation is reachable only from `provider.chatgpt-limit` / `provider.chatgpt-workspace-limit` on an `openai` provider and must be attributable to one tracked request. Generic `429`, rate limits, timeouts and network failures stay untouched.
3. **Fail closed.** Ambiguous sessions, duplicate inventory entries, stale snapshots, foreign epochs and unknown payload shapes suppress rotation instead of guessing.
4. **One fixed exclusion.** The window is exactly `1_800_000` ms and is not configurable. Repeated failures inside an open window keep the earliest expiry; a verified successful activation clears the profile's state.
5. **Patches off by default.** With `OPENAI_OAUTH_PATCHES` unset or `0`/`false`, behaviour equals the upstream version. No patch may become active without the flag.
6. **Bounded continuation.** The recovery message is admitted only inside `OPENAI_OAUTH_RECOVERY_TIMEOUT_MS` (default `5000`); new user input or a profile/model change cancels admission. The window is positive-integer only; invalid values fall back to the default.
7. **State commits once, before activation.** Exclusion, cooldown and chain state are written on the final `now()` tick; a rejected rotation must leave the gate unchanged.
8. **Reporting is allowlisted.** `rotation.log`, `usage.json` and `usage.html` carry profile numbers `#N`, event types, reasons and counters — never tokens, emails or raw credential ids. `usage.json` keys credential ids by SHA-256 with a local salt.
9. **Portable paths.** Resolve the data directory through `paths.ts` and `node:path.join`, write through temp plus `rename`, and apply owner-only permissions where the platform supports them.
10. **No side effects on unrequested turns.** Do not run model calls while the user has an active session unless asked: a test request can switch their profile and cut a turn short.
11. **Edit sources only.** Change the files in this directory, not the installed copy under `~/.config/opencode/plugins/opencode-gpt-rotation`.
12. **Never log request or response bodies**, full provider errors or account ids.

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

4. Copy the changed `.ts` files into the installed plugin directory, then reload OpenCode (`/reload` or a restart) and confirm the plugin is `active`.
5. Confirm the old `openai-oauth-rotation` directory is absent.

## Test checklist

- Types and syntax: `bunx tsc --noEmit` over every file, zero errors; test suite green.
- Qualification: both quota codes rotate; a generic `429`, a timeout and a network error do not.
- Attribution: an unattributable or ambiguous failure logs suppression and activates nothing.
- Exclusion: the window is 30 minutes; a second failure inside it keeps the earlier expiry; a verified success clears it.
- Order: numbered profiles ascending from `usage.json`, the rest by id, circular from after the current profile, excluded profiles skipped.
- Continuation: a switch resumes once inside the window; an expired window or intervening user input does not.
- Concurrency: a duplicate event during an in-flight rotation produces no second activation.
- Reporting: `rotation.log`, `usage.json` and `usage.html` contain no tokens, emails or raw credential ids; `rotation.log` rolls at 256 KB.
- Flags: unset `OPENAI_OAUTH_PATCHES` reproduces upstream behaviour; numeric parsing rejects empty, non-numeric and non-positive input.

## Known limitations

- Internal OpenCode V2 APIs and event names may change between versions; only the tested version is claimed.
- Token-sharing account limits are not exposed by the API, so the plugin reacts to failures only.
- Statistics are estimated from plugin events; some requests land in `unattributed` and nothing is billed-accurate.