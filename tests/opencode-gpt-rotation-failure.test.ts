/**
 * Failure-classification tests for the rotation failover decision.
 *
 * Contract under test (`plugins/opencode-gpt-rotation/failure.ts`):
 *
 * - `classifyFailure(error)` returns `{ decision, cause }` with
 *   `decision` in `eligible` | `stop` | `confirm-account`.
 * - Only two exact quota error types are eligible:
 *   `provider.chatgpt-limit` and `provider.chatgpt-workspace-limit`.
 * - An absent `providerID` still allows an exact quota type (V2 behaviour); a
 *   foreign `providerID` never qualifies.
 * - Status gates the decision: `403` and any `5xx` deny even with a strict body
 *   code or an exact quota type, while `429` does not by itself deny a quota
 *   type.
 * - Two exact provider response codes are eligible only together with
 *   `type: "provider.auth"`, read from the JSON string in `error.response.body`
 *   at `code` or `error.code`: `subscription_sharing_invalid_user` and
 *   `chatpass_v2_invalid_authorization_context`. The same code without that
 *   structured type stops.
 * - `provider.auth` on its own is never eligible: it is `confirm-account` and
 *   only an explicit `needs-auth` confirmation promotes it to `eligible`.
 * - A parsed body rate-limit `code` (e.g. `rate_limit_exceeded`) stops as
 *   `rate-limit` even behind `provider.auth`, before confirmation, so a
 *   `needs-auth` result can never promote it.
 * - Everything else stops: generic statuses, rate-limit types, server and
 *   transport/timeout errors, geo/country text, bare 403, malformed or
 *   oversized (16 KiB) bodies, conflicting codes, unknown shapes.
 * - Raw messages, bodies and unknown text are never returned and never turn a
 *   failure positive; `cause` is a short classification token.
 * - `isRotationCause(cause)` is true exactly for eligible causes.
 *
 * All tests are pure and deterministic: no clock, no I/O, no network, no SDK.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";

import {
  classifyFailure,
  confirmAccountFailure,
  isRotationCause,
} from "../plugins/opencode-gpt-rotation/failure.ts";

type Decision = "eligible" | "stop" | "confirm-account";
type Confirmation = "needs-auth" | "other" | "unavailable" | "ambiguous";

type Classification = { readonly decision: Decision; readonly cause: string };

/** Marker embedded in raw payload text; it must never surface in a result. */
const RAW = "SUPER-SECRET-RAW-MARKER-0059";

const QUOTA_TYPE = "provider.chatgpt-limit";
const WORKSPACE_QUOTA_TYPE = "provider.chatgpt-workspace-limit";

const SHARING_CODE = "subscription_sharing_invalid_user";
const CHATPASS_CODE = "chatpass_v2_invalid_authorization_context";

const BODY_LIMIT_BYTES = 16 * 1024;

/**
 * Classify and assert every invariant that holds for any decision:
 * a known decision, a non-empty string cause, and no raw payload leakage.
 */
