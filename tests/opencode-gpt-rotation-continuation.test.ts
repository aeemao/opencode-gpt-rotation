import test, { describe } from "node:test";
import assert from "node:assert/strict";

import {
  GOAL_SETTLE_MS,
  RECOVERY_TEXT,
  RECOVERY_TEXT_RU,
  RECOVERY_TIMEOUT_MS,
  buildRecoveryAdmission,
  decideRecovery,
  goalRecoveryKey,
  isRecoveryText,
  recoveryKey,
  sameModel,
} from "../plugins/opencode-gpt-rotation/continuation.ts";
import type {
  RecoveryCandidate,
  RecoverySnapshot,
} from "../plugins/opencode-gpt-rotation/continuation.ts";

const BASE_MODEL = { providerID: "openai", id: "gpt-5", variant: "high" };

function candidate(
  overrides: Partial<RecoveryCandidate> = {},
): RecoveryCandidate {
  return {
    sessionID: "ses-1",
    userMessageID: "user-1",
    assistantMessageID: "asst-1",
    agent: "build",
    model: { ...BASE_MODEL },
    targetConnectionID: "b",
    deadline: 10_000,
    ...overrides,
  };
}

function userMessage(
  id = "user-1",
  recoveryOrigin = false,
): {
  type: "user";
  id: string;
  recoveryOrigin: boolean;
} {
  return { type: "user", id, recoveryOrigin };
}

function assistantMessage(
  overrides: {
    id?: string;
    agent?: string;
    model?: { providerID: string; id: string; variant?: string };
    contentLength?: number;
    finish?: string;
  } = {},
) {
  return {
    type: "assistant" as const,
    id: overrides.id ?? "asst-1",
    agent: overrides.agent ?? "build",
    model: overrides.model ?? { ...BASE_MODEL },
    contentLength: overrides.contentLength ?? 0,
    finish: overrides.finish ?? "error",
  };
}

function snapshot(
  overrides: Partial<RecoverySnapshot> = {},
): RecoverySnapshot {
  return {
    sessionID: "ses-1",
    eligibleRoot: true,
    idle: true,
    agent: "build",
    model: { ...BASE_MODEL },
    messages: [userMessage(), assistantMessage()],
    ...overrides,
  };
}