function classifyChecked(error: unknown, decision: Decision): Classification {
  const result = classifyFailure(error) as Classification;
  assert.match(
    String(result?.decision),
    /^(eligible|stop|confirm-account)$/,
    `unexpected decision ${String(result?.decision)}`,
  );
  assert.equal(result.decision, decision);
  assert.equal(typeof result.cause, "string");
  assert.ok(result.cause.trim().length > 0, "cause must be a non-empty token");
  assert.ok(!result.cause.includes(RAW), "cause must not echo raw payload text");
  assert.ok(
    !JSON.stringify(result).includes(RAW),
    "classification must not carry raw payload text",
  );
  assert.equal(
    isRotationCause(result.cause),
    decision === "eligible",
    `isRotationCause must agree with the decision for cause ${JSON.stringify(result.cause)}`,
  );
  return result;
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

/** A response body that is valid JSON but far beyond the 16 KiB limit. */
function oversizedEligibleBody(): string {
  const padding = "x".repeat(BODY_LIMIT_BYTES + 1024);
  return jsonBody({ code: SHARING_CODE, padding });
}

function authFailure(extra: Record<string, unknown> = {}): unknown {
  return { providerID: "openai", type: "provider.auth", ...extra };
}

describe("classifyFailure: exact quota error types are eligible", () => {
  test("provider.chatgpt-limit is eligible", () => {
    const result = classifyChecked(
      { providerID: "openai", type: QUOTA_TYPE },
      "eligible",
    );
    assert.equal(isRotationCause(result.cause), true);
  });

  test("provider.chatgpt-workspace-limit is eligible", () => {
    classifyChecked(
      { providerID: "openai", type: WORKSPACE_QUOTA_TYPE },
      "eligible",
    );
  });

  test("quota classification is stable when other fields are present", () => {
    classifyChecked(
      {
        providerID: "openai",
        type: QUOTA_TYPE,
        status: 429,
        message: `quota exhausted ${RAW}`,
      },
      "eligible",
    );
  });

  test("a near-miss quota type stops", () => {
    for (const type of [
      "provider.chatgpt-limit ",
      " provider.chatgpt-limit",
      "provider.chatgpt-limit-extra",
      "prefix.provider.chatgpt-limit",
      "PROVIDER.CHATGPT-LIMIT",
      "provider.chatgpt-workspace-limit-extra",
      "provider.chatgpt_limit",
    ]) {
      classifyChecked({ providerID: "openai", type }, "stop");
    }
  });

  test("an absent providerID still allows an exact quota type (V2)", () => {
    classifyChecked({ type: QUOTA_TYPE }, "eligible");
    classifyChecked({ type: WORKSPACE_QUOTA_TYPE }, "eligible");
  });

  test("a foreign providerID denies, with a quota type or a strict body code", () => {
    for (const providerID of ["anthropic", "google", "mistral"]) {
      classifyChecked({ providerID, type: QUOTA_TYPE }, "stop");
      classifyChecked({ providerID, type: WORKSPACE_QUOTA_TYPE }, "stop");
      classifyChecked(
        { providerID, response: { body: jsonBody({ code: SHARING_CODE }) } },
        "stop",
      );
      classifyChecked(
        { providerID, response: { body: jsonBody({ error: { code: CHATPASS_CODE } }) } },
        "stop",
      );
    }
  });

  test("quota text in a raw message is not a quota type", () => {
    classifyChecked(
      {
        providerID: "openai",
        message: `You have reached your ChatGPT usage limit ${RAW}`,
      },
      "stop",
    );
  });
});

describe("classifyFailure: exact provider response codes are eligible", () => {
  test("response.body JSON code subscription_sharing_invalid_user is eligible", () => {
    classifyChecked(
      {
        providerID: "openai",
        type: "provider.auth",
        response: { body: jsonBody({ code: SHARING_CODE }) },
      },
      "eligible",
    );
  });

  test("response.body JSON error.code chatpass_v2_invalid_authorization_context is eligible", () => {
    classifyChecked(
      {
        providerID: "openai",
        type: "provider.auth",
        response: { body: jsonBody({ error: { code: CHATPASS_CODE } }) },
      },
      "eligible",
    );
  });

  test("the sharing code is matched at error.code too", () => {
    classifyChecked(
      {
        providerID: "openai",
        type: "provider.auth",
        response: { body: jsonBody({ error: { code: SHARING_CODE } }) },
      },
      "eligible",
    );
  });

  test("an exact auth code without type provider.auth still stops", () => {
    for (const body of [
      jsonBody({ code: SHARING_CODE }),
      jsonBody({ error: { code: SHARING_CODE } }),
      jsonBody({ code: CHATPASS_CODE }),
      jsonBody({ error: { code: CHATPASS_CODE } }),
    ]) {
      classifyChecked({ providerID: "openai", response: { body } }, "stop");
      classifyChecked(
        { providerID: "openai", type: "provider.rate-limit", response: { body } },
        "stop",
      );
    }
  });

  test("near-miss response codes stop", () => {
    for (const code of [
      `${SHARING_CODE} `,
      ` ${SHARING_CODE}`,
      SHARING_CODE.toUpperCase(),
      "subscription_sharing_invalid_use",
      "prefix.subscription_sharing_invalid_user",
      "chatpass_v2_invalid_authorization",
    ]) {
      classifyChecked(
        { providerID: "openai", response: { body: jsonBody({ code }) } },
        "stop",
      );
    }
  });

  test("a non-string code stops", () => {
    classifyChecked(
      { providerID: "openai", response: { body: jsonBody({ code: 43 }) } },
      "stop",
    );
  });

  test("a JSON string scalar in the body is not a code field", () => {
    classifyChecked(
      { providerID: "openai", response: { body: jsonBody(SHARING_CODE) } },
      "stop",
    );
  });
});

describe("classifyFailure: provider.auth needs an account confirmation", () => {
  test("provider.auth alone is confirm-account, never eligible", () => {
    classifyChecked(authFailure(), "confirm-account");
  });

  test("provider.auth stays confirm-account whatever the message claims", () => {
    classifyChecked(
      authFailure({ message: `authentication expired ${RAW}` }),
      "confirm-account",
    );
  });
});

describe("classifyFailure: rate-limit body codes deny before auth confirmation", () => {
  /** Every parsed body code the classifier treats as a rate-limit marker. */
  const RATE_LIMIT_CODES = [
    "rate_limit_exceeded",
    "rate-limit-exceeded",
    "rate_limit",
    "rate-limit",
    "provider.rate-limit",
  ] as const;

  function authBodyFailure(body: unknown): unknown {
    return {
      providerID: "openai",
      type: "provider.auth",
      response: { body: jsonBody(body) },
    };
  }

  test("provider.auth with error.code rate_limit_exceeded stops as rate-limit", () => {
    const result = classifyChecked(
      authBodyFailure({ error: { code: "rate_limit_exceeded" } }),
      "stop",
    );
    assert.equal(result.cause, "rate-limit");
  });

  test("provider.auth with a top-level code rate_limit_exceeded stops as rate-limit", () => {
    const result = classifyChecked(
      authBodyFailure({ code: "rate_limit_exceeded" }),
      "stop",
    );
    assert.equal(result.cause, "rate-limit");
  });

  test("every rate-limit body code stops provider.auth as rate-limit", () => {
    for (const code of RATE_LIMIT_CODES) {
      const atTop = classifyChecked(authBodyFailure({ code }), "stop");
      assert.equal(atTop.cause, "rate-limit", `top-level code ${code}`);
      const nested = classifyChecked(
        authBodyFailure({ error: { code } }),
        "stop",
      );
      assert.equal(nested.cause, "rate-limit", `error.code ${code}`);
    }
  });

  test("needs-auth cannot promote a rate-limit provider.auth failure", () => {
    const classification = classifyFailure(
      authBodyFailure({ error: { code: "rate_limit_exceeded" } }),
    ) as Classification;
    assert.equal(classification.decision, "stop");
    assert.equal(classification.cause, "rate-limit");

    const promoted = confirmAccountFailure(
      classification,
      "needs-auth",
    ) as Classification;
    assert.equal(promoted.decision, "stop");
    assert.equal(promoted.cause, "rate-limit");
    assert.equal(isRotationCause(promoted.cause), false);
  });

  test("a non-rate-limit body code leaves provider.auth unconfirmed", () => {
    classifyChecked(
      authBodyFailure({ code: "insufficient_quota" }),
      "confirm-account",
    );
  });
});

describe("confirmAccountFailure: only needs-auth promotes", () => {
  function authClassification(): Classification {
    return classifyFailure(authFailure()) as Classification;
  }

  test("needs-auth promotes a confirm-account failure to eligible", () => {
    const result = confirmAccountFailure(authClassification(), "needs-auth") as Classification;
    assert.equal(result.decision, "eligible");
    assert.equal(typeof result.cause, "string");
    assert.ok(result.cause.trim().length > 0);
    assert.equal(isRotationCause(result.cause), true);
  });

  test("every other confirmation stops", () => {
    for (const confirmation of ["other", "unavailable", "ambiguous"] as Confirmation[]) {
      const result = confirmAccountFailure(authClassification(), confirmation) as Classification;
      assert.equal(
        result.decision,
        "stop",
        `confirmation ${confirmation} must not rotate`,
      );
      assert.equal(isRotationCause(result.cause), false);
    }
  });

  test("needs-auth does not rescue a non-auth failure", () => {
    const rateLimited = classifyFailure({
      providerID: "openai",
      type: "provider.rate-limit",
    }) as Classification;
    const result = confirmAccountFailure(rateLimited, "needs-auth") as Classification;
    assert.equal(result.decision, "stop");

    const quota = classifyFailure({
      providerID: "openai",
      type: QUOTA_TYPE,
    }) as Classification;
    assert.equal(
      (confirmAccountFailure(quota, "other") as Classification).decision,
      "eligible",
    );
  });

  test("confirmation does not mutate the classification it receives", () => {
    const classification = authClassification();
    const before = JSON.stringify(classification);
    confirmAccountFailure(classification, "needs-auth");
    assert.equal(JSON.stringify(classification), before);
    assert.equal(classification.decision, "confirm-account");
  });
});

describe("classifyFailure: generic provider failures stop", () => {
  test("provider.rate-limit stops", () => {
    classifyChecked(
      { providerID: "openai", type: "provider.rate-limit" },
      "stop",
    );
  });

  test("generic HTTP statuses stop", () => {
    for (const status of [400, 401, 403, 404, 408, 409, 429, 500, 502, 503]) {
      classifyChecked(
        {
          providerID: "openai",
          status,
          response: {
            status,
            body: jsonBody({ error: { message: `provider status ${status} ${RAW}` } }),
          },
        },
        "stop",
      );
    }
  });

  test("a bare 403 stops", () => {
    classifyChecked(
      {
        providerID: "openai",
        response: { status: 403, body: jsonBody({ message: `forbidden ${RAW}` }) },
      },
      "stop",
    );
  });

  test("server and transport errors stop", () => {
    for (const error of [
      { providerID: "openai", type: "provider.server-error" },
      { name: "APIConnectionError", message: `fetch failed ${RAW}` },
      { name: "TimeoutError", message: "The operation timed out after 60000ms" },
      { code: "ETIMEDOUT" },
      { code: "ECONNRESET", message: `socket hang up ${RAW}` },
    ]) {
      classifyChecked(error, "stop");
    }
  });

  test("country and region denials stop even behind provider.auth", () => {
    for (const message of [
      "This service is not available in your country",
      `Unsupported region: access denied ${RAW}`,
      "Request blocked for your IP location",
    ]) {
      classifyChecked(authFailure({ message }), "stop");
    }
  });

  test("a bare 403 behind provider.auth still stops", () => {
    classifyChecked(
      authFailure({ response: { status: 403 } }),
      "stop",
    );
  });
});

describe("status gating: 403 and 5xx veto, 429 does not", () => {
  test("403 with a strict body code denies", () => {
    for (const body of [
      jsonBody({ code: SHARING_CODE }),
      jsonBody({ code: CHATPASS_CODE }),
      jsonBody({ error: { code: SHARING_CODE } }),
      jsonBody({ error: { code: CHATPASS_CODE } }),
    ]) {
      classifyChecked(
        { providerID: "openai", status: 403, response: { status: 403, body } },
        "stop",
      );
      classifyChecked(
        { providerID: "openai", response: { status: 403, body } },
        "stop",
      );
    }
  });

  test("403 denies with an exact quota type and a strict body code together", () => {
    classifyChecked(
      {
        providerID: "openai",
        type: QUOTA_TYPE,
        status: 403,
        response: { status: 403, body: jsonBody({ code: SHARING_CODE }) },
      },
      "stop",
    );
  });

  test("5xx with an exact quota type always denies", () => {
    for (const status of [500, 501, 502, 503, 504, 599]) {
      for (const type of [QUOTA_TYPE, WORKSPACE_QUOTA_TYPE]) {
        classifyChecked({ providerID: "openai", type, status }, "stop");
        classifyChecked(
          { providerID: "openai", type, response: { status } },
          "stop",
        );
      }
    }
  });

  test("5xx with a strict body code denies", () => {
    for (const status of [500, 502, 503]) {
      classifyChecked(
        { providerID: "openai", response: { status, body: jsonBody({ code: SHARING_CODE }) } },
        "stop",
      );
      classifyChecked(
        {
          providerID: "openai",
          response: { status, body: jsonBody({ error: { code: CHATPASS_CODE } }) },
        },
        "stop",
      );
    }
  });

  test("429 with an exact quota type qualifies", () => {
    for (const type of [QUOTA_TYPE, WORKSPACE_QUOTA_TYPE]) {
      classifyChecked({ providerID: "openai", type, status: 429 }, "eligible");
      classifyChecked(
        {
          providerID: "openai",
          type,
          response: {
            status: 429,
            body: jsonBody({ error: { message: `rate limited ${RAW}` } }),
          },
        },
        "eligible",
      );
    }
  });
});

describe("classifyFailure: untrustworthy payloads stop", () => {
  test("malformed response bodies stop", () => {
    for (const body of [
      "{not json",
      "",
      "null",
      "undefined",
      "<html>blocked</html>",
      `{"code":"${SHARING_CODE}"`,
    ]) {
      classifyChecked(
        { providerID: "openai", response: { body } },
        "stop",
      );
    }
  });

  test("non-string response bodies stop", () => {
    for (const body of [undefined, null, 42, [], { code: SHARING_CODE }]) {
      classifyChecked({ providerID: "openai", response: { body } }, "stop");
    }
  });

  test("an oversized response body stops even when it carries a valid code", () => {
    const body = oversizedEligibleBody();
    assert.ok(
      Buffer.byteLength(body, "utf8") > BODY_LIMIT_BYTES,
      "fixture must exceed the documented body limit",
    );
    classifyChecked({ providerID: "openai", response: { body } }, "stop");
  });

  test("conflicting codes in one body stop", () => {
    classifyChecked(
      {
        providerID: "openai",
        response: {
          body: jsonBody({
            code: SHARING_CODE,
            error: { code: "rate_limit_exceeded" },
          }),
        },
      },
      "stop",
    );
  });

  test("an eligible type with a conflicting response code stops", () => {
    classifyChecked(
      {
        providerID: "openai",
        type: QUOTA_TYPE,
        response: { body: jsonBody({ code: "insufficient_quota" }) },
      },
      "stop",
    );
  });

  test("unknown and primitive errors stop", () => {
    for (const error of [
      undefined,
      null,
      0,
      42,
      true,
      "",
      QUOTA_TYPE,
      `quota ${RAW}`,
      [],
      [QUOTA_TYPE],
      {},
      { type: 43 },
      { unknown: true },
    ]) {
      classifyChecked(error, "stop");
    }
  });
});

describe("isRotationCause: matches only eligible causes", () => {
  test("raw and unknown strings are not rotation causes", () => {
    for (const cause of [
      "",
      " ",
      RAW,
      `The session failed: ${QUOTA_TYPE}`,
      "not-a-real-cause",
    ]) {
      assert.equal(isRotationCause(cause), false, `cause ${JSON.stringify(cause)}`);
    }
  });

  test("non-string values are not rotation causes", () => {
    for (const value of [undefined, null, 0, 42, true, {}, []]) {
      assert.equal(isRotationCause(value), false);
    }
  });

  test("eligible outcomes expose a rotation cause, denied outcomes do not", () => {
    const eligible = [
      { providerID: "openai", type: QUOTA_TYPE },
      { providerID: "openai", type: WORKSPACE_QUOTA_TYPE },
      {
        providerID: "openai",
        type: "provider.auth",
        response: { body: jsonBody({ code: SHARING_CODE }) },
      },
      {
        providerID: "openai",
        type: "provider.auth",
        response: { body: jsonBody({ error: { code: CHATPASS_CODE } }) },
      },
    ];
    for (const error of eligible) {
      const result = classifyFailure(error) as Classification;
      assert.equal(result.decision, "eligible");
      assert.equal(isRotationCause(result.cause), true);
    }

    const denied = [
      { providerID: "openai", type: "provider.rate-limit" },
      { providerID: "openai", status: 429 },
      { providerID: "openai", type: "provider.auth" },
      { name: "TimeoutError" },
      { message: "This service is not available in your country" },
    ];
    for (const error of denied) {
      const result = classifyFailure(error) as Classification;
      assert.notEqual(result.decision, "eligible");
      assert.equal(isRotationCause(result.cause), false);
    }
  });
});