describe("continuation policy", () => {
  describe("frozen constants", () => {
    test("exports the English recovery instruction as the default", () => {
      assert.equal(
        RECOVERY_TEXT,
        "Continue the unfinished response within the scope of the original request. Do not repeat actions already completed.",
      );
      assert.ok(!/[А-Яа-яЁё]/.test(RECOVERY_TEXT));
    });

    test("exports the original Russian recovery instruction unchanged", () => {
      assert.equal(
        RECOVERY_TEXT_RU,
        "Продолжи незавершённый ответ в рамках исходного запроса. Не повторяй уже выполненные действия.",
      );
    });

    test("exports the 5000ms recovery timeout", () => {
      assert.equal(RECOVERY_TIMEOUT_MS, 5000);
    });

    test("exports the 500ms goal settle window", () => {
      assert.equal(GOAL_SETTLE_MS, 500);
    });
  });

  describe("isRecoveryText", () => {
    test("accepts both exact recovery instructions", () => {
      assert.equal(isRecoveryText(RECOVERY_TEXT), true);
      assert.equal(isRecoveryText(RECOVERY_TEXT_RU), true);
    });

    test("rejects near matches and non-exact values", () => {
      const near = [
        ` ${RECOVERY_TEXT}`,
        `${RECOVERY_TEXT} `,
        `${RECOVERY_TEXT}.`,
        RECOVERY_TEXT.slice(0, -1),
        RECOVERY_TEXT.toLowerCase(),
        RECOVERY_TEXT.toUpperCase(),
        `x${RECOVERY_TEXT}`,
        `${RECOVERY_TEXT}${RECOVERY_TEXT_RU}`,
        `${RECOVERY_TEXT_RU} `,
        "Продолжи незавершённый ответ.",
        "",
      ];
      for (const value of near) {
        assert.equal(isRecoveryText(value), false, JSON.stringify(value));
      }
      for (const value of [null, undefined, 1, true, {}, [], ["ru"]]) {
        assert.equal(isRecoveryText(value), false, JSON.stringify(value));
      }
    });
  });

  describe("sameModel", () => {
    test("accepts identical provider, id and variant", () => {
      assert.equal(
        sameModel(
          { providerID: "openai", id: "gpt-5", variant: "high" },
          { providerID: "openai", id: "gpt-5", variant: "high" },
        ),
        true,
      );
    });

    test("treats an absent variant as equal to undefined", () => {
      assert.equal(
        sameModel(
          { providerID: "openai", id: "gpt-5" },
          { providerID: "openai", id: "gpt-5", variant: undefined },
        ),
        true,
      );
    });

    test("rejects any provider, id or variant difference", () => {
      const base = { providerID: "openai", id: "gpt-5", variant: "high" };
      const others = [
        { providerID: "openai-compatible", id: "gpt-5", variant: "high" },
        { providerID: "OPENAI", id: "gpt-5", variant: "high" },
        { providerID: "openai", id: "gpt-5-mini", variant: "high" },
        { providerID: "openai", id: "gpt-5", variant: "low" },
        { providerID: "openai", id: "gpt-5" },
        { providerID: "openai", id: "gpt-5", variant: "" },
      ];
      for (const other of others) {
        assert.equal(sameModel(base, other), false, JSON.stringify(other));
      }
    });

    test("rejects malformed models and extra fields", () => {
      const malformed: unknown[] = [
        null,
        undefined,
        "openai/gpt-5",
        { providerID: "openai" },
        { providerID: "openai", id: "" },
        { providerID: "openai", id: "gpt-5", variant: 3 },
        {
          providerID: "openai",
          id: "gpt-5",
          variant: "high",
          extra: "nope",
        },
      ];
      for (const value of malformed) {
        assert.equal(
          sameModel(value as never, BASE_MODEL),
          false,
          JSON.stringify(value),
        );
      }
    });
  });

  describe("recoveryKey", () => {
    test("returns a stable lowercase SHA-256 hex digest", () => {
      const key = recoveryKey(candidate());
      assert.match(key, /^[0-9a-f]{64}$/);
      assert.equal(recoveryKey(candidate()), key);
      assert.equal(
        recoveryKey(
          candidate({
            model: { providerID: "openai", id: "gpt-5", variant: "high" },
          }),
        ),
        key,
      );
      assert.ok(!key.includes("ses-1"));
      assert.ok(!key.includes("user-1"));
      assert.ok(!key.includes("asst-1"));
    });

    test("changes when the session or either turn message id changes", () => {
      const key = recoveryKey(candidate());
      assert.notEqual(recoveryKey(candidate({ sessionID: "ses-2" })), key);
      assert.notEqual(
        recoveryKey(candidate({ userMessageID: "user-2" })),
        key,
      );
      assert.notEqual(
        recoveryKey(candidate({ assistantMessageID: "asst-2" })),
        key,
      );
    });

    test("rejects a malformed candidate", () => {
      assert.throws(() => recoveryKey({} as never), TypeError);
      assert.throws(
        () => recoveryKey(candidate({ userMessageID: "" })),
        TypeError,
      );
    });
  });

  describe("goalRecoveryKey", () => {
    test("returns a stable lowercase SHA-256 hex digest", () => {
      const key = goalRecoveryKey("ses-1", "goal-1", 1234);
      assert.match(key, /^[0-9a-f]{64}$/);
      assert.equal(goalRecoveryKey("ses-1", "goal-1", 1234), key);
      assert.ok(!key.includes("ses-1"));
      assert.ok(!key.includes("goal-1"));
    });

    test("changes with session id, goal id or paused timestamp", () => {
      const key = goalRecoveryKey("ses-1", "goal-1", 1234);
      assert.notEqual(goalRecoveryKey("ses-2", "goal-1", 1234), key);
      assert.notEqual(goalRecoveryKey("ses-1", "goal-2", 1234), key);
      assert.notEqual(goalRecoveryKey("ses-1", "goal-1", 1235), key);
    });

    test("accepts a zero timestamp and rejects malformed inputs", () => {
      assert.match(goalRecoveryKey("ses-1", "goal-1", 0), /^[0-9a-f]{64}$/);
      const invalid: Array<[unknown, unknown, unknown]> = [
        ["", "goal-1", 1],
        [42, "goal-1", 1],
        ["ses\0x", "goal-1", 1],
        ["ses-1", "", 1],
        ["ses-1", null, 1],
        ["ses-1", "goal\0x", 1],
        ["ses-1", "goal-1", Number.NaN],
        ["ses-1", "goal-1", Number.POSITIVE_INFINITY],
        ["ses-1", "goal-1", "1234"],
      ];
      for (const [sessionID, goalID, pausedUpdatedAt] of invalid) {
        assert.throws(
          () =>
            goalRecoveryKey(
              sessionID as never,
              goalID as never,
              pausedUpdatedAt as never,
            ),
          TypeError,
          JSON.stringify([sessionID, goalID, pausedUpdatedAt]),
        );
      }
    });
  });

  describe("buildRecoveryAdmission", () => {
    test("queues the fixed text with derived id and marker metadata", () => {
      const c = candidate();
      const admission = buildRecoveryAdmission(c);
      assert.deepEqual(admission, {
        sessionID: "ses-1",
        id: `msg_${recoveryKey(c)}`,
        text: RECOVERY_TEXT,
        metadata: { openaiOAuthRecovery: 1 },
        delivery: "queue",
      });
    });

    test("keeps raw ids and extra fields out of id and metadata", () => {
      const c = candidate({
        sessionID: "ses_RAW_SESSION_123",
        userMessageID: "user_RAW_USER_456",
        assistantMessageID: "asst_RAW_ASSISTANT_789",
      });
      const admission = buildRecoveryAdmission(c);
      assert.match(admission.id, /^msg_[0-9a-f]{64}$/);
      assert.ok(!admission.id.includes("RAW_SESSION"));
      assert.ok(!admission.id.includes("RAW_USER"));
      assert.ok(!admission.id.includes("RAW_ASSISTANT"));
      const metadataSerialized = JSON.stringify(admission.metadata);
      for (const raw of ["RAW_SESSION", "RAW_USER", "RAW_ASSISTANT"]) {
        assert.ok(!admission.id.includes(raw));
        assert.ok(!metadataSerialized.includes(raw));
        assert.ok(!admission.text.includes(raw));
      }
      assert.deepEqual(Object.keys(admission.metadata), [
        "openaiOAuthRecovery",
      ]);
      assert.equal(admission.metadata.openaiOAuthRecovery, 1);
      assert.equal(admission.delivery, "queue");
    });

    test("rejects a malformed candidate", () => {
      assert.throws(
        () => buildRecoveryAdmission({} as never),
        TypeError,
      );
      assert.throws(
        () => buildRecoveryAdmission({} as never, "ru"),
        TypeError,
      );
    });

    test("uses the requested language for the text while identity stays stable", () => {
      const c = candidate();
      const english = buildRecoveryAdmission(c, "en");
      const russian = buildRecoveryAdmission(c, "ru");
      assert.equal(english.text, RECOVERY_TEXT);
      assert.equal(russian.text, RECOVERY_TEXT_RU);
      assert.deepEqual(russian, { ...english, text: RECOVERY_TEXT_RU });
      assert.equal(russian.id, `msg_${recoveryKey(c)}`);
      assert.deepEqual(russian.metadata, { openaiOAuthRecovery: 1 });
      assert.equal(russian.delivery, "queue");
      assert.equal(russian.sessionID, "ses-1");
    });

    test("falls back to English for an unrecognised language without changing identity", () => {
      const c = candidate();
      const base = buildRecoveryAdmission(c);
      for (const language of ["de", "EN", "", null, 1, {}]) {
        const admission = buildRecoveryAdmission(c, language as never);
        assert.equal(admission.text, RECOVERY_TEXT, JSON.stringify(language));
        assert.deepEqual(admission, base, JSON.stringify(language));
      }
      assert.deepEqual(buildRecoveryAdmission(c, undefined), base);
    });
  });

  describe("decideRecovery", () => {
    const before = 5_000;

    test("accepts the exact terminal error suffix with empty content", () => {
      assert.equal(
        decideRecovery(candidate(), snapshot(), before),
        "eligible",
      );
    });

    test("accepts an optional single trailing idle marker", () => {
      const withIdle = snapshot({
        messages: [userMessage(), assistantMessage(), { type: "idle" }],
      });
      assert.equal(
        decideRecovery(candidate(), withIdle, before),
        "eligible",
      );
    });

    test("rejects more than one trailing idle marker", () => {
      const twoIdle = snapshot({
        messages: [
          userMessage(),
          assistantMessage(),
          { type: "idle" },
          { type: "idle" },
        ],
      });
      assert.equal(
        decideRecovery(candidate(), twoIdle, before),
        "turn-changed",
      );
    });

    test("expires at the deadline boundary and accepts one tick earlier", () => {
      const c = candidate({ deadline: 10_000 });
      assert.equal(
        decideRecovery(c, snapshot(), 9_999),
        "eligible",
      );
      assert.equal(
        decideRecovery(c, snapshot(), 10_000),
        "expired",
      );
      assert.equal(
        decideRecovery(c, snapshot(), 10_001),
        "expired",
      );
    });

    test("reports expired before any snapshot mismatch", () => {
      const c = candidate({ deadline: 10_000 });
      const broken = snapshot({
        sessionID: "ses-other",
        idle: false,
        messages: [],
      });
      assert.equal(
        decideRecovery(c, broken, 10_001),
        "expired",
      );
    });

    test("rejects a different session id", () => {
      assert.equal(
        decideRecovery(
          candidate(),
          snapshot({ sessionID: "ses-2" }),
          before,
        ),
        "session-mismatch",
      );
    });

    test("rejects a non-idle or non-root snapshot", () => {
      assert.equal(
        decideRecovery(candidate(), snapshot({ idle: false }), before),
        "not-idle",
      );
      assert.equal(
        decideRecovery(
          candidate(),
          snapshot({ eligibleRoot: false }),
          before,
        ),
        "not-idle",
      );
    });

    test("rejects changed agent, provider, model or variant selection", () => {
      const changedSnapshots: RecoverySnapshot[] = [
        snapshot({ agent: "plan" }),
        snapshot({
          model: { providerID: "anthropic", id: "gpt-5", variant: "high" },
        }),
        snapshot({
          model: { providerID: "openai", id: "gpt-5-mini", variant: "high" },
        }),
        snapshot({
          model: { providerID: "openai", id: "gpt-5", variant: "low" },
        }),
        snapshot({
          model: { providerID: "openai", id: "gpt-5" },
        }),
      ];
      for (const snap of changedSnapshots) {
        assert.equal(
          decideRecovery(candidate(), snap, before),
          "selection-changed",
        );
      }
    });

    test("rejects an assistant message from a different selection", () => {
      const snap = snapshot({
        messages: [
          userMessage(),
          assistantMessage({ model: { providerID: "openai", id: "gpt-5" } }),
        ],
      });
      assert.equal(
        decideRecovery(candidate(), snap, before),
        "selection-changed",
      );

      const otherAgent = snapshot({
        messages: [userMessage(), assistantMessage({ agent: "plan" })],
      });
      assert.equal(
        decideRecovery(candidate(), otherAgent, before),
        "selection-changed",
      );
    });

    test("rejects newer input, prior assistant, other messages and unmatched ids", () => {
      const changed: RecoverySnapshot[] = [
        snapshot({
          messages: [
            userMessage(),
            assistantMessage(),
            userMessage("user-2"),
          ],
        }),
        snapshot({
          messages: [
            userMessage(),
            assistantMessage(),
            assistantMessage({ id: "asst-2" }),
          ],
        }),
        snapshot({
          messages: [userMessage(), assistantMessage(), { type: "other" }],
        }),
        snapshot({
          messages: [userMessage(), { type: "other" }, assistantMessage()],
        }),
        snapshot({
          messages: [userMessage("user-2"), assistantMessage()],
        }),
        snapshot({
          messages: [userMessage(), assistantMessage({ id: "asst-2" })],
        }),
        snapshot({
          messages: [
            { type: "idle" },
            userMessage(),
            assistantMessage(),
            { type: "other" },
          ],
        }),
      ];
      for (const snap of changed) {
        assert.equal(
          decideRecovery(candidate(), snap, before),
          "turn-changed",
          JSON.stringify(snap.messages),
        );
      }
    });

    test("rejects compacted or missing turn messages", () => {
      const missing: RecoverySnapshot[] = [
        snapshot({ messages: [] }),
        snapshot({ messages: [assistantMessage()] }),
        snapshot({ messages: [userMessage()] }),
        snapshot({ messages: [{ type: "idle" }] }),
        snapshot({
          messages: [userMessage(), assistantMessage(), { type: "idle" }],
        }),
      ];
      assert.equal(
        decideRecovery(candidate(), missing[4], before),
        "eligible",
      );
      for (const snap of missing.slice(0, 4)) {
        assert.equal(
          decideRecovery(candidate(), snap, before),
          "turn-changed",
        );
      }
    });

    test("accepts nonempty assistant content including partial text and tool output", () => {
      for (const contentLength of [1, 2, 4096]) {
        const snap = snapshot({
          messages: [
            userMessage(),
            assistantMessage({ contentLength }),
          ],
        });
        assert.equal(
          decideRecovery(candidate(), snap, before),
          "eligible",
          `contentLength=${contentLength}`,
        );
      }
    });

    test("accepts prior assistant steps between the original user and the failed assistant", () => {
      const snap = snapshot({
        messages: [
          userMessage(),
          assistantMessage({ id: "asst-0", finish: "stop", contentLength: 4 }),
          assistantMessage({
            id: "asst-0b",
            finish: "tool-calls",
            contentLength: 2,
          }),
          assistantMessage(),
        ],
      });
      assert.equal(
        decideRecovery(candidate(), snap, before),
        "eligible",
      );

      const withIdle = snapshot({
        messages: [
          userMessage(),
          assistantMessage({ id: "asst-0", finish: "stop" }),
          assistantMessage(),
          { type: "idle" },
        ],
      });
      assert.equal(
        decideRecovery(candidate(), withIdle, before),
        "eligible",
      );
    });

    test("rejects a non-error assistant finish", () => {
      for (const finish of ["stop", "tool-calls", "length", "content-filter", ""]) {
        const snap = snapshot({
          messages: [userMessage(), assistantMessage({ finish })],
        });
        assert.equal(
          decideRecovery(candidate(), snap, before),
          "not-terminal-error",
          `finish=${finish}`,
        );
      }
    });

    test("accepts a marked recovery-origin turn like a normal user message", () => {
      assert.equal(
        decideRecovery(
          candidate(),
          snapshot({
            messages: [
              userMessage("user-1", true),
              assistantMessage(),
            ],
          }),
          before,
        ),
        "eligible",
      );
      assert.equal(
        decideRecovery(
          candidate(),
          snapshot({
            messages: [
              userMessage("user-1", true),
              assistantMessage({ id: "asst-0", finish: "stop" }),
              assistantMessage(),
            ],
          }),
          before,
        ),
        "eligible",
      );
    });

    test("still rejects marked recovery-origin turns with newer input, trailing assistant, other messages, missing user or non-error finish", () => {
      assert.equal(
        decideRecovery(
          candidate(),
          snapshot({
            messages: [
              userMessage("user-1", true),
              assistantMessage(),
              userMessage("user-2"),
            ],
          }),
          before,
        ),
        "turn-changed",
      );
      assert.equal(
        decideRecovery(
          candidate(),
          snapshot({
            messages: [
              userMessage("user-1", true),
              assistantMessage(),
              assistantMessage({ id: "asst-2" }),
            ],
          }),
          before,
        ),
        "turn-changed",
      );
      assert.equal(
        decideRecovery(
          candidate(),
          snapshot({
            messages: [
              userMessage("user-1", true),
              assistantMessage(),
              { type: "other" },
            ],
          }),
          before,
        ),
        "turn-changed",
      );
      assert.equal(
        decideRecovery(
          candidate(),
          snapshot({
            messages: [assistantMessage()],
          }),
          before,
        ),
        "turn-changed",
      );
      assert.equal(
        decideRecovery(
          candidate(),
          snapshot({
            messages: [
              userMessage("user-1", true),
              assistantMessage({ finish: "stop" }),
            ],
          }),
          before,
        ),
        "not-terminal-error",
      );
    });

    test("does not mutate the supplied snapshot messages", () => {
      const messages = [
        userMessage(),
        assistantMessage(),
        { type: "idle" as const },
      ];
      const snap = snapshot({ messages });
      assert.equal(
        decideRecovery(candidate(), snap, before),
        "eligible",
      );
      assert.equal(snap.messages.length, 3);
      assert.deepEqual(snap.messages[2], { type: "idle" });
    });

    test("throws TypeError on malformed candidate, snapshot or clock", () => {
      assert.throws(
        () => decideRecovery({} as never, snapshot(), before),
        TypeError,
      );
      assert.throws(
        () =>
          decideRecovery(
            candidate(),
            snapshot({ messages: [{ type: "user" } as never] }),
            before,
          ),
        TypeError,
      );
      assert.throws(
        () => decideRecovery(candidate(), snapshot(), Number.NaN),
        TypeError,
      );
    });
  });
});
